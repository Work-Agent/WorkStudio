/**
 * Browser 能力：打开、导航、执行脚本、读取与采集。
 *
 * 标签按窗口（= 工作区）隔离：`browser/<wsId>/tabs`；agent 工具等没有窗口上下文的
 * 调用方沿用「活动窗口」的便捷方法，内部仍然落到具体窗口。
 */

import { net } from 'electron';
import { notImplemented } from '../../contract.ts';
import { discoverPages, linksOf, normalizePageUrl } from './crawl.ts';
import { clickInteractive, listInteractive } from '../shell/capture-script.ts';
import type { ShellHost } from '../shell/native.ts';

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

export interface BrowserCaptureView {
  url: string;
  title: string;
  excerpt: string;
  html: string;
  markdown: string;
  icon: string;
}

/** 采集会话的状态：paused 等人登录，stopped 是人工终止，done 是队列走完。 */
export type CrawlStatus = 'running' | 'paused' | 'done' | 'stopped' | 'error';

export interface CrawlProgress {
  url: string;
  domain: string;
  done: number;
  total: number;
  status: CrawlStatus;
  message?: string;
}

export type CrawlPageHandler = (
  page: BrowserCaptureView,
  done: number,
  total: number,
) => Promise<void> | void;

export interface CrawlOptions {
  report?: (progress: CrawlProgress) => void;
  /** 已经有快照的页面跳过：再次采集等于接着上次继续。 */
  skip?: (url: string) => boolean;
}

interface CrawlSession {
  windowId: string;
  tabId: string;
  origin: string;
  queue: string[];
  seen: Set<string>;
  max: number;
  done: number;
  paused: boolean;
  stopped: boolean;
  resume: (() => void) | null;
  /** 已经做过「点菜单/开关标签」探索的页数：只在入口页上做，避免无限点击。 */
  exploredPages: number;
  onPage: CrawlPageHandler;
  report: (progress: CrawlProgress) => void;
}

/** 登录页判据：有密码输入框才停，普通表单不拦。 */
const LOGIN_FORM = /<input[^>]+type=["']password["']/i;

export interface BrowserViewHandle {
  id: string;
  title: string;
  url?: string;
}

export type BrowserOpenView = (
  windowId: string,
  input: {
    id: string;
    type: 'web';
    title: string;
    url: string;
  },
) => Promise<BrowserViewHandle>;

interface WindowTabs {
  readonly tabs: Map<string, BrowserTab>;
  readonly byUrl: Map<string, string>;
  activeId: string | null;
}

export class BrowserCapability {
  private readonly windows = new Map<string, WindowTabs>();
  private crawlSession: CrawlSession | null = null;
  private seq = 0;

  constructor(
    private readonly host?: ShellHost,
    private readonly openView?: BrowserOpenView,
  ) {}

  private tabsOf(windowId: string): WindowTabs {
    let state = this.windows.get(windowId);
    if (!state) {
      state = { tabs: new Map(), byUrl: new Map(), activeId: null };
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

  forgetWindow(windowId: string): void {
    this.windows.delete(windowId);
  }

  list(windowId: string): BrowserTab[] {
    return [...this.tabsOf(windowId).tabs.values()];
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

  async openIn(
    windowId: string,
    url: string,
    title?: string,
  ): Promise<BrowserTab> {
    const state = this.tabsOf(windowId);
    const existingId = state.byUrl.get(url);
    const existing = existingId ? state.tabs.get(existingId) : null;
    if (existing) {
      await this.openView?.(windowId, {
        id: existing.id,
        type: 'web',
        title: existing.title,
        url,
      });
      this.host?.activateView(windowId, existing.id);
      for (const [key, item] of state.tabs) {
        state.tabs.set(key, { ...item, active: key === existing.id });
      }
      state.activeId = existing.id;
      return existing;
    }
    if (!this.host && !this.openView) notImplemented('browser/open');
    const id = `browser-${++this.seq}`;
    const input = {
      id,
      type: 'web' as const,
      title: title ?? url,
      url,
    };
    const view = this.openView
      ? await this.openView(windowId, input)
      : this.host!.openView(windowId, input);
    const tab: BrowserTab = {
      id,
      url,
      title: title ?? view.title,
      active: true,
    };
    state.byUrl.set(url, id);
    for (const [key, item] of state.tabs) {
      state.tabs.set(key, { ...item, active: false });
    }
    state.tabs.set(id, tab);
    state.activeId = id;
    return tab;
  }

  async navigateIn(windowId: string, id: string, url: string): Promise<void> {
    this.requireHost('browser/navigate');
    this.host!.navigateView(windowId, id, url);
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

  async clickIn(windowId: string, id: string, selector: string): Promise<void> {
    this.requireHost('browser/click');
    await this.host!.evaluateView(
      windowId,
      id,
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('element not found'); el.click(); })()`,
    );
  }

  async click(id: string, selector: string): Promise<void> {
    const windowId = this.tabWindow(id);
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.clickIn(windowId, id, selector);
  }

  async typeIn(
    windowId: string,
    id: string,
    selector: string,
    text: string,
  ): Promise<void> {
    this.requireHost('browser/type');
    await this.host!.evaluateView(
      windowId,
      id,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('element not found');
        el.focus();
        el.value = ${JSON.stringify(text)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    );
  }

  async type(id: string, selector: string, text: string): Promise<void> {
    const windowId = this.tabWindow(id);
    if (!windowId) throw new Error(`网页标签不存在：${id}`);
    return this.typeIn(windowId, id, selector, text);
  }

  async screenshotIn(windowId: string, id: string): Promise<Uint8Array> {
    this.requireHost('browser/screenshot');
    return this.host!.screenshotView(windowId, id);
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
    return {
      url: page.url,
      title: page.title,
      excerpt: page.excerpt,
      html: page.html,
      markdown: page.markdown,
      icon: page.icon,
    };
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
    return this.crawlIn(this.activeWindow(), seed, max, onPage, options);
  }

  async crawlIn(
    windowId: string,
    seed: string,
    max: number,
    onPage: CrawlPageHandler,
    options: CrawlOptions = {},
  ): Promise<number> {
    this.requireHost('browser/crawl');
    if (this.crawlSession) throw new Error('已有采集任务在进行');
    const normalized = normalizePageUrl(seed);
    if (!normalized) throw new Error(`不是可采集的网址：${seed}`);
    const limit = Math.max(1, Math.min(max, 200));
    // 先把种子页打开：用户在采集过程中可能要登录，页面必须一直开着。
    const tab = await this.openIn(windowId, normalized);
    const report = options.report ?? (() => undefined);
    const session: CrawlSession = {
      windowId,
      tabId: tab.id,
      origin: new URL(normalized).origin,
      queue: [],
      seen: new Set(),
      max: limit,
      done: 0,
      paused: false,
      stopped: false,
      resume: null,
      exploredPages: 0,
      onPage,
      report,
    };
    this.crawlSession = session;
    try {
      this.emitCrawl(session, 'running', '正在发现页面');
      const seeds = await discoverPages(
        normalized,
        limit,
        (url) =>
          net.fetch(url, {
            signal: AbortSignal.timeout(5000),
          }) as Promise<Response>,
        { budgetMs: 12_000 },
      );
      for (const url of seeds) {
        if (session.seen.has(url)) continue;
        if (options.skip?.(url)) continue;
        session.seen.add(url);
        session.queue.push(url);
      }
      this.emitCrawl(session, 'running');
      await this.runCrawl(session);
      return session.done;
    } finally {
      this.crawlSession = null;
    }
  }

  /** 继续被暂停的采集（登录之后、或者人工暂停之后）。 */
  resumeCrawl(): void {
    const session = this.crawlSession;
    if (!session || !session.paused) return;
    session.paused = false;
    const resume = session.resume;
    session.resume = null;
    this.emitCrawl(session, 'running');
    resume?.();
  }

  /** 暂停：页面与队列都留着，继续时从当前队列往下走。 */
  pauseCrawl(message = '已暂停'): void {
    const session = this.crawlSession;
    if (!session || session.paused || session.stopped) return;
    session.paused = true;
    this.emitCrawl(session, 'paused', message);
  }

  stopCrawl(): void {
    const session = this.crawlSession;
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
        continue;
      }
      const next = session.queue.shift();
      if (!next) break;
      const url = next;
      if (this.openView) {
        await this.openView(session.windowId, {
          id: session.tabId,
          type: 'web',
          title: url,
          url,
        });
      } else {
        this.host!.navigateView(session.windowId, session.tabId, url);
      }
      const loaded = await this.host!.waitForLoad(
        session.windowId,
        session.tabId,
        url,
      );
      if (!loaded) {
        // 打不开就跳过：一次失败不该拖住整站。
        this.emitCrawl(session, 'running', `打不开，已跳过：${url}`);
        continue;
      }
      await this.host!.waitForSettle(session.windowId, session.tabId);
      const page = await this.captureIn(session.windowId, session.tabId);
      // 登录页不采集：没有账号密码就抓不到内容，存下来只是噪声。
      // 停下来等人，登录完成后点「继续采集」从队列往下走。
      if (LOGIN_FORM.test(page.html)) {
        session.paused = true;
        this.emitCrawl(session, 'paused', '需要登录：登录完成后点「继续采集」');
        continue;
      }
      session.done += 1;
      await session.onPage(
        page,
        session.done,
        session.done + session.queue.length,
      );
      for (const href of linksOf(page.html, url)) {
        const next = normalizePageUrl(href);
        if (!next || session.seen.has(next)) continue;
        if (new URL(next).origin !== session.origin) continue;
        session.seen.add(next);
        session.queue.push(next);
      }
      // 后台类站点没有可爬链接：点一遍菜单 / 标签 / 按钮，把新页面也收进来。
      if (session.exploredPages < 2) await this.exploreIn(session, url);
    }
    this.emitCrawl(session, session.stopped ? 'stopped' : 'done');
  }

  /**
   * 交互式探索：点开页面上的导航元素，新出现的页面按单页采集收下，然后回到原页。
   * 登录之后「继续采集」走的就是这条路——用户不用自己翻菜单。
   */
  private async exploreIn(
    session: CrawlSession,
    parentUrl: string,
  ): Promise<void> {
    const host = this.host;
    if (!host) return;
    session.exploredPages += 1;
    const candidates =
      (await host
        .evaluateView<Array<{ label: string; role: string }>>(
          session.windowId,
          session.tabId,
          `(${listInteractive.toString()})()`,
        )
        .catch(() => [])) ?? [];
    for (const candidate of candidates.slice(0, 3)) {
      if (session.stopped || session.paused) return;
      if (session.done >= session.max) return;
      const clicked = await host
        .evaluateView<boolean>(
          session.windowId,
          session.tabId,
          `(${clickInteractive.toString()})(${JSON.stringify(candidate.label)}, ${JSON.stringify(candidate.role)})`,
        )
        .catch(() => false);
      if (!clicked) continue;
      await host.waitForSettle(session.windowId, session.tabId);
      const page = await this.captureIn(session.windowId, session.tabId);
      const same = page.url === parentUrl;
      if (!same && !session.seen.has(page.url)) {
        session.seen.add(page.url);
        session.done += 1;
        await session.onPage(
          page,
          session.done,
          session.done + session.queue.length,
        );
        for (const href of linksOf(page.html, page.url)) {
          const next = normalizePageUrl(href);
          if (!next || session.seen.has(next)) continue;
          if (new URL(next).origin !== session.origin) continue;
          session.seen.add(next);
          session.queue.push(next);
        }
      }
      // 回到父页继续下一个菜单项：复用采集用的那个标签，不能另开新标签，
      // 否则后续导航都在旧标签上、外面看起来像开了好几个页面。
      if (this.openView) {
        await this.openView(session.windowId, {
          id: session.tabId,
          type: 'web',
          title: parentUrl,
          url: parentUrl,
        });
      } else {
        host.navigateView(session.windowId, session.tabId, parentUrl);
      }
      await host.waitForLoad(session.windowId, session.tabId, parentUrl);
      await host.waitForSettle(session.windowId, session.tabId);
    }
  }

  private emitCrawl(
    session: CrawlSession,
    status: CrawlStatus,
    message?: string,
  ): void {
    session.report({
      url: session.queue[0] ?? '',
      domain: new URL(session.origin).hostname,
      done: session.done,
      total: Math.max(session.done + session.queue.length, session.max),
      status,
      ...(message ? { message } : {}),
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
