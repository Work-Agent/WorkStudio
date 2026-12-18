/**
 * Browser 能力：打开、导航、执行脚本、读取与采集。
 *
 * 标签按窗口（= 工作区）隔离：`browser/<wsId>/tabs`；agent 工具等没有窗口上下文的
 * 调用方沿用「活动窗口」的便捷方法，内部仍然落到具体窗口。
 */

import { createHash } from 'node:crypto';
import {
  isVirtualRoute,
  snapshotIdentity,
  urlRouteOf,
  type SnapshotStep,
} from '../../../shared/snapshots.ts';
import { notImplemented } from '../../contract.ts';
import {
  discoverPages,
  linksOf,
  normalizePageUrl,
  pageKeyOf,
} from './crawl.ts';
import {
  interactTarget,
  listInteractive,
  locateInteractive,
  markActiveTab,
  tabClickPoint,
} from '../shell/capture-script.ts';
import type { WebActionReview } from '../shell/web-action.ts';
import type { ClickOutcome, ShellHost } from '../shell/native.ts';

export interface BrowserTab {
  id: string;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserSnapshotView {
  tabs: BrowserTab[];
  activeId: string | null;
  url: string | null;
  title: string | null;
  text: string;
}

export interface BrowserPageView {
  url: string;
  title: string;
  text: string;
}

/** 一次真实鼠标点击的落点；`occluded` 是命中点被谁挡着（点击会落到它上面）。 */
export type BrowserClickResult = ClickOutcome;

export interface BrowserTabsView {
  activeId: string | null;
  tabs: BrowserTab[];
}

export interface BrowserCaptureView {
  url: string;
  title: string;
  excerpt: string;
  html: string;
  text: string;
  markdown: string;
  icon: string;
  /** 任一可读子帧里有可见密码框：登录页判据，跨 iframe 壳页面也认得出。 */
  login: boolean;
  /** 同源子帧的地址与 HTML：链接按各自 base 解析。 */
  frames: Array<{ url: string; html: string }>;
  /** 逻辑路由：缺省 = URL pathname 分段；同 URL 的 SPA 屏带菜单路径后缀。 */
  route?: string[];
  /** 操作序列起点（仅同 URL 的操作屏）。 */
  entry?: string;
  /** 从 entry 到达这一屏的操作序列（普通 URL 页缺省）。 */
  steps?: SnapshotStep[];
  /** 内容指纹：重放 / 更新时核对是否同一屏。 */
  fingerprint?: string;
}

/** 页面上的一个图片候选：`pageUrl` 是出处，`alt` 常可当图注。 */
export interface BrowserImage {
  imageUrl: string;
  alt: string;
  width: number;
  height: number;
  pageUrl: string;
  domain: string;
}

export interface ExtractImagesOptions {
  limit?: number;
  /** 小于这个边长的图通常是小图标/间距图，默认 120。 */
  minSide?: number;
}

/** 采集会话的状态：paused 等人登录，stopped 是人工终止，done 是队列走完。 */
export type CrawlStatus = 'running' | 'paused' | 'done' | 'stopped' | 'error';

export interface CrawlProgress {
  loginTab?: { workspaceId: string; id: string };
  /** 采集的种子地址（不是当前页）：队列走完后还能据此继续采。 */
  url: string;
  domain: string;
  done: number;
  total: number;
  status: CrawlStatus;
  message?: string;
  /** 结束原因：队列走完 / 到达页数上限 / 人工停止 / 需要登录 / 出错。 */
  reason?: 'exhausted' | 'max' | 'stopped' | 'login' | 'error';
}

export type CrawlPageHandler = (
  page: BrowserCaptureView,
  done: number,
  total: number,
) => Promise<void> | void;

export interface CrawlOptions {
  workspaceId?: string;
  report?: (progress: CrawlProgress) => void;
  /** 快照库里已经收录的页面（含 SPA 屏的 route）：开始采集时就并进「已见」集合。 */
  collected?: Iterable<{ url: string; route?: string[] }>;
}

interface CrawlSession {
  windowId: string;
  tabId: string;
  seed: string;
  origin: string;
  queue: string[];
  /** 菜单 / 导航区发现的页面：先于普通队列走完。 */
  navQueue: string[];
  /**
   * 一个集合管全部页面身份（`pageKeyOf`）：队列里的、已采集的都记在这。
   * 同一路径的 query 变体只算一页，已收录的页面连导航都不需要。
   */
  seen: Set<string>;
  /** 本会话已经写进快照的身份（含开始时库里的）：重定向撞回来时不再记一遍。 */
  captured: Set<string>;
  max: number;
  done: number;
  paused: boolean;
  stopped: boolean;
  resume: (() => void) | null;
  /** 最近访问的页面：出错时用于说明。 */
  lastUrl: string | null;
  /** 已经点过的菜单项（角色 + 菜单路径）：同一个条目只点一次，换页也不重复。 */
  clicked: Set<string>;
  /** 已经点过的总次数：纯点击驱动的站点要有个上限。 */
  clicks: number;
  /** 打不开 / 跳过页面的原因：结束时汇总说清楚，不是默默少采。 */
  skips: string[];
  onPage: CrawlPageHandler;
  report: (progress: CrawlProgress) => void;
}

/**
 * 采集进入一个页面的结果。login 表示停在登录页等人：页面不采集，队列不动。
 */
type PageEntry =
  | { type: 'page'; page: BrowserCaptureView }
  | { type: 'login' }
  | { type: 'skipped'; reason: string };

/**
 * 菜单探索的点击预算：只防死循环，不做小额度限制。
 * 能排多少页面由「最多页数」决定（队列填满就停），菜单大就多排。
 */
const EXPLORE_CLICKS = 200;
const EXPLORE_TOTAL = 400;

/** 空壳页最多等多久再判定：壳页面 / 慢登录页的正文常晚于 load 几秒才出现。 */
const SPARSE_PAGE_WAIT_MS = 10_000;
/** 少于这个字数算「空壳」：短标题（如「登录」）不算正文，要等表单/内容挂出来。 */
const SPARSE_TEXT_LENGTH = 5;

/** 页面上的一个菜单候选：见 `listInteractive`。 */
interface NavCandidate {
  label: string;
  role: string;
  key: string;
  /** 子菜单项：hover 展开，本身不换地址。 */
  submenu: boolean;
  selector: string;
  frameUrl?: string;
}

/** 操作屏在当前标签里的状态：browser_read / browser_save / 重放共用。 */
interface TabScreenState {
  url: string;
  title?: string;
  route?: string[];
  entry?: string;
  steps: SnapshotStep[];
}

/** 元素中心的视口坐标：宿主按这个位置发真实鼠标输入。 */
interface Point {
  x: number;
  y: number;
}

/** 页面内容指纹：只看地址与正文，避免合成标题影响同一屏判定。 */
function fingerprintOf(page: {
  url: string;
  text: string;
  markdown: string;
}): string {
  return createHash('sha1')
    .update(`${page.url}\u0000${page.text}\u0000${page.markdown}`)
    .digest('hex')
    .slice(0, 16);
}

/** 文档的源（含端口）；非 http(s) 文档没有源。 */
function originOf(value: string): string | null {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

/** 实际目标必须包含参数与片段，单页应用常把单据编号放在 # 后。 */
function tabUrlKey(value: string): string {
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}

type SavedTarget = {
  url: string;
  title?: string;
  route?: readonly string[];
  entry?: string;
  steps?: readonly SnapshotStep[];
  fingerprint?: string;
};

type OpenOptions = {
  background?: boolean;
  separate?: boolean;
  signal?: AbortSignal;
  waitForLoad?: boolean;
};

export type BrowserOpenView = (
  windowId: string,
  input: {
    id: string;
    type: 'web';
    background: boolean;
    title: string;
    url: string;
  },
) => Promise<void>;

/** 标签切换 / 关闭走壳层视图命令：与点击标签栏同一套实现，浏览器只做投影。 */
export type BrowserViewControl = (
  windowId: string,
  action: 'activate' | 'close',
  input: { id: string; reason?: 'agent' },
) => Promise<unknown>;

interface WindowTabs {
  readonly tabs: Map<string, BrowserTab>;
  /** 包含重定向入口的地址索引。命中只表示可以复用标签，不能代替导航。 */
  readonly byUrl: Map<string, string>;
  readonly pending: Map<string, Promise<BrowserTab>>;
  readonly opening: Set<string>;
  activeId: string | null;
}

export class BrowserCapability {
  private readonly windows = new Map<string, WindowTabs>();
  /** 通过参考快照打开（含重放步骤）的标签状态：按 window/tab 记录。 */
  private readonly screenStates = new Map<string, TabScreenState>();
  private readonly crawls = new Map<string, CrawlSession>();
  private seq = 0;

  constructor(
    private readonly host: ShellHost | undefined,
    private readonly openView: BrowserOpenView,
    private readonly controlView?: BrowserViewControl,
    /** 当前窗口激活的内容视图 id：菜单探索要临时把采集标签切到前台才能发真实鼠标事件。 */
    private readonly activeView?: (windowId: string) => string | null,
  ) {}

  /** 采集会话在跑：页面快照由它自己写，自动补采不参与。 */
  crawling(windowId: string): boolean {
    return this.crawls.has(windowId);
  }

  private tabsOf(windowId: string): WindowTabs {
    let state = this.windows.get(windowId);
    if (!state) {
      state = {
        tabs: new Map(),
        byUrl: new Map(),
        pending: new Map(),
        opening: new Set(),
        activeId: null,
      };
      this.windows.set(windowId, state);
    }
    return state;
  }

  private activeWindow(): string {
    const id = this.host?.activeWindow();
    if (!id) throw new Error('没有活动窗口');
    return id;
  }

  /** 标签属于哪个窗口：agent 工具只拿得到标签 id。 */
  private tabWindow(id: string): string | null {
    for (const [windowId, state] of this.windows) {
      if (state.tabs.has(id)) return windowId;
    }
    return null;
  }

  /** 网页视图加载完成（含用户手点、跳转、采集导航）。 */
  onPageSettled(
    listener: (windowId: string, viewId: string) => void,
  ): () => void {
    return this.host?.onWebPageSettled(listener) ?? (() => undefined);
  }

  /** 壳层的标签快照决定网页显隐和生命周期。重定向之前的 URL 也可复用原标签。 */
  syncTabs(windowId: string, views: BrowserTab[]): void {
    const state = this.tabsOf(windowId);
    state.tabs.clear();
    state.activeId = null;
    for (const tab of views) {
      state.tabs.set(tab.id, tab);
      state.byUrl.set(tabUrlKey(tab.url), tab.id);
      if (tab.active) state.activeId = tab.id;
    }
    for (const [url, id] of state.byUrl) {
      if (!state.tabs.has(id)) state.byUrl.delete(url);
    }
    for (const [key, screen] of this.screenStates) {
      const separator = key.indexOf('\u0000');
      if (separator < 0 || key.slice(0, separator) !== windowId) continue;
      const tabId = key.slice(separator + 1);
      const tab = state.tabs.get(tabId);
      if (!tab || (tab.url !== screen.url && tab.url !== screen.entry)) {
        this.screenStates.delete(key);
      }
    }
    const crawl = this.crawls.get(windowId);
    if (crawl?.windowId === windowId && !state.tabs.has(crawl.tabId))
      this.stopCrawl(windowId);
  }

  forgetWindow(windowId: string): void {
    this.stopCrawl(windowId);
    this.windows.delete(windowId);
  }

  list(windowId: string): BrowserTab[] {
    return [...this.tabsOf(windowId).tabs.values()];
  }

  /** 当前窗口的网页标签 + 活动标签：`browser_tabs` 工具的读模型。 */
  tabsIn(windowId: string): BrowserTabsView {
    const state = this.tabsOf(windowId);
    return { activeId: state.activeId, tabs: [...state.tabs.values()] };
  }

  /**
   * 解析一次操作的目标标签：显式 id 必须属于这个窗口，缺省取活动标签。
   * 所有浏览器工具共用这一条，免得调用方各自猜「当前标签」。
   */
  resolveTargetId(windowId: string, id?: string): string {
    const state = this.tabsOf(windowId);
    if (id) {
      if (!state.tabs.has(id)) throw new Error(`网页标签不存在：${id}`);
      return id;
    }
    if (!state.activeId) throw new Error('没有活动网页');
    return state.activeId;
  }

  /** 壳层地址会在导航提交前更新，实际执行还需与 WebContents 当前文档核对。 */
  matchesTarget(
    windowId: string,
    id: string,
    url: string,
    active: boolean,
  ): boolean {
    const state = this.windows.get(windowId);
    if (!state || state.opening.has(id)) return false;
    const tab = state.tabs.get(id);
    return !!tab && (!active || tab.active) && tabUrlKey(tab.url) === url;
  }

  async activateIn(windowId: string, id: string): Promise<void> {
    if (!this.tabsOf(windowId).tabs.has(id)) {
      throw new Error(`网页标签不存在：${id}`);
    }
    if (!this.controlView) notImplemented('browser/activate');
    await this.controlView(windowId, 'activate', { id });
  }

  async closeIn(windowId: string, id: string): Promise<void> {
    if (!this.tabsOf(windowId).tabs.has(id)) {
      throw new Error(`网页标签不存在：${id}`);
    }
    if (!this.controlView) notImplemented('browser/close');
    await this.controlView(windowId, 'close', { id, reason: 'agent' });
  }

  snapshot(windowId: string): BrowserSnapshotView {
    const state = this.tabsOf(windowId);
    const active = state.activeId
      ? (state.tabs.get(state.activeId) ?? null)
      : null;
    return {
      tabs: [...state.tabs.values()],
      activeId: state.activeId,
      url: active?.url ?? null,
      title: active?.title ?? null,
      text: '',
    };
  }

  /** 便捷入口：活动窗口。 */
  async open(url: string, title?: string): Promise<BrowserTab> {
    return this.openIn(this.activeWindow(), url, title);
  }

  /** 路径相同只用于挑选空闲标签。后台读取和正在加载、重放的标签不能被其他单据占用。 */
  private findReusableTab(windowId: string, url: string, background: boolean) {
    const state = this.tabsOf(windowId);
    const key = tabUrlKey(url);
    const available = [...state.tabs.values()].filter(
      (tab) =>
        tab.id !== this.crawls.get(windowId)?.tabId &&
        !state.opening.has(tab.id),
    );
    const exact = available.find((tab) => tabUrlKey(tab.url) === key);
    if (exact || background) return exact;
    const idle = available.filter(
      (tab) => !this.host?.pendingNavigation(windowId, tab.id),
    );
    const page = pageKeyOf(url);
    return (
      idle.find((tab) => tab.id === state.byUrl.get(key)) ??
      (page ? idle.find((tab) => pageKeyOf(tab.url) === page) : undefined)
    );
  }

  async openIn(
    windowId: string,
    url: string,
    title?: string,
    options: OpenOptions = {},
  ): Promise<BrowserTab> {
    return this.openTarget(windowId, url, title, options);
  }

  async openSavedIn(
    windowId: string,
    target: SavedTarget,
    options: { background?: boolean; signal?: AbortSignal } = {},
  ): Promise<BrowserTab> {
    if (!this.host) notImplemented('browser/openSaved');
    if (!target.steps?.length && isVirtualRoute(target)) {
      throw new Error('该快照缺少定位步骤，请重新采集后再操作');
    }
    return this.openTarget(windowId, target.url, target.title, options, target);
  }

  /** 单条刷新必须重新加载原地址，不能读取用户正在编辑的标签或沿用整站采集的去重规则。 */
  async refreshSavedIn(
    windowId: string,
    target: SavedTarget,
  ): Promise<BrowserCaptureView> {
    const tab = await this.openIn(windowId, target.url, target.title, {
      background: true,
      separate: true,
    });
    const state = this.tabsOf(windowId);
    state.opening.add(tab.id);
    try {
      await this.restoreSaved(windowId, tab, target);
      const page = await this.captureIn(windowId, tab.id);
      if (page.login || tabUrlKey(page.url) !== tabUrlKey(target.url))
        throw new Error('无法确认已保存的单据，已保留原快照');
      return page;
    } finally {
      state.opening.delete(tab.id);
      if (state.tabs.has(tab.id)) await this.closeIn(windowId, tab.id);
    }
  }

  private async openTarget(
    windowId: string,
    url: string,
    title: string | undefined,
    options: OpenOptions,
    saved?: SavedTarget,
  ): Promise<BrowserTab> {
    options.signal?.throwIfAborted();
    const state = this.tabsOf(windowId);
    const background = options.background === true;
    const steps = saved?.steps;
    const entry = steps?.length ? (saved?.entry ?? url) : url;
    // 同一入口的两个操作屏可能重放不同菜单，不能只用入口作为并发键。
    const key = JSON.stringify([
      tabUrlKey(url),
      saved?.route,
      steps,
      saved?.entry,
      saved?.fingerprint,
    ]);
    const pending = !options.separate && state.pending.get(key);
    if (pending) {
      const tab = await pending;
      options.signal?.throwIfAborted();
      if (!background && this.controlView)
        await this.activateIn(windowId, tab.id);
      return options.waitForLoad
        ? this.waitForTabIn(windowId, tab, options.signal)
        : tab;
    }
    const existing = options.separate
      ? undefined
      : (this.findReusableTab(windowId, url, background) ??
        (entry !== url
          ? this.findReusableTab(windowId, entry, background)
          : undefined));
    const id = existing?.id ?? `browser-${++this.seq}`;
    const same = existing && tabUrlKey(existing.url) === tabUrlKey(url);
    // 在第一次异步调用前占用标签，直到导航或重放完成。不同参数的并发请求各自打开。
    state.opening.add(id);
    const open = async () => {
      if (!(existing && background)) {
        const destination = same ? existing.url : entry;
        await this.openView(windowId, {
          id,
          type: 'web',
          background,
          title: title ?? (same ? existing.title : destination),
          url: destination,
        });
        state.byUrl.set(tabUrlKey(destination), id);
        if (!same || steps?.length)
          this.screenStates.delete(`${windowId}\u0000${id}`);
        if (!background && !saved && !options.waitForLoad)
          await this.host?.waitForNavigation(windowId, id);
      }
      const tab = state.tabs.get(id);
      if (!tab) throw new Error('网页标签已关闭');
      if (saved) return this.restoreSaved(windowId, tab, saved, options.signal);
      return options.waitForLoad
        ? this.waitForTabIn(windowId, tab, options.signal)
        : tab;
    };
    const task = open();
    if (!options.separate) state.pending.set(key, task);
    try {
      return await task;
    } finally {
      state.opening.delete(id);
      if (state.pending.get(key) === task) state.pending.delete(key);
    }
  }

  /** 助手把打开结果交给下一步操作前，等待首屏和主文档重定向。 */
  private async waitForTabIn(
    windowId: string,
    tab: BrowserTab,
    signal?: AbortSignal,
  ): Promise<BrowserTab> {
    this.requireHost('browser/open');
    const loaded = await this.host!.waitForLoad(
      windowId,
      tab.id,
      tab.url,
      undefined,
      signal,
    );
    if (!loaded.ok) throw new Error(loaded.error || '页面未加载完成');
    const current = this.tabsOf(windowId).tabs.get(tab.id);
    if (!current) throw new Error('网页标签已关闭');
    if (tabUrlKey(loaded.url) !== tabUrlKey(current.url))
      throw new Error('网页目标已变化，请重新核对');
    return current;
  }

  private async restoreSaved(
    windowId: string,
    tab: BrowserTab,
    target: SavedTarget,
    signal?: AbortSignal,
  ): Promise<BrowserTab> {
    const host = this.host!;
    const steps = [...(target.steps ?? [])];
    const entry = target.entry ?? target.url;
    await this.waitForTabIn(windowId, tab, signal);
    await host.waitForRender(windowId, tab.id);
    const verify = (allowEntry = false) => {
      signal?.throwIfAborted();
      const current = this.tabsOf(windowId).tabs.get(tab.id);
      if (
        !current ||
        (tabUrlKey(current.url) !== tabUrlKey(target.url) &&
          !(allowEntry && tabUrlKey(current.url) === tabUrlKey(entry)))
      ) {
        throw new Error('网页目标已变化，未到达保存的单据，请重新核对');
      }
      return current;
    };
    if (!steps.length) return verify();
    for (const step of steps) {
      verify(true);
      const point = await this.stepPoint(windowId, tab.id, step);
      if (!point) {
        throw new Error(
          `无法重放操作步骤：${step.label || step.selector || step.role}`,
        );
      }
      verify(true);
      if (step.type === 'hover') {
        await host.hoverView(windowId, tab.id, point.x, point.y);
      } else {
        await host.clickViewAt(windowId, tab.id, point.x, point.y);
      }
      await host.waitForRender(windowId, tab.id);
    }
    const page = await this.captureIn(windowId, tab.id);
    const current = verify();
    if (
      tabUrlKey(page.url) !== tabUrlKey(target.url) ||
      (target.fingerprint && page.fingerprint !== target.fingerprint)
    ) {
      throw new Error('网页目标已变化，无法确认已保存的操作页面，请重新核对');
    }
    this.screenStates.set(`${windowId}\u0000${tab.id}`, {
      url: current.url,
      entry,
      steps,
      ...(target.title ? { title: target.title } : {}),
      ...(target.route ? { route: [...target.route] } : {}),
    });
    return current;
  }

  private async stepPoint(
    windowId: string,
    tabId: string,
    step: SnapshotStep,
  ): Promise<Point | null> {
    const host = this.host;
    if (!host) return null;
    // 目录重排后 nth-of-type 仍会命中，但可能已是另一单。菜单按采集时的名称和角色定位。
    // 主控台标签可能只有图标，保留它的专用恢复选择器。
    if (step.selector && step.role === 'tab') {
      const result = await host
        .evaluateView<Partial<Point> & { error?: string }>(
          windowId,
          tabId,
          `(${interactTarget.toString()})(${JSON.stringify(step.selector)}, "point")`,
        )
        .catch(() => null);
      if (
        result &&
        typeof result.x === 'number' &&
        typeof result.y === 'number' &&
        Number.isFinite(result.x) &&
        Number.isFinite(result.y)
      ) {
        return { x: result.x, y: result.y };
      }
    }
    if (!step.label) return null;
    return host
      .evaluateView<Point | null>(
        windowId,
        tabId,
        `(${locateInteractive.toString()})(${JSON.stringify(step.label)}, ${JSON.stringify(step.role)}, ${JSON.stringify(step.frameUrl)})`,
      )
      .catch(() => null);
  }

  async navigateIn(windowId: string, id: string, url: string): Promise<void> {
    this.requireHost('browser/navigate');
    this.host!.navigateView(windowId, id, url);
    this.screenStates.delete(`${windowId}\u0000${id}`);
    const state = this.tabsOf(windowId);
    const tab = state.tabs.get(id);
    if (tab) state.tabs.set(id, { ...tab, url });
  }

  async evaluateIn<T>(
    windowId: string,
    id: string,
    script: string,
  ): Promise<T> {
    this.requireHost('browser/evaluate');
    return this.host!.evaluateView<T>(windowId, id, script);
  }

  async evaluate<T>(id: string, script: string): Promise<T> {
    const windowId = this.tabWindow(id);
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.evaluateIn<T>(windowId, id, script);
  }

  async readIn(windowId: string, id?: string): Promise<BrowserPageView> {
    this.requireHost('browser/read');
    const state = this.tabsOf(windowId);
    const target = id ?? state.activeId;
    if (!target) throw new Error('没有活动网页');
    const page = await this.host!.captureView(windowId, target);
    return { url: page.url, title: page.title, text: page.text };
  }

  async read(id?: string): Promise<BrowserPageView> {
    const windowId = id ? this.tabWindow(id) : this.activeWindow();
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.readIn(windowId, id);
  }

  /** 滚动页面或下拉/列表弹层：真实滚轮事件，供读取/点击更多可见内容。 */
  async scrollIn(
    windowId: string,
    id: string,
    options: {
      selector?: string;
      direction?: 'up' | 'down' | 'left' | 'right';
      amount?: number;
      steps?: number;
    } = {},
  ): Promise<{
    x: number;
    y: number;
    label: string;
    direction: string;
    amount: number;
    steps: number;
  }> {
    this.requireHost('browser/scroll');
    return this.host!.scrollView(windowId, id, options);
  }

  async clickIn(
    windowId: string,
    id: string,
    selector: string,
    review?: WebActionReview,
  ): Promise<BrowserClickResult> {
    this.requireHost('browser/click');
    return this.host!.clickViewSelector(windowId, id, selector, review);
  }

  async click(id: string, selector: string): Promise<BrowserClickResult> {
    const windowId = this.tabWindow(id);
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.clickIn(windowId, id, selector);
  }

  async typeIn(
    windowId: string,
    id: string,
    selector: string,
    text: string,
    review?: WebActionReview,
  ): Promise<void> {
    this.requireHost('browser/type');
    await this.host!.typeViewSelector(windowId, id, selector, text, review);
  }

  async type(id: string, selector: string, text: string): Promise<void> {
    const windowId = this.tabWindow(id);
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.typeIn(windowId, id, selector, text);
  }

  /** 给文件输入框塞本地文件：走 CDP `DOM.setFileInputFiles`，页面收到原生 change。 */
  async uploadIn(
    windowId: string,
    id: string,
    selector: string,
    files: readonly string[],
    review?: WebActionReview,
  ): Promise<void> {
    this.requireHost('browser/upload');
    await this.host!.uploadViewFiles(
      windowId,
      id,
      selector,
      [...files],
      review,
    );
  }

  async highlightIn(
    windowId: string,
    id: string,
    selector: string,
    review: WebActionReview,
  ) {
    this.requireHost('browser/highlight');
    await this.host!.highlightView(windowId, id, selector, review);
  }

  async clearHighlightIn(windowId: string, id: string) {
    this.requireHost('browser/clearHighlight');
    await this.host!.clearViewHighlight(windowId, id);
  }

  async attachAutomationIn(windowId: string, id: string): Promise<void> {
    this.requireHost('browser/attach');
    this.host!.attachViewDebugger(windowId, id);
  }

  detachAutomationIn(windowId: string, id: string): void {
    this.host?.detachViewDebugger(windowId, id);
  }

  attachedAutomationIn(windowId: string): string[] {
    return this.host?.attachedDebuggerViewIds(windowId) ?? [];
  }

  async screenshotIn(windowId: string, id: string): Promise<Uint8Array> {
    this.requireHost('browser/screenshot');
    return this.host!.screenshotView(windowId, id);
  }

  /**
   * 抽当前页的图片候选：图、alt、尺寸、出处。
   *
   * 取 `currentSrc`（懒加载会把它填成真图地址）并回退到 `data-src`；
   * 小于 `minSide` 的图按图标处理，不留进候选。
   */
  async extractImagesIn(
    windowId: string,
    id: string,
    options: ExtractImagesOptions = {},
  ): Promise<BrowserImage[]> {
    this.requireHost('browser/extract');
    const limit = Math.max(1, Math.min(options.limit ?? 40, 100));
    const minSide = Math.max(1, Math.min(options.minSide ?? 120, 2000));
    const script = `(() => {
      const out = [];
      for (const img of document.querySelectorAll('img')) {
        const src = img.currentSrc || img.src || img.dataset.src || '';
        if (!/^https?:/i.test(src)) continue;
        const rect = img.getBoundingClientRect();
        const width = img.naturalWidth || Math.round(rect.width);
        const height = img.naturalHeight || Math.round(rect.height);
        if (width < ${minSide} || height < ${minSide}) continue;
        out.push({
          imageUrl: src,
          alt: (img.alt || '').trim(),
          width,
          height,
          pageUrl: location.href,
          domain: location.hostname,
        });
        if (out.length >= ${limit}) break;
      }
      return out;
    })()`;
    return this.host!.evaluateView<BrowserImage[]>(windowId, id, script);
  }

  async extractImages(
    id: string,
    options: ExtractImagesOptions = {},
  ): Promise<BrowserImage[]> {
    const windowId = this.tabWindow(id);
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.extractImagesIn(windowId, id, options);
  }

  async screenshot(id: string): Promise<Uint8Array> {
    const windowId = this.tabWindow(id);
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.screenshotIn(windowId, id);
  }

  async captureIn(windowId: string, id?: string): Promise<BrowserCaptureView> {
    this.requireHost('browser/capture');
    const state = this.tabsOf(windowId);
    const target = id ?? state.activeId;
    if (!target) throw new Error('没有活动网页');
    const page = await this.host!.captureView(windowId, target);
    const screen = this.screenStateOf(windowId, target, page.url);
    return {
      url: page.url,
      title: screen?.title ?? page.title,
      excerpt: page.excerpt,
      html: page.html,
      text: page.text,
      markdown: page.markdown,
      icon: page.icon,
      login: page.login,
      frames: page.frames,
      fingerprint: fingerprintOf(page),
      ...(screen?.route ? { route: screen.route } : {}),
      ...(screen?.entry ? { entry: screen.entry } : {}),
      ...(screen?.steps.length ? { steps: screen.steps } : {}),
    };
  }

  private screenStateOf(
    windowId: string,
    id: string,
    url: string,
  ): TabScreenState | null {
    const state = this.screenStates.get(`${windowId}\u0000${id}`);
    if (!state) return null;
    return state.url === url || state.entry === url ? state : null;
  }

  /**
   * 站点采集：先发现页树（sitemap + 页面链接），再用同一个标签逐页抓取。
   * onPage 负责落盘；返回值是实际采到的页数。
   */
  /** 采集进度：一次采集是一个可暂停 / 继续的会话，不是一个一次性任务。 */
  async crawl(
    seed: string,
    max: number,
    onPage: CrawlPageHandler,
    options: CrawlOptions = {},
  ): Promise<number> {
    return this.crawlIn(
      options.workspaceId ?? this.activeWindow(),
      seed,
      max,
      onPage,
      options,
    );
  }

  async crawlIn(
    windowId: string,
    seed: string,
    max: number,
    onPage: CrawlPageHandler,
    options: CrawlOptions = {},
  ): Promise<number> {
    this.requireHost('browser/crawl');
    if (this.crawls.has(windowId)) throw new Error('已有采集任务在进行');
    const normalized = normalizePageUrl(seed);
    if (!normalized) throw new Error(`不是可采集的网址：${seed}`);
    const limit = Math.max(1, Math.min(max, 200));
    // 先把种子页打开：用户在采集过程中可能要登录，页面必须一直开着。
    const tab = await this.openIn(windowId, normalized, undefined, {
      background: true,
      separate: true,
    });
    const report = options.report ?? (() => undefined);
    // 已收录的页面先进「已见」集合：入队时同一个 set 就顺带挡掉了重复采集。
    const seen = new Set<string>();
    const captured = new Set<string>();
    for (const item of options.collected ?? []) {
      const key = snapshotIdentity(item.url, item.route);
      seen.add(key);
      captured.add(key);
    }
    const session: CrawlSession = {
      windowId,
      tabId: tab.id,
      seed: normalized,
      origin: new URL(normalized).origin,
      queue: [],
      navQueue: [],
      seen,
      captured,
      max: limit,
      done: 0,
      paused: false,
      stopped: false,
      resume: null,
      lastUrl: null,
      clicked: new Set(),
      clicks: 0,
      skips: [],
      onPage,
      report,
    };
    this.crawls.set(windowId, session);
    try {
      this.emitCrawl(session, 'running', '正在发现页面');
      const seeds = await discoverPages(
        normalized,
        limit,
        (url) =>
          this.host!.webSession(windowId, tab.id).fetch(url, {
            signal: AbortSignal.timeout(5000),
          }) as Promise<Response>,
        { budgetMs: 12_000 },
      );
      if (session.stopped) return session.done;
      for (const url of seeds) this.enqueue(session, url, false);
      this.emitCrawl(session, 'running');
      await this.runCrawl(session);
      return session.done;
    } catch (error) {
      if (session.stopped) return session.done;
      throw error;
    } finally {
      this.crawls.delete(windowId);
    }
  }

  /** 继续被暂停的采集（登录之后、或者人工暂停之后）。 */
  resumeCrawl(windowId: string): void {
    const session = this.crawls.get(windowId);
    if (!session || !session.paused) return;
    session.paused = false;
    const resume = session.resume;
    session.resume = null;
    this.emitCrawl(session, 'running');
    resume?.();
  }

  /** 暂停：页面与队列都留着，继续时从当前队列往下走。 */
  pauseCrawl(windowId: string, message = '已暂停'): void {
    const session = this.crawls.get(windowId);
    if (!session || session.paused || session.stopped) return;
    session.paused = true;
    this.emitCrawl(session, 'paused', message);
  }

  stopCrawl(windowId: string): void {
    const session = this.crawls.get(windowId);
    if (!session) return;
    session.stopped = true;
    const resume = session.resume;
    session.resume = null;
    this.emitCrawl(session, 'stopped');
    resume?.();
  }

  private async runCrawl(session: CrawlSession): Promise<void> {
    while (session.done < session.max) {
      if (session.stopped) return;
      // 暂停优先于「队列空了」：停在登录页时队列可能正好走完，但会话还没结束，
      // 继续之后才判定 done。
      if (session.paused) {
        await new Promise<void>((resolve) => {
          session.resume = resolve;
        });
        if (session.stopped) return;
        // 登录完成后界面通常换了：先把这个页面重新读一遍，把新出现的
        // 链接和菜单补进队列，否则「继续」只是在原来的短队列上跑完就结束。
        await this.afterResume(session);
        continue;
      }
      // 菜单 / 导航发现的页面优先：站点结构先走完，再补正文里的零散页面。
      const next = session.navQueue.shift() ?? session.queue.shift();
      if (!next) {
        // 队列空了不等于站点采完：纯点击驱动的后台（菜单里没有 <a href>）
        // 只能点开菜单拿地址——点一次、地址交给队列、由队列统一采集。
        if (session.done >= session.max) break;
        const discovered = await this.exploreIn(session);
        // 探索途中遇到登录页：回到循环顶部进入暂停等待（登录后还能继续）。
        if (session.paused) continue;
        if (!discovered || this.pendingOf(session) === 0) break;
        continue;
      }
      const url = next;
      session.lastUrl = url;
      // 只导航已有采集页。用户切走后不抢焦点，关闭后不重新创建。
      const tab = this.tabsOf(session.windowId).tabs.get(session.tabId);
      if (!tab) return;
      if (tab.url !== url)
        await this.navigateIn(session.windowId, session.tabId, url);
      const loaded = await this.host!.waitForLoad(
        session.windowId,
        session.tabId,
        url,
      );
      if (session.stopped) return;
      if (!loaded.ok) {
        // 打不开就跳过：一次失败不该拖住整站，但原因要说出来。
        this.skipPage(session, url, loaded.error ?? '打开失败');
        continue;
      }
      // 跟随重定向后浏览器停在另一个地址：后面以最终地址为准（父页、记录）。
      session.lastUrl = loaded.url;
      // 采集逐页进行，等页面内容真正落定再判定：SPA 的登录表单常在首屏之后才渲染。
      await this.host!.waitForRender(session.windowId, session.tabId);
      if (session.stopped) return;
      const entry = await this.enterPage(session);
      // 登录页不采集：没有账号密码就抓不到内容，存下来只是噪声。
      // 停下来等人，登录完成后点「继续采集」从队列往下走。
      if (entry.type === 'login') continue;
      if (entry.type === 'skipped') {
        this.skipPage(session, loaded.url, entry.reason);
        continue;
      }
      // 站点把这一页重定向回了已经采过的页面（典型：详情页换个 ?id=… 还是同一张页）：
      // 不重复收录，也不占页数。
      const key = snapshotIdentity(entry.page.url, entry.page.route);
      if (session.captured.has(key)) {
        this.skipPage(session, loaded.url, '重定向到已采过的页面');
        continue;
      }
      // 队列里的页面只负责采集；菜单 / 标签等交互发现留到队列走空时再做。
      await this.recordPage(session, entry.page);
    }
    if (session.stopped) {
      this.emitCrawl(session, 'stopped', undefined, 'stopped');
      return;
    }
    const skipped = session.skips.length
      ? `；跳过 ${session.skips.length} 页（${session.skips.slice(0, 3).join('；')}${
          session.skips.length > 3 ? '…' : ''
        }）`
      : '';
    // 结束原因要说清楚：队列走完 ≠ 站点采完，达到页数上限还能继续采。
    if (session.done >= session.max) {
      this.emitCrawl(
        session,
        'done',
        `已达页数上限，可以再采一批${skipped}`,
        'max',
      );
      return;
    }
    this.emitCrawl(session, 'done', `队列已走完${skipped}`, 'exhausted');
  }

  /**
   * 采集进入页面：先认这一页是什么，再决定采还是等人。每个页面都走这里，
   * 所以采集途中任何一次跳登录页都会停下来。
   */
  /**
   * 抓当前页并等它「有内容」：壳页面 / 晚渲染的 SPA（登录页、控制台）常在
   * load 之后几秒才挂出来；几乎没有正文时别急着定论，有限窗口内继续等。
   */
  private async captureSettled(
    session: CrawlSession,
  ): Promise<BrowserCaptureView> {
    let page = await this.captureIn(session.windowId, session.tabId);
    if (!page.login && page.text.trim().length < SPARSE_TEXT_LENGTH) {
      const deadline = Date.now() + SPARSE_PAGE_WAIT_MS;
      while (
        !session.stopped &&
        !page.login &&
        page.text.trim().length < SPARSE_TEXT_LENGTH &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        page = await this.captureIn(session.windowId, session.tabId).catch(
          () => page,
        );
      }
      if (!session.stopped) {
        await this.host?.waitForRender(session.windowId, session.tabId);
        page = await this.captureIn(session.windowId, session.tabId).catch(
          () => page,
        );
      }
    }
    return page;
  }

  private async enterPage(session: CrawlSession): Promise<PageEntry> {
    const page = await this.captureSettled(session);
    const origin = originOf(page.url);
    // 错误页 / chrome-error：没有可采的东西，也没法判定归属。
    if (!origin) return { type: 'skipped', reason: '页面没有加载出来' };
    if (page.login) {
      session.paused = true;
      this.emitCrawl(session, 'paused', '登录完成后点「继续采集」', 'login');
      return { type: 'login' };
    }
    // 统一登录 / SSO 把主文档送去了另一个域：不归这个站点，不采集。
    if (origin !== session.origin) {
      return { type: 'skipped', reason: '跳到了站外' };
    }
    return { type: 'page', page };
  }

  /** 采集一页：记账 → 交给调用方落盘 → 把这一页的链接排进队列（菜单优先）。 */
  private async recordPage(
    session: CrawlSession,
    page: BrowserCaptureView,
  ): Promise<void> {
    // 队列按页面身份记：同一路径的 query 变体不会再排进来；
    // 同 URL 的 SPA 屏按 route 区分身份。
    const key = snapshotIdentity(page.url, page.route);
    session.seen.add(key);
    session.captured.add(key);
    session.done += 1;
    await session.onPage(
      page,
      session.done,
      session.done + this.pendingOf(session),
    );
    // 主文档 + 同源子帧各自按自己的地址解析链接，合并去重后入队。
    const seen = new Set<string>();
    const collectLinks = (html: string, base: string): void => {
      for (const link of linksOf(html, base)) {
        if (seen.has(link.url)) continue;
        seen.add(link.url);
        this.enqueue(session, link.url, link.nav);
      }
    };
    collectLinks(page.html, page.url);
    for (const frame of page.frames) collectLinks(frame.html, frame.url);
  }

  /**
   * 入队唯一入口：站内、且不在「已见」集合里（队列中或已采集）才排队。
   * 已经在快照库里的页面连导航都不需要，直接跳过。
   */
  private enqueue(session: CrawlSession, value: string, nav: boolean): void {
    const url = normalizePageUrl(value);
    if (!url) return;
    const origin = originOf(url);
    if (origin !== session.origin) return;
    const key = pageKeyOf(url) ?? url;
    if (session.seen.has(key)) return;
    session.seen.add(key);
    (nav ? session.navQueue : session.queue).push(url);
  }

  /** 还没走的页数：菜单队列 + 普通队列。 */
  private pendingOf(session: CrawlSession): number {
    return session.navQueue.length + session.queue.length;
  }

  /** 跳过一页：不改采集页数，但把原因记下来，结束时汇总说清楚。 */
  private skipPage(session: CrawlSession, url: string, reason: string): void {
    session.skips.push(`${url}（${reason}）`);
    this.emitCrawl(session, 'running', `已跳过：${url}（${reason}）`);
  }

  /**
   * 继续采集：还是登录页就接着等；否则只把登录后的页面**重新入队**，
   * 由队列按同一套流程打开、采集（不在探索路径上直接收录）。
   */
  private async afterResume(session: CrawlSession): Promise<void> {
    if (!this.host || session.stopped || session.paused) return;
    const entry = await this.enterPage(session);
    // 人还没登录完：接着等，队列不动。
    if (entry.type === 'login') return;
    if (entry.type === 'skipped') {
      this.skipPage(session, session.lastUrl ?? session.seed, entry.reason);
      return;
    }
    const page = entry.page;
    // 登录前这一页可能已经排过（停在登录态）：删掉身份，允许重新排队。
    const key = snapshotIdentity(page.url, page.route);
    session.seen.delete(key);
    if (!session.captured.has(key)) this.enqueue(session, page.url, true);
    // 登录之后的菜单是一个新的信息架构：允许重新点一遍。
    session.clicked.clear();
    session.lastUrl = page.url;
    this.emitCrawl(session, 'running', '已继续：发现登录后的页面');
  }

  /**
   * 队列走空后的菜单探索：展开菜单、点子项，把点出来的地址排进队列。
   *
   * 探索本身不采集、不记账：所有页面都由队列统一打开。菜单有两条现实约束：
   *   - 后台多用 **hover 展开**（Ant Design 等），click 打不开子菜单；
   *   - 子菜单里的项点了会换页，弹层随之关闭，要再 hover 一次才能点下一项。
   * 所以这里先 hover 记录某个子菜单的叶子项，再逐个点它们；一项点完弹层
   * 关了，就重新 hover 同一个父项。父项的子项全部点过就永久跳过。
   * 叶子项按「角色 + 标签」只点一次，换页也不重复。
   */
  private async exploreIn(session: CrawlSession): Promise<boolean> {
    const previousActive = this.activeView?.(session.windowId) ?? null;
    let shifted = false;
    const focusCrawlTab = async (): Promise<void> => {
      if (!this.activeView || !this.controlView) return;
      if (this.activeView(session.windowId) === session.tabId) return;
      try {
        await this.controlView(session.windowId, 'activate', {
          id: session.tabId,
        });
        shifted = true;
      } catch {
        /* 没有可切换的视图：直接尝试点击 */
      }
    };
    try {
      return await this.exploreInActive(session, focusCrawlTab);
    } finally {
      if (
        shifted &&
        previousActive &&
        previousActive !== session.tabId &&
        this.activeView?.(session.windowId) === session.tabId
      ) {
        await this.controlView?.(session.windowId, 'activate', {
          id: previousActive,
        }).catch(() => undefined);
      }
    }
  }

  private async exploreInActive(
    session: CrawlSession,
    focusCrawlTab: () => Promise<void>,
  ): Promise<boolean> {
    const host = this.host;
    if (!host) return false;
    // 队列一开始就空的情况（种子页已收录）：标签刚打开，页面可能还没渲染，
    // 直接扫菜单会扫到空列表。先等当前这次加载和渲染结束。
    await host.waitForLoad(
      session.windowId,
      session.tabId,
      session.lastUrl ?? session.seed,
      6000,
    );
    await host.waitForRender(session.windowId, session.tabId);
    // 记下初始激活的自定义 tab（如金蝶的「主控台」）：点开同 URL 的 SPA 屏后
    // 用真实鼠标点回这个 tab 恢复菜单；任何文档重载都会掉登录。
    const restoreTab = await host
      .evaluateView<{ selector: string; label: string; role: string } | null>(
        session.windowId,
        session.tabId,
        `(${markActiveTab.toString()})()`,
      )
      .catch(() => null);
    const baseSteps: SnapshotStep[] = restoreTab
      ? [
          {
            type: 'click',
            label: restoreTab.label || '初始标签',
            role: restoreTab.role,
            selector: restoreTab.selector,
          },
        ]
      : [];
    let found = false;
    let used = 0;
    /** 每个子菜单父项展开后看到的叶子项。 */
    const children = new Map<string, Set<string>>();
    /** 子项已经全部点过的父项：不再 hover。 */
    const finished = new Set<string>();
    /** 叶子项对应的前置操作（展开父菜单的 hover 等）。 */
    const stepPrefixes = new Map<string, SnapshotStep[]>();
    const stepOf = (
      candidate: NavCandidate,
      type: SnapshotStep['type'],
    ): SnapshotStep => ({
      type,
      label: candidate.label,
      role: candidate.role,
      selector: candidate.selector,
      ...(candidate.frameUrl ? { frameUrl: candidate.frameUrl } : {}),
    });
    while (
      !session.stopped &&
      !session.paused &&
      used < EXPLORE_CLICKS &&
      session.clicks < EXPLORE_TOTAL &&
      // 队列攒够这一批要采的页数就收手：菜单再大也不越界。
      session.done + this.pendingOf(session) < session.max
    ) {
      const candidates = await this.candidates(session);
      // 优先点可见的叶子项（子菜单展开后的条目本身就是叶子）。
      const leaf = candidates.find(
        (item) => !item.submenu && !session.clicked.has(item.key),
      );
      if (leaf) {
        session.clicked.add(leaf.key);
        used += 1;
        session.clicks += 1;
        const point = await this.locate(session, leaf);
        if (!point) continue;
        const beforeUrl = await this.currentUrl(session);
        const beforePage = await this.captureIn(
          session.windowId,
          session.tabId,
        ).catch(() => null);
        await focusCrawlTab();
        await host.clickViewAt(
          session.windowId,
          session.tabId,
          point.x,
          point.y,
        );
        await host.waitForRender(session.windowId, session.tabId);
        if (session.stopped) return found;
        let afterUrl = await this.currentUrl(session);
        let afterPage = await this.captureIn(
          session.windowId,
          session.tabId,
        ).catch(() => null);
        if (
          beforePage !== null &&
          afterUrl === beforeUrl &&
          (afterPage === null ||
            this.pageSignature(beforePage) === this.pageSignature(afterPage))
        ) {
          // 同 URL 的延迟换屏：有些 SPA 点击后先在原地等接口再换内容，
          // 继续观察一个短窗口，别把还没渲染完的菜单当成没反应。
          const deadline = Date.now() + 2000;
          while (!session.stopped && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            const nextUrl = await this.currentUrl(session);
            const nextPage = await this.captureIn(
              session.windowId,
              session.tabId,
            ).catch(() => null);
            if (
              nextPage !== null &&
              this.pageSignature(beforePage) !== this.pageSignature(nextPage)
            ) {
              afterPage = nextPage;
              afterUrl = nextUrl;
              break;
            }
            if (nextUrl && nextUrl !== beforeUrl) {
              afterUrl = nextUrl;
              if (nextPage !== null) afterPage = nextPage;
              break;
            }
          }
        }
        const urlChanged = Boolean(afterUrl) && afterUrl !== beforeUrl;
        const contentChanged =
          beforePage !== null &&
          afterPage !== null &&
          this.pageSignature(beforePage) !== this.pageSignature(afterPage);
        if (!urlChanged && !contentChanged) continue;
        const entry = await this.enterPage(session);
        if (entry.type === 'login') return found;
        if (entry.type !== 'page') continue;
        if (urlChanged) {
          this.enqueue(session, entry.page.url, true);
          found = true;
          continue;
        }
        // 同一个 URL 下的 SPA 换屏（iframe 壳里的菜单）：没有新地址可导航，
        // 按「URL 路径 + 点击的菜单标签」挂成一页虚拟路由，直接记录。
        // 虚拟屏挂在真实 URL 所在目录下（与壳页面同级），菜单标签做叶子路由。
        const route = [...urlRouteOf(entry.page.url).slice(0, -1), leaf.label];
        const steps: SnapshotStep[] = [
          ...(stepPrefixes.get(leaf.key) ?? baseSteps),
          stepOf(leaf, 'click'),
        ];
        const page: BrowserCaptureView = {
          ...entry.page,
          route,
          title: leaf.label || entry.page.title,
          entry: session.seed,
          steps,
          fingerprint: fingerprintOf(entry.page),
        };
        const key = snapshotIdentity(page.url, page.route);
        if (!session.seen.has(key) && !session.captured.has(key)) {
          await this.recordPage(session, page);
          found = true;
        }
        // 金蝶这类点开菜单后初始屏会被自定义 tabs 切走：用真实鼠标点回
        // 初始激活的 tab 恢复菜单，绝不重载任何文档。
        if (
          !session.stopped &&
          !session.paused &&
          session.done + this.pendingOf(session) < session.max
        ) {
          if (!restoreTab) return found;
          const beforeSig = this.pageSignature(entry.page);
          const point = await host
            .evaluateView<{ x: number; y: number } | null>(
              session.windowId,
              session.tabId,
              `(${tabClickPoint.toString()})(${JSON.stringify(restoreTab.selector)})`,
            )
            .catch(() => null);
          if (!point) return found;
          await focusCrawlTab();
          await host.clickViewAt(
            session.windowId,
            session.tabId,
            point.x,
            point.y,
          );
          let restored = false;
          const deadline = Date.now() + 10_000;
          while (!session.stopped && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            const next = await this.captureIn(
              session.windowId,
              session.tabId,
            ).catch(() => null);
            if (!next) continue;
            if (next.login) break;
            if (this.pageSignature(next) !== beforeSig) {
              restored = true;
              break;
            }
          }
          if (session.stopped) return found;
          await host.waitForRender(session.windowId, session.tabId);
          const settled = await this.captureSettled(session);
          if (settled.login) {
            session.paused = true;
            this.emitCrawl(
              session,
              'paused',
              '登录完成后点「继续采集」',
              'login',
            );
            return found;
          }
          if (!restored) return found;
        }
        continue;
      }
      // 没有可点的叶子：展开下一个子菜单。
      const parent = candidates.find(
        (item) => item.submenu && !finished.has(item.key),
      );
      if (!parent) break;
      const recorded = children.get(parent.key);
      if (recorded) {
        if (Array.from(recorded).every((key) => session.clicked.has(key))) {
          finished.add(parent.key);
          continue;
        }
      }
      used += 1;
      session.clicks += 1;
      const beforeKeys = new Set(
        candidates.filter((item) => !item.submenu).map((item) => item.key),
      );
      const parentPoint = await this.locate(session, parent);
      if (!parentPoint) {
        finished.add(parent.key);
        continue;
      }
      await focusCrawlTab();
      await host.hoverView(
        session.windowId,
        session.tabId,
        parentPoint.x,
        parentPoint.y,
      );
      await host.waitForRender(session.windowId, session.tabId);
      if (recorded) continue;
      // 第一次展开这个子菜单：记下它新露出来的叶子项。
      const expanded = await this.candidates(session);
      const revealed = expanded.filter(
        (item) => !item.submenu && !beforeKeys.has(item.key),
      );
      children.set(parent.key, new Set(revealed.map((item) => item.key)));
      const parentSteps = [
        ...(stepPrefixes.get(parent.key) ?? baseSteps),
        stepOf(parent, 'hover'),
      ];
      for (const item of revealed) stepPrefixes.set(item.key, parentSteps);
      // 展开后什么都没有：不是可点的子菜单（或者 hover 没生效）。
      if (revealed.length === 0) finished.add(parent.key);
    }
    return found;
  }

  /** 页面内容签名：判断同 URL 点击后界面是否真的换了。 */
  private pageSignature(page: BrowserCaptureView): string {
    return `${page.url}\u0000${page.title}\u0000${page.text}\u0000${page.markdown}`;
  }

  /** 元素中心的视口坐标：页面只负责定位，输入交给宿主。 */
  private async locate(
    session: CrawlSession,
    candidate: NavCandidate,
  ): Promise<Point | null> {
    const host = this.host;
    if (!host) return null;
    const point = await host
      .evaluateView<Point | null>(
        session.windowId,
        session.tabId,
        `(${locateInteractive.toString()})(${JSON.stringify(candidate.label)}, ${JSON.stringify(candidate.role)})`,
      )
      .catch(() => null);
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return null;
    }
    return point;
  }

  /** 当前页可见的菜单候选（页面里直接跑 capture-script）。 */
  private async candidates(session: CrawlSession): Promise<NavCandidate[]> {
    const host = this.host;
    if (!host) return [];
    const list = await host
      .evaluateView<NavCandidate[]>(
        session.windowId,
        session.tabId,
        `(${listInteractive.toString()})()`,
      )
      .catch(() => []);
    return list ?? [];
  }

  /** 当前网页的地址：探索用它判断点击有没有换页。 */
  private async currentUrl(session: CrawlSession): Promise<string> {
    return (
      (await this.host
        ?.evaluateView<string>(session.windowId, session.tabId, 'location.href')
        .catch(() => '')) ?? ''
    );
  }

  private emitCrawl(
    session: CrawlSession,
    status: CrawlStatus,
    message?: string,
    reason?: CrawlProgress['reason'],
  ): void {
    if (session.stopped && status !== 'stopped') return;
    session.report({
      ...(reason === 'login'
        ? { loginTab: { workspaceId: session.windowId, id: session.tabId } }
        : {}),
      url: session.seed,
      domain: new URL(session.origin).hostname,
      done: session.done,
      total: Math.max(session.done + this.pendingOf(session), session.max),
      status,
      ...(message ? { message } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  async capture(id?: string): Promise<BrowserCaptureView> {
    const windowId = id ? this.tabWindow(id) : this.activeWindow();
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.captureIn(windowId, id);
  }

  private requireHost(name: string): void {
    if (!this.host) notImplemented(name);
  }
}
