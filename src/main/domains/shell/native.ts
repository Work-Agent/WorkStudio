/**
 * Electron shell 宿主：窗口与 WebContentsView 的唯一具体实现。
 *
 * 不定义 Host interface；domain 直接依赖这个具体类。它只做平台动作，
 * 不持有业务状态，窗口/视图投影仍由 shell 聚合状态维护。
 */

import type { PluginViewCloseReason } from '@work-studio/sdk';
import {
  BRIDGE_CHANNELS,
  FOCUS_WORKSPACE_SEARCH,
  STARTUP_PROFILE_ARG,
  TASK_REMINDER_SOUND,
  type TaskReminderSoundDetail,
} from '../../../shared/channels.ts';
import {
  BrowserWindow,
  Menu,
  View,
  WebContentsView,
  app,
  clipboard,
  dialog,
  nativeTheme,
  screen,
  shell,
} from 'electron';
import type { BrowserWindowConstructorOptions, WebContents } from 'electron';
import type { Origins } from '../../ipc/origins.ts';
import type { ViewType } from '../../contract.ts';
import { CallFailure } from '../../contract.ts';
import { basename, dirname, join } from 'node:path';
import { PRODUCT_NAME } from '../../../shared/product.ts';
import type { LayoutSnapshot } from '../../../shared/types.ts';
import { defaultLayout } from './layout.ts';
import {
  TITLEBAR_HEIGHT,
  TITLEBAR_OVERLAY_COLORS,
} from '../../../shared/titlebar.ts';
import { hardenWebContents } from '../../platform/policy.ts';
import { recoverFromRendererCrash } from '../../platform/crash-guard.ts';
import { chromeUserAgent } from '../../platform/user-agent.ts';
import {
  isPluginManagementPage,
  parsePluginUrl,
} from '../../../shared/pages.ts';
import {
  capturePage,
  interactTarget,
  scrollControl,
  waitForContentSettled,
  waitForPageReady,
} from './capture-script.ts';
import { WORKSPACE_ARG } from '../../../shared/channels.ts';
import { copyLocalFile, localFileOf, localFolderOf } from './local-files.ts';
import {
  markStartupEvent,
  startupProfileEnabled,
} from '../../diagnostics/startup-profile.ts';

/** 诊断开启时给渲染进程带上开关参数；关闭时不改变参数列表。 */
function profileArgs(args: string[]): string[] {
  return startupProfileEnabled() ? [...args, STARTUP_PROFILE_ARG] : args;
}
import {
  clearWebMarker,
  previewAction,
  verifyWebTarget,
  type WebActionReview,
} from './web-action.ts';
import { CdpClient } from './cdp.ts';
import type { ViewRecord, WindowRecord } from './domains.ts';

export interface ShellWindowOptions {
  width?: number;
  height?: number;
  show?: boolean;
  browserWindow?: BrowserWindowConstructorOptions;
  theme?: 'light' | 'dark';
}

export interface ShellHostOptions {
  origins: Origins;
  preload?: string;
  capturePreload?: string;
  shellUrl?: string;
  assistantUrl?: string;
  overlayUrl?: string;
  welcomeUrl?: string;
  openWebLink?: (windowId: string, url: string, background: boolean) => void;
  captureUrl?: string;
  isolatedBrowser?: (workspaceId: string) => boolean;
  window?: ShellWindowOptions;
}

export interface ViewOpenInput {
  onLoading?: (loading: boolean) => void;
  id?: string;
  type: ViewType;
  title: string;
  url?: string;
}

interface WindowEntry {
  window: BrowserWindow;
  pendingOpen?: symbol;
  record: WindowRecord;
  content: View;
  shell: WebContentsView;
  senderId: string;
}

interface ViewEntry {
  record: ViewRecord;
  view: WebContentsView;
  parent: View;
  windowId: string;
  senderId: string;
  /** 内容视图在首个文档就绪后显示。 */
  ready: boolean;
  /** 网页最近一次主文档加载；重定向前后的地址都记在这里。 */
  load: WebLoad | null;
}

/**
 * 一次主文档加载。
 *
 * 301/302/303/307/308 与 SSO 跳转都发生在同一次加载里：`requested` 是发起方
 * 要求的地址，`url` 是浏览器最终停下的地址，两者不同才是正常结果，不是失败。
 */
interface WebLoad {
  requested: string;
  url: string;
  /** 主文档已经提交：document 属于最终地址。 */
  committed: boolean;
  /** 主文档加载结束的时间戳；页面又开始新一轮导航时清空。 */
  settledAt: number | null;
  /** 失败原因（`did-fail-load`，超时不算）。 */
  error: string | null;
}

/** 一次加载的结果：地址取最终文档，不是发起方要求的那个。 */
export interface LoadOutcome {
  ok: boolean;
  url: string;
  error?: string;
}

/** 一次点击的落点与遮挡情况：真实鼠标打到的坐标，以及命中点上是不是别的元素。 */
export interface ClickOutcome {
  x: number;
  y: number;
  occluded?: string;
}

type Rect = { x: number; y: number; width: number; height: number };

export type ZoomAction = 'in' | 'out' | 'reset';
type ZoomTarget = 'shell' | 'view' | 'logs';

/** 首屏结束后再观望一会儿：SPA 常在首屏之后才跳去统一登录页。 */
const REDIRECT_GRACE_MS = 600;

/** 主文档仍未提交时，地址栏接管加载反馈，打开命令不再阻塞界面。 */
const LOADING_INDICATOR_MS = 200;

/** 页面 onClose 收尾的时限：到点就销毁，不让一个卡住的页面拖住关闭。 */
const CLOSE_HOOK_TIMEOUT_MS = 1000;

/** Chromium 的失败码 → 一句能看懂的原因；不认识的直接给原始描述。 */
function describeLoadFailure(code: number, description: string): string {
  switch (code) {
    case -200:
      return `证书不受信任（${description}）`;
    case -201:
      return `证书已过期（${description}）`;
    case -202:
      return `证书与域名不匹配（${description}）`;
    case -105:
    case -137:
      return `域名解析失败（${description}）`;
    case -102:
      return `连接被拒绝（${description}）`;
    case -106:
      return `网络已断线（${description}）`;
    case -118:
    case -7:
      return `连接超时（${description}）`;
    case -501:
      return `页面含有不安全的内容（${description}）`;
    default:
      return description || `加载失败（${code}）`;
  }
}

/** 地址比较不看 hash：同一文档的页内路由不算另一次加载。 */
function stripHash(value: string): string {
  return (value || '').split('#')[0] ?? '';
}

/** OAuth 授权回传地址：本机回调路径或带 code 参数。 */
function isLoopbackCallback(value: string): boolean {
  if (!/^https?:\/\/(localhost|127\.0\.0\.1):\d+\//i.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      /(?:^|\/)callback$/i.test(url.pathname) || url.searchParams.has('code')
    );
  } catch {
    return false;
  }
}

export class ShellHost {
  /** 网页自动化的 CDP 会话（点击 / 输入 / 求值 / 截图）。 */
  private readonly cdp = new CdpClient();
  /** 每扇原生窗口只挂一个工作台，未挂载的工作台仍保留会话和页面。 */
  private readonly displayed = new Map<BrowserWindow, string>();
  private activeWorkspaceId: string | null = null;
  private readonly windows = new Map<string, WindowEntry>();
  /** key = `${windowId}\u0000${viewId}`：同一 contentPath 可在不同窗口各自成页。 */
  private readonly views = new Map<string, ViewEntry>();
  private readonly replacingPlugins = new Set<string>();
  /** 登记了 onClose 钩子的视图：key = viewKey。 */
  private readonly closeHooked = new Set<string>();
  /** 正在等页面收尾的关闭：webContents.id → 放行。 */
  private readonly pendingClose = new Map<number, () => void>();
  private readonly windowClosedListeners = new Set<(id: string) => void>();
  private readonly viewClosedListeners = new Set<
    (windowId: string, viewId: string) => void
  >();
  private readonly windowActivatedListeners = new Set<(id: string) => void>();
  private readonly windowResizedListeners = new Set<(id: string) => void>();
  /** 网页视图加载完成：宿主用它做「已采集域名的后续页面自动进快照」。 */
  private readonly pageSettledListeners = new Set<
    (windowId: string, viewId: string) => void
  >();
  /** 网页主文档地址变化：壳层记录跟着走（302 / SSO / 页内路由都算）。 */
  private readonly webNavigatedListeners = new Set<
    (windowId: string, viewId: string, url: string) => void
  >();
  private readonly layouts = new Map<string, LayoutSnapshot>();
  private logWindow: BrowserWindow | null = null;
  private seq = 0;
  /** 真正退出中：放行窗口关闭，不再拦截成后台隐藏。 */
  private quitting = false;
  /** 业务主动关窗（移除工作区 / 退出清理）：不走收进托盘。 */
  private readonly closingWindows = new WeakSet<BrowserWindow>();
  private revealHandler: ((workspaceId: string) => unknown) | null = null;
  /** 内容视图当前缩放；壳层固定 1，不被缩放。 */
  private appearanceZoom = 1;
  /** 滚轮 / 菜单的缩放请求统一交给 shell 域改写并持久化。 */
  private zoomRequestHandler: ((action: ZoomAction) => void) | null = null;

  private static viewKey(windowId: string, viewId: string): string {
    return `${windowId}\u0000${viewId}`;
  }

  private viewOf(windowId: string, viewId: string): ViewEntry | undefined {
    return this.views.get(ShellHost.viewKey(windowId, viewId));
  }

  constructor(private readonly options: ShellHostOptions) {}

  onWindowClosed(listener: (id: string) => void): () => void {
    this.windowClosedListeners.add(listener);
    return () => this.windowClosedListeners.delete(listener);
  }

  onWindowResized(listener: (id: string) => void): () => void {
    this.windowResizedListeners.add(listener);
    return () => this.windowResizedListeners.delete(listener);
  }

  onViewClosed(
    listener: (windowId: string, viewId: string) => void,
  ): () => void {
    this.viewClosedListeners.add(listener);
    return () => this.viewClosedListeners.delete(listener);
  }

  onWebPageSettled(
    listener: (windowId: string, viewId: string) => void,
  ): () => void {
    this.pageSettledListeners.add(listener);
    return () => this.pageSettledListeners.delete(listener);
  }

  /** 网页主文档换了地址：重定向、登录跳转、页内路由都会走到这里。 */
  onWebNavigated(
    listener: (windowId: string, viewId: string, url: string) => void,
  ): () => void {
    this.webNavigatedListeners.add(listener);
    return () => this.webNavigatedListeners.delete(listener);
  }

  onWindowActivated(listener: (id: string) => void): () => void {
    this.windowActivatedListeners.add(listener);
    return () => this.windowActivatedListeners.delete(listener);
  }

  /**
   * 日志窗：独立 BrowserWindow（不是壳层里的视图）。
   *
   * 日志是主进程的：DevTools 里只能看到 renderer 那一层，所以单独开一扇窗，
   * 页面对 `shell/logs` 订阅就能实时跟着主进程刷新。
   */
  openLogsWindow(): void {
    const existing = this.logWindow;
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
    const workspaceId = this.activeWindow();
    const win = new BrowserWindow({
      width: 1040,
      height: 660,
      title: '日志',
      backgroundColor: this.backgroundColor(),
      ...(this.options.window?.browserWindow?.titleBarStyle
        ? { titleBarStyle: this.options.window.browserWindow.titleBarStyle }
        : {}),
      webPreferences: {
        ...(this.options.preload ? { preload: this.options.preload } : {}),
        contextIsolation: true,
        sandbox: true,
        additionalArguments: profileArgs([
          `${WORKSPACE_ARG}${workspaceId ?? ''}`,
        ]),
      },
    });
    hardenWebContents(win.webContents);
    this.configureZoom(win.webContents, 'logs');
    recoverFromRendererCrash(win.webContents, 'logs');
    // 独立窗口同样是视图来源：不登记就没有命令与订阅权限。
    this.options.origins.register(String(win.webContents.id), {
      type: 'view',
      viewId: 'logs',
      viewType: 'page',
      ...(workspaceId ? { workspaceId } : {}),
    });
    win.on('closed', () => {
      this.logWindow = null;
    });
    this.logWindow = win;
    void win.loadURL('work://studio/logs');
  }

  openWindow(
    workspaceId: string,
    sourceId?: string,
    newWindow = false,
  ): WindowRecord {
    markStartupEvent('shell.openWindow', { workspaceId, newWindow });
    const existing = this.windows.get(workspaceId);
    if (existing && this.displayed.get(existing.window) === workspaceId) {
      this.focusWindow(workspaceId);
      return existing.record;
    }
    const source = sourceId
      ? this.windows.get(sourceId)
      : this.activeWindowEntry();
    const window = (!newWindow && source?.window) || this.createWorkbench();
    if (existing) {
      existing.window = window;
      this.focusWindow(workspaceId);
      if (this.options.window?.show !== false && !window.isVisible())
        window.show();
      return existing.record;
    }
    const shellView = new WebContentsView({
      webPreferences: {
        ...(this.options.preload ? { preload: this.options.preload } : {}),
        contextIsolation: true,
        sandbox: true,
        ...this.options.window?.browserWindow?.webPreferences,
        additionalArguments: profileArgs([`${WORKSPACE_ARG}${workspaceId}`]),
      },
    });
    shellView.setBackgroundColor(this.backgroundColor());
    this.configureZoom(shellView.webContents, 'shell');
    hardenWebContents(shellView.webContents);
    recoverFromRendererCrash(shellView.webContents, `shell:${workspaceId}`);
    const content = new View();
    content.addChildView(shellView);
    const record: WindowRecord = { id: workspaceId, workspaceId, active: true };
    const senderId = String(shellView.webContents.id);
    const entry: WindowEntry = {
      window,
      record,
      content,
      shell: shellView,
      senderId,
    };
    this.windows.set(workspaceId, entry);
    this.registerShellOrigin(senderId, workspaceId);
    this.focusWindow(workspaceId);
    if (this.options.window?.show !== false && !window.isVisible()) {
      shellView.webContents.once('did-finish-load', () => {
        if (!window.isDestroyed()) window.show();
      });
    }
    if (this.options.shellUrl)
      void shellView.webContents.loadURL(this.options.shellUrl);

    const systemViews = [
      { type: 'assistant', title: 'AI 助手', url: this.options.assistantUrl },
      { type: 'overlay', title: '对话框', url: this.options.overlayUrl },
      { type: 'capture', title: '捕获层', url: this.options.captureUrl },
    ] as const;
    for (const { type, title, url } of systemViews) {
      if (url)
        this.mountView(entry, {
          id: `${type}:${workspaceId}`,
          type,
          title,
          url,
        });
    }
    return record;
  }

  private createWorkbench(): BrowserWindow {
    const isMac = process.platform === 'darwin';
    const theme =
      this.options.window?.theme ??
      (nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
    const background = theme === 'dark' ? '#1a1c1d' : '#f4f4f5';
    const window = new BrowserWindow({
      width: this.options.window?.width ?? 1440,
      height: this.options.window?.height ?? 900,
      minWidth: 700,
      minHeight: 600,
      show: false,
      title: PRODUCT_NAME,
      backgroundColor: background,
      titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
      ...(isMac
        ? {
            // 12px 原生按钮垂直居中；20px 与系统窗口边距一致。
            trafficLightPosition: { x: 20, y: (TITLEBAR_HEIGHT - 12) / 2 },
          }
        : {
            titleBarOverlay: {
              ...(theme === 'light'
                ? TITLEBAR_OVERLAY_COLORS.light
                : TITLEBAR_OVERLAY_COLORS.dark),
              height: TITLEBAR_HEIGHT,
            },
          }),
      ...this.options.window?.browserWindow,
      webPreferences: { contextIsolation: true, sandbox: true },
    });
    hardenWebContents(window.webContents);
    window.on('close', (event) => {
      // 非 macOS 点叉号只收进托盘：后台任务、提醒和壳层渲染都要继续活着。
      if (
        process.platform === 'darwin' ||
        this.quitting ||
        this.closingWindows.has(window)
      ) {
        return;
      }
      event.preventDefault();
      window.hide();
    });
    window.on('focus', () => {
      const id = this.displayed.get(window);
      if (id) this.activateWindow(id);
    });
    const relayout = (): void => {
      const id = this.displayed.get(window);
      if (!id) return;
      for (const listener of this.windowResizedListeners) listener(id);
      this.resizeWindow(id);
    };
    window.on('resize', relayout);
    // 最小化 / 隐藏时原生子视图会被清成 0×0，Windows 恢复窗口不会补发 resize；
    // 不重排的话壳层与内容视图停在 0×0，窗口只剩底色和系统按钮。
    window.on('restore', relayout);
    window.on('show', relayout);
    window.on('closed', () => {
      const closed = this.displayed.get(window);
      this.displayed.delete(window);
      const remaining = this.displayed.keys().next().value;
      // 仍有其他窗口时保留工作台，避免关窗打断后台网页操作或丢失草稿。
      for (const [id, entry] of this.windows) {
        if (entry.window !== window) continue;
        if (remaining) entry.window = remaining;
        else this.forgetWindow(id);
      }
      if (remaining) {
        const active =
          closed === this.activeWorkspaceId
            ? this.displayed.get(remaining)
            : this.activeWorkspaceId;
        if (active) this.activateWindow(active);
      }
    });
    return window;
  }

  openWelcome(windowId: string): ViewRecord | null {
    if (!this.options.welcomeUrl) return null;
    const windowEntry = this.windows.get(windowId);
    if (!windowEntry) return null;
    return this.mountView(windowEntry, {
      id: 'welcome',
      type: 'page',
      title: '我的工作',
      url: this.options.welcomeUrl,
    });
  }

  /** 只允许窗口最近一次打开请求在异步解析结束时切换前台。 */
  beginViewOpen(windowId: string): () => boolean {
    const entry = this.windows.get(windowId);
    if (!entry) throw new Error(`没有可用的工作区窗口：${windowId}`);
    const token = Symbol();
    entry.pendingOpen = token;
    return () => this.windows.get(windowId)?.pendingOpen === token;
  }

  focusWindow(id: string): void {
    const entry = this.windows.get(id);
    if (!entry || entry.window.isDestroyed()) return;
    const window = entry.window;
    const displayed = this.displayed.get(window);
    if (displayed !== id) {
      const previous = displayed && this.windows.get(displayed);
      if (previous) window.contentView.removeChildView(previous.content);
      this.displayed.set(window, id);
      window.contentView.addChildView(entry.content);
      this.resizeWindow(id);
      for (const listener of this.windowResizedListeners) listener(id);
      entry.shell.webContents.focus();
    }
    this.activateWindow(id);
    if (window.isMinimized()) window.restore();
    if (window.isVisible()) window.focus();
  }

  windowSize(id: string): { width: number; height: number } | null {
    const window = this.windows.get(id)?.window;
    if (!window || window.isDestroyed()) return null;
    const [width = 0, height = 0] = window.getContentSize();
    return { width, height };
  }

  async pickDirectory(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  }

  async pickFile(extensions: string[] = []): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      ...(extensions.length > 0
        ? { filters: [{ name: '文件', extensions }] }
        : {}),
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  }

  async openPath(path: string): Promise<void> {
    const error = await shell.openPath(path);
    if (error) throw new CallFailure('failed', `无法打开：${error}`);
  }

  /** 在系统文件管理器中定位；只接受存在的 file:// 引用。 */
  revealRef(ref: string): void {
    shell.showItemInFolder(localFileOf(ref).path);
  }

  /** 复制文件路径到剪贴板；只接受存在的 file:// 引用。 */
  copyPath(ref: string): void {
    clipboard.writeText(localFileOf(ref).path);
  }

  /** 打开文件所在文件夹（与「定位到文件」区分）；只接受 file:// 引用。 */
  async openFolder(ref: string): Promise<string> {
    const folder = localFolderOf(ref);
    const error = await shell.openPath(folder);
    if (error) throw new CallFailure('failed', `无法打开文件夹：${error}`);
    return folder;
  }

  /** 用系统默认应用打开文件；只接受 file:// 引用。 */
  async openFileRef(ref: string): Promise<void> {
    const { path, isDirectory } = localFileOf(ref);
    if (isDirectory) throw new CallFailure('invalid', '文件夹不能按文件打开');
    const error = await shell.openPath(path);
    if (error) throw new CallFailure('failed', `无法打开文件：${error}`);
  }

  /**
   * 另存为：目标路径只由主进程的保存对话框产生，不接受调用方传入路径；
   * 源只能是本地文件（P0 不做跨来源字节导出）。
   */
  async saveAsRef(ref: string): Promise<{ cancelled: boolean; path?: string }> {
    const { path, isDirectory } = localFileOf(ref);
    if (isDirectory) throw new CallFailure('invalid', '只能另存为文件');
    const target = await this.showSaveDialog(basename(path), dirname(path));
    if (!target) return { cancelled: true };
    const saved = await copyLocalFile(path, target);
    return { cancelled: false, path: saved };
  }

  /** 保存对话框：只返回用户选定的目标路径，是否真的写入由调用方决定。 */
  async showSaveDialog(
    defaultName?: string,
    directory?: string,
  ): Promise<string | null> {
    // 传入默认目录时只取 basename，名称里的路径分隔符不能把位置带出
    // 目录；"." 与 ".." 不能作为文件名，直接丢弃。未传目录时保持原行为。
    let defaultPath = defaultName ?? '';
    if (directory) {
      const name = basename(defaultName ?? '');
      const safeName = name === '.' || name === '..' ? '' : name;
      defaultPath = safeName ? join(directory, safeName) : directory;
    }
    const options = {
      title: '保存文件',
      ...(defaultPath ? { defaultPath } : {}),
    };
    const window =
      BrowserWindow.getFocusedWindow() ?? this.activeWindowEntry()?.window;
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options);
    return result.canceled ? null : (result.filePath ?? null);
  }

  /** 仅 http(s)：file/work/plugin 等协议一律不交给系统浏览器。 */
  async openExternal(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) throw new Error('只允许打开网页链接');
    await shell.openExternal(url);
  }

  popupMenu(
    items: Array<{ id: string; label: string; disabled?: boolean }>,
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const menu = Menu.buildFromTemplate(
        items.map((item) => ({
          label: item.label,
          enabled: item.disabled !== true,
          click: () => resolve(item.id),
        })),
      );
      menu.popup({ callback: () => resolve(null) });
    });
  }

  windowCursor(id: string): { x: number; y: number } | null {
    const window = this.windows.get(id)?.window;
    if (!window || window.isDestroyed()) return null;
    const bounds = window.getContentBounds();
    const point = screen.getCursorScreenPoint();
    return { x: point.x - bounds.x, y: point.y - bounds.y };
  }

  closeWindow(id: string): void {
    const window = this.windows.get(id)?.window;
    this.forgetWindow(id);
    if (!window || this.displayed.has(window) || window.isDestroyed()) return;
    // 移除当前工作区时，最后一个窗口仍然可以承载之前切走的工作台。
    const fallback =
      this.displayed.size === 0 &&
      [...this.windows.values()].find((entry) => entry.window === window);
    if (fallback) this.focusWindow(fallback.record.id);
    else {
      this.closingWindows.add(window);
      window.close();
    }
  }

  listWindows(): WindowRecord[] {
    return [...this.windows.values()].map(({ record, window }) => ({
      ...record,
      visible: this.displayed.get(window) === record.id,
    }));
  }

  activeWindow(): string | null {
    return this.activeWorkspaceId;
  }

  /** 创建时不切换前台，由标签集合统一决定是否激活。 */
  openView(windowId: string, input: ViewOpenInput): ViewRecord {
    const windowEntry = this.windows.get(windowId);
    if (!windowEntry) throw new Error(`没有可用的工作区窗口：${windowId}`);
    const record = this.mountView(windowEntry, input);
    // 后台网页尚未激活时，原生导航不能先改掉壳层的旧地址，否则重定向事件会被当成无变化。
    return record.type === 'web' ? { ...record } : record;
  }

  lockPluginViews(pluginId: string, label: string): () => void {
    const open = [...this.views.values()].some(
      ({ record }) => parsePluginUrl(record.url ?? '')?.id === pluginId,
    );
    if (open) {
      throw new CallFailure(
        'failed',
        `请保存并关闭所有「${label}」页面，再更新或恢复插件。`,
      );
    }
    this.replacingPlugins.add(pluginId);
    return () => this.replacingPlugins.delete(pluginId);
  }

  private assertPluginPageAvailable(url: string): void {
    const plugin = parsePluginUrl(url);
    if (plugin && this.replacingPlugins.has(plugin.id)) {
      throw new CallFailure('failed', '插件正在更新，请稍后打开页面。');
    }
  }

  /** pi 内置 OAuth 自己处理凭证，只有显式标记的授权标签按回跳地址收尾。 */
  closeOnOAuthCallback(windowId: string, id: string): void {
    const entry = this.viewOf(windowId, id);
    if (!entry) return;
    entry.view.webContents.on(
      'did-navigate',
      (_event: unknown, url: string) => {
        if (!isLoopbackCallback(url)) return;
        setTimeout(() => {
          if (this.viewOf(windowId, id) === entry) {
            this.closeView(windowId, id, 'host');
          }
        }, 800);
      },
    );
  }

  private mountView(
    windowEntry: WindowEntry,
    input: ViewOpenInput,
  ): ViewRecord {
    if (input.url) this.assertPluginPageAvailable(input.url);
    const windowId = windowEntry.record.id;
    const existing = input.id ? this.viewOf(windowId, input.id) : undefined;
    if (existing) return existing.record;
    const id = input.id ?? `view-${++this.seq}`;
    markStartupEvent('shell.mountView', {
      windowId,
      viewId: id,
      type: input.type,
      ...(input.url ? { url: input.url } : {}),
    });
    const dev = Boolean(process.env['ELECTRON_RENDERER_URL']);
    const view = new WebContentsView({
      webPreferences: {
        ...(input.type === 'capture'
          ? this.options.capturePreload
            ? { preload: this.options.capturePreload }
            : {}
          : input.type !== 'web' && this.options.preload
            ? { preload: this.options.preload }
            : {}),
        contextIsolation: true,
        sandbox: true,
        ...(input.type === 'web' && this.options.isolatedBrowser?.(windowId)
          ? { partition: 'persist:workspace-' + windowId }
          : {}),
        additionalArguments: profileArgs([
          `${WORKSPACE_ARG}${windowEntry.record.workspaceId}`,
        ]),
        ...(dev ? { webSecurity: false } : {}),
      },
    });
    this.configureZoom(view.webContents, 'view');
    if (input.type === 'web') view.webContents.setUserAgent(chromeUserAgent());
    const record: ViewRecord = {
      id,
      type: input.type,
      title: input.title,
      ...(input.url ? { url: input.url } : {}),
      active: false,
      dirty: false,
      pinned: false,
    };
    const content = input.type === 'page' || input.type === 'web';
    const loading = content && Boolean(input.url);
    if (input.type === 'overlay' || input.type === 'capture') {
      // 对话框 / 捕获层是覆盖在壳层之上的透明层，不能用自己的底色盖住页面。
      view.setBackgroundColor('#00000000');
      view.setVisible(false);
    } else if (input.type === 'web') {
      // 外部站点自己决定页面底色；透明页面露出的是浏览器的白底，不是应用主题色。
      view.setBackgroundColor('#ffffff');
    } else {
      // WebContentsView 默认白底；深色模式下新页面首帧会先露出白色。
      view.setBackgroundColor(this.backgroundColor());
    }
    // 首次装载时放在不透明壳层后面。直接隐藏会让 Chromium 按 0×0 排版，
    // 后台采集无法定位菜单，文档第一次显示时也会重新排版。
    if (loading) windowEntry.content.addChildView(view, 0);
    else windowEntry.content.addChildView(view);
    const senderId = String(view.webContents.id);
    const entry: ViewEntry = {
      record,
      view,
      parent: windowEntry.content,
      windowId,
      senderId,
      ready: !loading,
      load: null,
    };
    this.views.set(ShellHost.viewKey(windowId, id), entry);
    if (content && !windowEntry.window.isDestroyed()) {
      view.setBounds(
        this.boundsOf(entry, this.layouts.get(windowId), windowEntry.window),
      );
    } else this.resizeWindow(windowId);
    // 插件页身份只从 URL 推导；页面自身与页面来源都改不了它。
    const pluginUrl = input.url ? parsePluginUrl(input.url) : null;
    const pluginId = pluginUrl?.id;
    this.options.origins.register(senderId, {
      type: 'view',
      viewId: id,
      viewType: input.type,
      workspaceId: windowEntry.record.workspaceId,
      ...(pluginId ? { pluginId } : {}),
      ...(pluginUrl?.ref ? { ref: pluginUrl.ref } : {}),
    });
    if (input.type === 'web') {
      view.webContents.on('did-stop-loading', () => {
        const load = entry.load;
        // 加载结束不等于页面停下：先记下时间，等过了观望期再算「到了」。
        if (load && load.committed && !load.error) load.settledAt = Date.now();
        for (const listener of this.pageSettledListeners)
          listener(windowId, id);
      });
      // 主文档提交：重定向链只在这里落一次，地址取最终那一个。
      view.webContents.on('did-navigate', (_event: unknown, url: string) =>
        this.markCommitted(entry, url),
      );
      view.webContents.on(
        'did-navigate-in-page',
        (_event: unknown, url: string, isMainFrame: boolean) => {
          if (isMainFrame) this.markCommitted(entry, url);
        },
      );
      // 新一轮主导航：SPA 首屏之后才跳登录页，这一跳属于另一次加载。
      view.webContents.on(
        'did-start-navigation',
        (details: {
          url: string;
          isMainFrame: boolean;
          isSameDocument: boolean;
        }) => {
          if (!details.isMainFrame || details.isSameDocument) return;
          const load = entry.load;
          if (!load || load.requested === stripHash(details.url)) {
            // 自己发起的那一次（loadIn 已经登记过），只重新计时观察期。
            if (load) load.settledAt = null;
            return;
          }
          entry.load = {
            requested: stripHash(details.url),
            url: details.url,
            committed: false,
            settledAt: null,
            error: null,
          };
        },
      );
      view.webContents.on(
        'did-fail-load',
        (
          _event: unknown,
          errorCode: number,
          errorDescription: string,
          validatedURL: string,
          isMainFrame: boolean,
        ) => {
          // -3 = ERR_ABORTED：被新的导航取代（重定向 / 用户点了别的链接），不是失败。
          if (!isMainFrame || errorCode === -3) return;
          const load = entry.load;
          if (!load) return;
          if (validatedURL) load.url = validatedURL;
          else load.url = view.webContents.getURL() || load.url;
          load.error = describeLoadFailure(errorCode, errorDescription);
        },
      );
    }
    recoverFromRendererCrash(view.webContents, `${input.type}:${id}`);
    hardenWebContents(view.webContents, {
      allowNavigation: (url) => {
        if (input.type === 'web') {
          return /^https?:/i.test(url);
        }
        if (pluginId) return parsePluginUrl(url)?.id === pluginId;
        // 系统页：正式包只走 work://；开发模式下页面地址是 dev server。
        return url.startsWith('work://') || (dev && /^https?:/i.test(url));
      },
      // 网页的 target=_blank / window.open 留在应用内，开临时标签。
      ...(input.type === 'web'
        ? {
            onWindowOpen: (url: string): boolean => {
              if (!/^https?:/i.test(url)) return true;
              if (this.viewOf(windowId, id) === entry) {
                this.options.openWebLink?.(windowId, url, !entry.record.active);
              }
              return true;
            },
          }
        : {}),
    });
    view.webContents.on('destroyed', () => {
      this.options.origins.remove(senderId);
      const key = ShellHost.viewKey(windowId, id);
      // 关闭后立刻用同一 id 重开时，新视图已经登记；迟到的 destroyed 不能删掉新条目。
      if (this.views.get(key) !== entry) return;
      this.views.delete(key);
      this.closeHooked.delete(key);
      for (const listener of this.viewClosedListeners) listener(windowId, id);
    });
    if (!entry.ready) {
      // 只为慢页面显示加载提示，快速打开时避免指示器闪烁。
      const timer = setTimeout(() => {
        if (this.viewOf(windowId, id) === entry) input.onLoading?.(true);
      }, LOADING_INDICATOR_MS);
      // 首个文档就绪只解除显示限制，不能把迟到的后台页重新切到前台。
      const ready = (): void => {
        if (entry.ready || this.viewOf(windowId, id) !== entry) return;
        clearTimeout(timer);
        entry.ready = true;
        input.onLoading?.(false);
        if (entry.record.active) {
          entry.parent.addChildView(view);
          this.resizeWindow(windowId);
        } else view.setVisible(false);
      };
      view.webContents.once('dom-ready', ready);
      view.webContents.once('did-stop-loading', ready);
    }
    if (input.url) this.loadIn(entry, input.url);
    return record;
  }

  /**
   * 网页主文档提交：地址以最终文档为准（重定向之后），壳层记录同步跟上。
   * 页内路由（hash / pushState）同样走这里，地址栏不会停在旧地址上。
   */
  private markCommitted(entry: ViewEntry, url: string): void {
    entry.record.url = url;
    const load = entry.load;
    if (load) {
      load.url = url;
      load.committed = true;
      load.error = null;
      // history / hash 切换可能没有后续 did-stop-loading。
      load.settledAt = entry.view.webContents.isLoading() ? null : Date.now();
    }
    for (const listener of this.webNavigatedListeners)
      listener(entry.windowId, entry.record.id, url);
  }

  /** 网页的唯一加载入口：先记下请求地址，重定向后的最终地址由事件补上。 */
  private loadIn(entry: ViewEntry, url: string): void {
    entry.record.url = url;
    entry.load = {
      requested: url,
      url,
      committed: false,
      settledAt: null,
      error: null,
    };
    if (entry.view.webContents.isDestroyed()) return;
    void entry.view.webContents.loadURL(url).catch(() => undefined);
  }

  focusWorkspaceSearch(): void {
    const windowId = this.activeWindow();
    const shell = windowId
      ? this.windows.get(windowId)?.shell.webContents
      : undefined;
    if (!shell || shell.isDestroyed()) return;
    shell.focus();
    shell.send(FOCUS_WORKSPACE_SEARCH);
  }

  /** 点击通知时若主窗口已被销毁，交给宿主按工作区重开。 */
  setRevealHandler(handler: (workspaceId: string) => unknown): void {
    this.revealHandler = handler;
  }

  /** 滚轮 / 菜单缩放请求的接收方：由 shell 域更新外观状态并持久化。 */
  setZoomRequestHandler(handler: ((action: ZoomAction) => void) | null): void {
    this.zoomRequestHandler = handler;
  }

  /** 菜单与快捷键触发的缩放（内容视图生效，壳层保持 1）。 */
  requestZoom(action: ZoomAction): void {
    this.zoomRequestHandler?.(action);
  }

  /** 退出前放行窗口关闭：否则后台驻留的 close 拦截会把退出挡回去。 */
  prepareQuit(): void {
    this.quitting = true;
  }

  /** 任一应用窗口正处于前台：任务提醒据此避免打扰正在看的用户。 */
  hasFocusedWindow(): boolean {
    for (const { window } of this.windows.values()) {
      if (!window.isDestroyed() && window.isFocused()) return true;
    }
    return false;
  }

  /** 任务结果提示音：只发给活动窗口壳层，多工作区窗口不会重复响。 */
  playReminderSound(outcome: TaskReminderSoundDetail['outcome']): boolean {
    const active = this.activeWindowEntry()?.shell.webContents;
    const target =
      active && !active.isDestroyed()
        ? active
        : [...this.windows.values()]
            .map(({ shell }) => shell.webContents)
            .find((contents) => !contents.isDestroyed());
    if (!target) return false;
    target.send(TASK_REMINDER_SOUND, { outcome });
    return true;
  }

  /** 把指定 / 当前工作区窗口抬到前台；窗口已销毁时返回 false，由调用方决定是否重开。 */
  revealActiveWindow(workspaceId?: string): boolean {
    const id =
      (workspaceId && this.windows.has(workspaceId) ? workspaceId : null) ??
      this.activeWindow() ??
      this.windows.keys().next().value ??
      null;
    if (!id) return false;
    const window = this.windows.get(id)?.window;
    if (!window || window.isDestroyed()) return false;
    // macOS 应用被隐藏（Cmd+H）时先让应用重新可见，再展示窗口。
    if (process.platform === 'darwin') app.show();
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    this.focusWindow(id);
    return true;
  }

  /** 点击系统通知：唤起任务所在工作区；窗口已关闭（macOS）时按工作区重开。 */
  revealWorkspace(workspaceId: string): void {
    if (this.revealActiveWindow(workspaceId)) return;
    if (process.platform === 'darwin') app.show();
    const handler = this.revealHandler;
    if (!handler) return;
    void (async () => {
      try {
        await handler(workspaceId);
      } catch (error) {
        console.warn(
          '[shell] reopen workspace from notification failed',
          error,
        );
      }
    })();
  }

  activeContentWebContents(): WebContents | null {
    const id = this.activeWindow();
    if (!id) return null;
    for (const entry of this.views.values()) {
      if (
        entry.windowId === id &&
        (entry.record.type === 'page' || entry.record.type === 'web') &&
        entry.record.active &&
        !entry.view.webContents.isDestroyed()
      ) {
        return entry.view.webContents;
      }
    }
    return this.windows.get(id)?.shell.webContents ?? null;
  }

  showCapture(windowId: string, cursor: string): void {
    const entry = [...this.views.values()].find(
      (item) => item.record.type === 'capture' && item.windowId === windowId,
    );
    if (!entry || entry.view.webContents.isDestroyed()) return;
    entry.view.setVisible(true);
    this.raiseSystemViews(windowId);
    if (this.activeWorkspaceId === windowId) entry.view.webContents.focus();
    entry.view.webContents.send('workstudio:capture', {
      type: 'cursor',
      cursor,
    });
  }

  hideCapture(windowId: string): void {
    for (const entry of this.views.values()) {
      if (entry.record.type === 'capture' && entry.windowId === windowId) {
        entry.view.setVisible(false);
      }
    }
    if (this.activeWorkspaceId === windowId)
      this.windows.get(windowId)?.shell.webContents.focus();
  }

  /** 诊断：窗口原生视图从底到顶的顺序。 */
  viewOrder(windowId: string): Array<{ id: string; type: ViewType }> {
    const window = this.windows.get(windowId);
    if (!window) return [];
    const byView = new Map<unknown, ViewEntry>(
      [...this.views.values()].map((entry) => [entry.view, entry]),
    );
    return window.content.children.flatMap((view) => {
      const entry = byView.get(view);
      return entry ? [{ id: entry.record.id, type: entry.record.type }] : [];
    });
  }

  setSystemViewVisible(type: 'assistant' | 'overlay', visible: boolean): void {
    for (const entry of this.views.values()) {
      if (entry.record.type !== type) continue;
      if (!entry.view.webContents.isDestroyed()) entry.view.setVisible(visible);
      this.raiseSystemViews(entry.windowId);
    }
  }

  /** 单个窗口的系统视图显隐（对话框是窗口模态）。 */
  setWindowSystemViewVisible(
    windowId: string,
    type: 'assistant' | 'overlay',
    visible: boolean,
    focusMenu = false,
  ): void {
    for (const entry of this.views.values()) {
      if (entry.windowId !== windowId || entry.record.type !== type) continue;
      if (entry.view.webContents.isDestroyed()) continue;
      const focused = entry.view.webContents.isFocused();
      entry.view.setVisible(visible);
      this.raiseSystemViews(windowId);
      if (type === 'overlay' && this.activeWorkspaceId === windowId) {
        if (visible && focusMenu) entry.view.webContents.focus();
        else if (!visible && focused)
          this.windows.get(windowId)?.shell.webContents.focus();
      }
    }
  }

  activateView(windowId: string, id: string, refreshLayout?: () => void): void {
    const entry = this.viewOf(windowId, id);
    const window = this.windows.get(windowId);
    if (!entry || !window) return;
    delete window.pendingOpen;
    if (entry.record.active) return;
    for (const other of this.views.values()) {
      if (other.windowId !== windowId) continue;
      if (other.record.type !== 'page' && other.record.type !== 'web') continue;
      other.record.active = other === entry;
    }
    if (entry.ready) entry.parent.addChildView(entry.view);
    // 布局变化时 applyLayout 已执行显隐与定位，避免先按旧布局显示一帧。
    const layout = this.layouts.get(windowId);
    refreshLayout?.();
    if (layout === this.layouts.get(windowId)) this.resizeWindow(windowId);
    if (this.activeWorkspaceId === windowId) entry.view.webContents.focus();
  }

  closeView(windowId: string, id: string, reason: PluginViewCloseReason): void {
    const key = ShellHost.viewKey(windowId, id);
    const entry = this.views.get(key);
    if (!entry) return;
    // 先从映射移除，避免关闭事件异步到达时覆盖紧随其后的同 id 新视图。
    this.views.delete(key);
    entry.parent.removeChildView(entry.view);
    this.cdp.detach(entry.view.webContents);
    // `webContents.close()` 的 destroyed 事件是异步到的，那时条目已被上面摘掉，
    // destroyed 里的「是否被同 id 新视图取代」守卫会认为是被取代而不再通知，
    // 于是订阅方（壳层的标签表）永远收不到关闭事件、标签留在标签栏里点不动。
    // 关闭动作由这里负责通知一次；自发销毁（崩溃 / 页面自己关）仍走 destroyed。
    for (const listener of this.viewClosedListeners) listener(windowId, id);
    if (entry.view.webContents.isDestroyed()) {
      this.options.origins.remove(entry.senderId);
      return;
    }
    // 页面登记了 onClose：先让页面收尾再销毁。裁决权仍在壳层，到时限就放行。
    if (!this.closeHooked.delete(key)) {
      this.options.origins.remove(entry.senderId);
      entry.view.webContents.close();
      return;
    }
    const senderId = entry.view.webContents.id;
    const timer = setTimeout(
      () => this.pendingClose.get(senderId)?.(),
      CLOSE_HOOK_TIMEOUT_MS,
    );
    this.pendingClose.set(senderId, () => {
      clearTimeout(timer);
      this.pendingClose.delete(senderId);
      this.options.origins.remove(entry.senderId);
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
    });
    // 收尾期间来源保留：页面要能用自己的身份把状态写回去。
    entry.view.webContents.send(BRIDGE_CHANNELS.viewHook, {
      type: 'closing',
      reason,
    });
  }

  /** 页面登记了 onClose 钩子：关闭时先让页面收尾，再销毁。 */
  registerViewCloseHook(windowId: string, id: string): void {
    if (this.viewOf(windowId, id)) {
      this.closeHooked.add(ShellHost.viewKey(windowId, id));
    }
  }

  /** 页面收尾完成：放行等待中的关闭。 */
  ackViewClose(webContentsId: number): void {
    this.pendingClose.get(webContentsId)?.();
  }

  /** 页面钩子：标签激活状态翻转时告诉页面自己。 */
  notifyViewVisibility(windowId: string, id: string, visible: boolean): void {
    const entry = this.viewOf(windowId, id);
    if (!entry || entry.view.webContents.isDestroyed()) return;
    entry.view.webContents.send(BRIDGE_CHANNELS.viewHook, {
      type: 'visibility',
      visible,
    });
  }

  /** 平台当前生效的亮 / 暗：跟随系统时由系统决定，否则等于 themeSource。 */
  effectiveTheme(): 'light' | 'dark' {
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  }

  /** 系统主题变化：订阅方自行判断是否处于跟随系统。 */
  onSystemThemeChanged(
    listener: (theme: 'light' | 'dark') => void,
  ): () => void {
    const handler = (): void => listener(this.effectiveTheme());
    nativeTheme.on('updated', handler);
    return () => {
      nativeTheme.removeListener('updated', handler);
    };
  }

  /** 主题与内容缩放应用到所有窗口/视图。 */
  applyAppearance(
    theme: 'light' | 'dark',
    zoom: number,
    source?: 'light' | 'dark' | 'system',
  ): void {
    this.appearanceZoom = zoom;
    nativeTheme.themeSource = source ?? theme;
    const effective = this.effectiveTheme();
    const background = effective === 'dark' ? '#1a1c1d' : '#f4f4f5';
    for (const window of this.displayed.keys()) {
      if (window.isDestroyed()) continue;
      window.setBackgroundColor(background);
      if (process.platform !== 'darwin') {
        try {
          window.setTitleBarOverlay({
            ...(effective === 'light'
              ? TITLEBAR_OVERLAY_COLORS.light
              : TITLEBAR_OVERLAY_COLORS.dark),
            height: TITLEBAR_HEIGHT,
          });
        } catch {
          /* 平台不支持 */
        }
      }
    }
    for (const entry of this.windows.values()) {
      entry.shell.setBackgroundColor(background);
      if (!entry.shell.webContents.isDestroyed())
        entry.shell.webContents.setZoomFactor(1);
    }
    if (this.logWindow && !this.logWindow.isDestroyed()) {
      this.logWindow.webContents.setZoomFactor(zoom);
    }
    for (const entry of this.views.values()) {
      if (entry.view.webContents.isDestroyed()) continue;
      entry.view.webContents.setZoomFactor(zoom);
      if (entry.record.type !== 'overlay' && entry.record.type !== 'capture') {
        entry.view.setBackgroundColor(background);
      }
    }
  }

  private backgroundColor(): string {
    return this.effectiveTheme() === 'dark' ? '#1a1c1d' : '#f4f4f5';
  }

  pendingNavigation(windowId: string, id: string): boolean {
    const load = this.viewOf(windowId, id)?.load;
    return !!load && !load.committed && !load.error;
  }

  /** 普通标签等主文档提交即可。慢页返回后仍处于导航中，不能拿来打开别的单据。 */
  async waitForNavigation(windowId: string, id: string): Promise<void> {
    if (!this.pendingNavigation(windowId, id)) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        off();
        resolve();
      };
      const timer = setTimeout(finish, LOADING_INDICATOR_MS);
      const off = this.onWebNavigated((window, view) => {
        if (window === windowId && view === id) finish();
      });
    });
  }

  /** 应用布局快照到当前窗口的原生视图。 */
  applyLayout(windowId: string, layout: LayoutSnapshot): void {
    this.layouts.set(windowId, layout);
    this.resizeWindow(windowId);
  }

  /**
   * 等一次主文档加载结束（不发起导航）：采集在打开之后用它等页面。
   *
   * 判据是「这次加载」而不是「地址相等」：301/302/307 与 SSO 跳转之后浏览器
   * 停在另一个地址，那仍然是打开成功，最终地址由 `LoadOutcome.url` 带回去。
   */
  async waitForLoad(
    windowId: string,
    id: string,
    url: string,
    timeoutMs = 20_000,
    signal?: AbortSignal,
  ): Promise<LoadOutcome> {
    const entry = this.viewOf(windowId, id);
    if (!entry) return { ok: false, url, error: '视图不存在' };
    const contents = entry.view.webContents;
    const target = stripHash(url);
    const started = Date.now();
    for (;;) {
      signal?.throwIfAborted();
      if (contents.isDestroyed()) {
        return { ok: false, url: target, error: '页面已关闭' };
      }
      const load = entry.load;
      if (load?.error) return { ok: false, url: load.url, error: load.error };
      if (
        load?.committed &&
        load.settledAt !== null &&
        Date.now() - load.settledAt >= REDIRECT_GRACE_MS
      ) {
        // 页面自己的跳转（SPA 登录）也算结果：这里的 url 已经是最终文档。
        return { ok: true, url: load.url };
      }
      if (!load && contents.getURL() === url && !contents.isLoading()) {
        // 已经在这一页上了（例如重复采集同一地址）：不用另开一次加载。
        return { ok: true, url: contents.getURL() };
      }
      if (Date.now() - started >= timeoutMs) {
        // 文档已经提交就不算失败：长轮询 / SSE 的页面永远等不到「加载结束」。
        if (load?.committed) return { ok: true, url: load.url };
        return {
          ok: false,
          url: stripHash(contents.getURL()) || target,
          error: `加载超时（${Math.round(timeoutMs / 1000)}s）`,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }

  /** 等页面稳定（首屏完成 + 有标题或正文）：采集逐页走这里。 */
  async waitForSettle(windowId: string, id: string): Promise<void> {
    const settle = this.evaluateView(
      windowId,
      id,
      `(${waitForPageReady.toString()})()`,
    ).catch(() => undefined);
    // 页面中途被销毁时 executeJavaScript 的 Promise 可能永远不结算。
    await Promise.race([
      settle,
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }

  /**
   * 等页面内容落定（首屏之后才渲染的表单也在内）：采集逐页走这里，不怕慢一点。
   * 页面中途被销毁时 executeJavaScript 的 Promise 可能永远不结算，所以封顶。
   */
  async waitForRender(windowId: string, id: string): Promise<void> {
    const settled = this.evaluateView(
      windowId,
      id,
      `(${waitForContentSettled.toString()})()`,
    ).catch(() => undefined);
    await Promise.race([
      settled,
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
  }

  navigateView(windowId: string, id: string, url: string): void {
    const entry = this.viewOf(windowId, id);
    if (!entry) return;
    this.assertPluginPageAvailable(url);
    this.loadIn(entry, url);
  }

  /**
   * 真实鼠标 hover：hover 展开类菜单（Ant Design 等）必须走输入管线，
   * 合成事件没有 `:hover`，也不会触发悬停弹层。
   */
  async hoverView(
    windowId: string,
    id: string,
    x: number,
    y: number,
  ): Promise<void> {
    const contents = this.viewOf(windowId, id)?.view.webContents;
    if (!contents || contents.isDestroyed()) return;
    await this.pointerInput(contents, 'mouseMoved', x, y).catch(
      () => undefined,
    );
  }

  /** 真实鼠标点击：移动 → 按下 → 抬起。命中测试、焦点与默认行为都交给浏览器。 */
  async clickViewAt(
    windowId: string,
    id: string,
    x: number,
    y: number,
  ): Promise<void> {
    const contents = this.viewOf(windowId, id)?.view.webContents;
    if (!contents || contents.isDestroyed()) return;
    await this.pointerInput(contents, 'mouseMoved', x, y).catch(
      () => undefined,
    );
    await this.pointerInput(contents, 'mousePressed', x, y).catch(
      () => undefined,
    );
    await this.pointerInput(contents, 'mouseReleased', x, y).catch(
      () => undefined,
    );
  }

  async highlightView(
    windowId: string,
    id: string,
    selector: string,
    review: WebActionReview,
  ): Promise<void> {
    const wc = this.webViewOf(windowId, id);
    verifyWebTarget(wc, review);
    await this.ensureTargetReachable(wc, selector);
    await previewAction(wc, selector, 'highlight', review);
  }

  clearViewHighlight(windowId: string, id: string): Promise<void> {
    return clearWebMarker(this.webViewOf(windowId, id));
  }

  /**
   * 真实鼠标点击选择器命中的元素（CDP）：
   * 滚进视口 → 取元素中心 → `Input.dispatchMouseEvent` 移动 / 按下 / 抬起。
   * mousedown、pointerdown、焦点与 `:hover` 都由浏览器自己产生。
   */
  async clickViewSelector(
    windowId: string,
    id: string,
    selector: string,
    review?: WebActionReview,
  ): Promise<ClickOutcome> {
    const wc = this.webViewOf(windowId, id);
    verifyWebTarget(wc, review);
    await this.ensureTargetReachable(wc, selector);
    const validate = review
      ? await previewAction(wc, selector, 'click', review)
      : undefined;
    const point = await this.actionPoint(wc, selector);
    if (review && point.occluded) throw new Error('点击目标被遮挡，已取消点击');
    await this.pointerInput(wc, 'mouseMoved', point.x, point.y);
    if (validate) {
      await validate();
      const hit = await this.actionPoint(wc, selector);
      if (hit.occluded || hit.x !== point.x || hit.y !== point.y)
        throw new Error('点击目标已改变，已取消点击');
      verifyWebTarget(wc, review);
    }
    await this.pointerInput(wc, 'mousePressed', point.x, point.y);
    await this.pointerInput(wc, 'mouseReleased', point.x, point.y);
    return point;
  }

  /**
   * 真实键盘输入（CDP）：聚焦后先全选再 `Input.insertText`。
   * 纯输入管线路径，React 受控输入、masked input 与组合输入都能收到事件。
   */
  async typeViewSelector(
    windowId: string,
    id: string,
    selector: string,
    text: string,
    review?: WebActionReview,
  ): Promise<void> {
    const wc = this.webViewOf(windowId, id);
    const validate = review
      ? await previewAction(wc, selector, 'type', review)
      : undefined;
    if (!(await this.actionFocus(wc, selector))) {
      if (review) throw new Error('输入框未获得焦点，已取消输入');
      await this.clickViewSelector(windowId, id, selector);
      if (!(await this.actionFocus(wc, selector))) {
        throw new Error('输入框未获得焦点，已取消输入');
      }
    } else await validate?.();
    // 全选后覆盖输入；修饰键跟平台走（macOS 是 Command，其它是 Ctrl）。
    const meta = process.platform === 'darwin' ? 4 : 2;
    // macOS 的 A 虚拟键码是 0（kVK_ANSI_A）；传 Windows 的 65 会被系统当成
    // 菜单键等价匹配，Command+65 会意外弹出原生「关于」面板。
    const nativeA = process.platform === 'darwin' ? 0 : 65;
    await this.cdp.send(wc, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      modifiers: meta,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: nativeA,
      commands: ['selectAll'],
    });
    await this.cdp.send(wc, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: meta,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: nativeA,
    });
    if (validate) {
      await validate();
      if (!(await this.actionFocused(wc, selector))) {
        throw new Error('输入焦点已变化，已取消输入');
      }
    }
    verifyWebTarget(wc, review);
    await this.cdp.send(wc, 'Input.insertText', { text });
  }

  /**
   * 文件上传：给 `<input type="file">` 设置本地文件（CDP `DOM.setFileInputFiles`）。
   *
   * 页面脚本不能修改 file input 的 files，也不能填本地路径——只有宿主侧的
   * 调试协议能把真实文件像用户选择一样交给页面；页面会收到原生 change 事件。
   */
  async uploadViewFiles(
    windowId: string,
    id: string,
    selector: string,
    files: string[],
    review?: WebActionReview,
  ): Promise<void> {
    const wc = this.webViewOf(windowId, id);
    const validate = review
      ? await previewAction(wc, selector, 'upload', review)
      : undefined;
    const nodeId = await this.nodeIdOf(wc, selector);
    await validate?.();
    verifyWebTarget(wc, review);
    await this.cdp.send(wc, 'DOM.setFileInputFiles', { nodeId, files });
  }

  /** 显式附加 / 断开页面调试器：自动化资源的状态投影用。 */
  attachViewDebugger(windowId: string, id: string): void {
    this.cdp.attach(this.webViewOf(windowId, id));
  }

  detachViewDebugger(windowId: string, id: string): void {
    const entry = this.viewOf(windowId, id);
    if (!entry || entry.view.webContents.isDestroyed()) return;
    this.cdp.detach(entry.view.webContents);
  }

  /** 当前确实挂着调试器的网页视图 id：不是记账，是真状态。 */
  attachedDebuggerViewIds(windowId: string): string[] {
    const out: string[] = [];
    for (const entry of this.views.values()) {
      if (entry.windowId !== windowId) continue;
      if (entry.record.type !== 'web') continue;
      if (this.cdp.isAttached(entry.view.webContents))
        out.push(entry.record.id);
    }
    return out;
  }

  /** 后退 / 前进：走浏览器自己的历史，不重新 load（保留表单与滚动位置）。 */
  goBack(windowId: string, id: string): void {
    const contents = this.viewOf(windowId, id)?.view.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (!contents.navigationHistory.canGoBack()) return;
    contents.navigationHistory.goBack();
  }

  goForward(windowId: string, id: string): void {
    const contents = this.viewOf(windowId, id)?.view.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (!contents.navigationHistory.canGoForward()) return;
    contents.navigationHistory.goForward();
  }

  reloadView(windowId: string, id: string): void {
    this.viewOf(windowId, id)?.view.webContents.reload();
  }

  /** 页面求值：走 CDP `Runtime.evaluate`，带超时与异常栈，页面销毁不会挂死。 */
  async evaluateView<T>(
    windowId: string,
    id: string,
    script: string,
  ): Promise<T> {
    return this.cdp.evaluate<T>(this.webViewOf(windowId, id), script);
  }

  async captureView(
    windowId: string,
    id: string,
  ): Promise<{
    url: string;
    title: string;
    excerpt: string;
    html: string;
    text: string;
    markdown: string;
    icon: string;
    login: boolean;
    frames: Array<{ url: string; html: string }>;
  }> {
    // 提取脚本跑在页面里：DOM、可见文本与 Markdown 一次取回。
    return this.evaluateView(windowId, id, `(${capturePage.toString()})()`);
  }

  async screenshotView(windowId: string, id: string): Promise<Uint8Array> {
    const wc = this.webViewOf(windowId, id);
    const shot = await this.cdp.send<{ data: string }>(
      wc,
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: false },
    );
    return new Uint8Array(Buffer.from(shot.data, 'base64'));
  }

  setViewDirty(_windowId: string, _id: string, _dirty: boolean): void {}

  dispose(): void {
    this.quitting = true;
    for (const window of this.displayed.keys()) window.close();
  }

  webSession(windowId: string, id: string) {
    return this.webViewOf(windowId, id).session;
  }

  /** 网页视图的 WebContents；缺视图 / 已关闭都给出能看懂的错。 */
  private webViewOf(windowId: string, id: string): WebContents {
    const entry = this.viewOf(windowId, id);
    if (!entry) throw new Error(`视图不存在：${id}`);
    if (entry.view.webContents.isDestroyed())
      throw new Error(`网页已关闭：${id}`);
    return entry.view.webContents;
  }

  /** CDP 节点查找：DOM.getDocument → DOM.querySelector。 */
  private async nodeIdOf(wc: WebContents, selector: string): Promise<number> {
    const { root } = await this.cdp.send<{ root: { nodeId: number } }>(
      wc,
      'DOM.getDocument',
      { depth: 1 },
    );
    const { nodeId } = await this.cdp.send<{ nodeId: number }>(
      wc,
      'DOM.querySelector',
      { nodeId: root.nodeId, selector },
    );
    if (!nodeId) throw new Error(`找不到元素：${selector}`);
    return nodeId;
  }

  /** 解析目标坐标；找不到/不可交互时返回 null，不抛错（滚动查找用）。 */
  private async tryActionPoint(
    wc: WebContents,
    selector: string,
  ): Promise<ClickOutcome | null> {
    const result = await this.cdp
      .evaluate<(ClickOutcome & { error?: string }) | null>(
        wc,
        `(${interactTarget.toString()})(${JSON.stringify(selector)}, "point")`,
      )
      .catch(() => null);
    if (
      !result ||
      result.error ||
      typeof result.x !== 'number' ||
      typeof result.y !== 'number'
    ) {
      return null;
    }
    return result.occluded
      ? { x: result.x, y: result.y, occluded: result.occluded }
      : { x: result.x, y: result.y };
  }

  /**
   * 长下拉/虚拟列表的选项当前还没渲染时，先逐步滚动最上层可滚动弹层，
   * 直到目标出现且真实可命中；没有可滚动弹层时立即返回，交给原流程报错。
   */
  private async ensureTargetReachable(
    wc: WebContents,
    selector: string,
  ): Promise<void> {
    const current = await this.tryActionPoint(wc, selector);
    if (current && !current.occluded) return;
    for (let step = 0; step < 16; step += 1) {
      const result = await this.cdp
        .evaluate<{ moved?: boolean }>(
          wc,
          `(${scrollControl.toString()})("overlay-step")`,
        )
        .catch(() => null);
      if (!result?.moved) return;
      await new Promise((resolve) => setTimeout(resolve, 160));
      const point = await this.tryActionPoint(wc, selector);
      if (point && !point.occluded) return;
    }
  }

  /** 显式滚动：把真实滚轮事件发到目标容器/弹层或页面中心。 */
  async scrollView(
    windowId: string,
    id: string,
    options: {
      selector?: string;
      direction?: 'up' | 'down' | 'left' | 'right';
      amount?: number;
      steps?: number;
    },
  ): Promise<{
    x: number;
    y: number;
    label: string;
    direction: string;
    amount: number;
    steps: number;
  }> {
    const wc = this.webViewOf(windowId, id);
    let point: { x: number; y: number; label: string };
    if (options.selector) {
      const result = await this.cdp.evaluate<
        (ClickOutcome & { error?: string }) | null
      >(
        wc,
        `(${interactTarget.toString()})(${JSON.stringify(options.selector)}, "point")`,
      );
      if (!result || result.error) {
        throw new Error(result?.error || `找不到元素：${options.selector}`);
      }
      if (typeof result.x !== 'number' || typeof result.y !== 'number') {
        throw new Error(`找不到元素：${options.selector}`);
      }
      point = {
        x: result.x,
        y: result.y,
        label: options.selector,
      };
    } else {
      point = await this.cdp.evaluate<{
        x: number;
        y: number;
        label: string;
      }>(wc, `(${scrollControl.toString()})("overlay-point")`);
    }
    const direction = options.direction ?? 'down';
    const amount = Math.max(
      10,
      Math.min(Math.round(options.amount ?? 600), 5000),
    );
    const steps = Math.max(1, Math.min(Math.round(options.steps ?? 1), 12));
    const deltaX =
      direction === 'left' ? -amount : direction === 'right' ? amount : 0;
    const deltaY =
      direction === 'up' ? -amount : direction === 'down' ? amount : 0;
    await this.pointerInput(wc, 'mouseMoved', point.x, point.y).catch(
      () => undefined,
    );
    for (let i = 0; i < steps; i += 1) {
      await this.cdp.send(wc, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: Math.round(point.x),
        y: Math.round(point.y),
        deltaX,
        deltaY,
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return { ...point, direction, amount, steps };
  }

  /** 解析交互目标（含同源子帧与 text= / xpath=）并返回顶层坐标与遮挡情况。 */
  private async actionPoint(
    wc: WebContents,
    selector: string,
  ): Promise<ClickOutcome> {
    const result = await this.cdp.evaluate<
      (ClickOutcome & { error?: string }) | null
    >(
      wc,
      `(${interactTarget.toString()})(${JSON.stringify(selector)}, "point")`,
    );
    if (!result) throw new Error(`找不到元素：${selector}`);
    if (result.error) throw new Error(result.error);
    if (typeof result.x !== 'number' || typeof result.y !== 'number') {
      throw new Error(`找不到元素：${selector}`);
    }
    return result.occluded
      ? { x: result.x, y: result.y, occluded: result.occluded }
      : { x: result.x, y: result.y };
  }

  /** 让目标输入框获得焦点（跨同源子帧）。 */
  private async actionFocus(
    wc: WebContents,
    selector: string,
  ): Promise<boolean> {
    const result = await this.cdp
      .evaluate<{ ok?: boolean; error?: string }>(
        wc,
        `(${interactTarget.toString()})(${JSON.stringify(selector)}, "focus")`,
      )
      .catch(() => null);
    return result?.ok === true;
  }

  private async actionFocused(
    wc: WebContents,
    selector: string,
  ): Promise<boolean> {
    const result = await this.cdp
      .evaluate<{ focused?: boolean }>(
        wc,
        `(${interactTarget.toString()})(${JSON.stringify(selector)}, "focused")`,
      )
      .catch(() => null);
    return result?.focused === true;
  }

  /** CDP 鼠标事件：视口坐标，按下 / 抬起带左键与点击次数。 */
  private async pointerInput(
    wc: WebContents,
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
    x: number,
    y: number,
  ): Promise<void> {
    await this.cdp.send(wc, 'Input.dispatchMouseEvent', {
      type,
      x: Math.round(x),
      y: Math.round(y),
      ...(type === 'mouseMoved'
        ? {}
        : {
            button: 'left',
            buttons: type === 'mousePressed' ? 1 : 0,
            clickCount: 1,
          }),
    });
  }

  private activeWindowEntry(): WindowEntry | null {
    const id = this.activeWindow();
    return id ? (this.windows.get(id) ?? null) : null;
  }

  private activateWindow(id: string): void {
    // 已销毁窗口的迟到 focus / 打开事件不能把活着的窗口全清成 inactive。
    if (!this.windows.has(id)) return;
    this.activeWorkspaceId = id;
    for (const [key, entry] of this.windows) {
      entry.record.active = key === id;
    }
    for (const listener of this.windowActivatedListeners) listener(id);
  }

  private forgetWindow(id: string): void {
    const entry = this.windows.get(id);
    if (!entry) return;
    if (this.displayed.get(entry.window) === id) {
      this.displayed.delete(entry.window);
      if (!entry.window.isDestroyed())
        entry.window.contentView.removeChildView(entry.content);
    }
    if (this.activeWorkspaceId === id) this.activeWorkspaceId = null;
    this.options.origins.remove(entry.senderId);
    this.windows.delete(id);
    this.layouts.delete(id);
    if (!entry.shell.webContents.isDestroyed()) entry.shell.webContents.close();
    for (const [key, view] of this.views) {
      if (view.windowId !== id) continue;
      this.views.delete(key);
      // 整窗关闭不走页面收尾：钩子登记要跟着视图一起清掉。
      this.closeHooked.delete(key);
      // 窗口没了，WebContentsView 的 webContents 不会自己结束：不显式关掉就留下
      // 还在跑、还在订阅资源的僵尸渲染进程。
      this.options.origins.remove(view.senderId);
      if (!view.view.webContents.isDestroyed()) {
        this.cdp.detach(view.view.webContents);
        view.view.webContents.close();
      }
    }
    for (const listener of this.windowClosedListeners) listener(id);
    const next = this.displayed.values().next().value;
    if (!this.activeWorkspaceId && next) this.activateWindow(next);
  }

  private registerShellOrigin(senderId: string, workspaceId: string): void {
    this.options.origins.register(senderId, {
      type: 'view',
      viewId: `shell:${workspaceId}`,
      viewType: 'shell',
      workspaceId,
    });
  }

  /**
   * 缩放由应用统一管理：禁止 Chromium 按同源自动缩放（否则 work:// 页面会把壳层
   * 一起缩放并持久化到 profile），内容视图跟随外观缩放，壳层固定 1。
   */
  private configureZoom(wc: WebContents, kind: ZoomTarget): void {
    if (wc.isDestroyed()) return;
    wc.setZoomMode('manual');
    wc.setZoomFactor(kind === 'shell' ? 1 : this.appearanceZoom);
    if (kind === 'shell' || kind === 'logs') return;
    let lastAt = 0;
    wc.on('zoom-changed', (_event, direction) => {
      const now = Date.now();
      if (now - lastAt < 80) return;
      lastAt = now;
      this.zoomRequestHandler?.(direction === 'in' ? 'in' : 'out');
    });
  }

  private resizeWindow(windowId: string): void {
    const windowEntry = this.windows.get(windowId);
    const window = windowEntry?.window;
    if (!windowEntry || !window || window.isDestroyed()) return;
    const [width = 0, height = 0] = window.getContentSize();
    const bounds = { x: 0, y: 0, width, height };
    windowEntry.content.setBounds(bounds);
    windowEntry.shell.setBounds(bounds);
    const layout = this.layouts.get(windowId) ?? defaultLayout(width, height);
    const fullWidthResource = layout.sidebar.width === 0;
    for (const entry of this.views.values()) {
      if (entry.windowId !== windowId) continue;
      const { type, url } = entry.record;
      const content = type === 'page' || type === 'web';
      if (
        fullWidthResource &&
        (type === 'assistant' ||
          (content && !isPluginManagementPage(url ?? '')))
      ) {
        // 保留工作台视图的尺寸，避免后台 PDF 因适宽重排而改变阅读位置。
        if (entry.ready) entry.view.setVisible(false);
        continue;
      }
      entry.view.setBounds(this.boundsOf(entry, layout, window));
      if (content) {
        if (entry.ready) entry.view.setVisible(entry.record.active);
      } else if (type === 'assistant') {
        entry.view.setVisible(layout.assistantVisible);
      }
    }
    // 新页面追加在容器末尾，浮动助手、对话框与捕获层应始终在内容之上。
    this.raiseSystemViews(windowId);
  }

  /** 系统视图固定压在页面视图之上，顺序：assistant → overlay → capture。 */
  private raiseSystemViews(windowId: string): void {
    for (const entry of this.views.values()) {
      if (entry.windowId !== windowId) continue;
      if (
        entry.record.type === 'assistant' ||
        entry.record.type === 'overlay' ||
        entry.record.type === 'capture'
      ) {
        entry.parent.addChildView(entry.view);
      }
    }
  }

  private boundsOf(
    entry: ViewEntry,
    layout: LayoutSnapshot | undefined,
    window: BrowserWindow,
  ): Rect {
    if (layout) {
      switch (entry.record.type) {
        case 'assistant':
          return layout.assistantMode === 'floating'
            ? layout.assistantFloating
            : layout.assistantDock;
        case 'overlay':
          return layout.overlay;
        case 'capture':
          return layout.overlay;
        default:
          return layout.resourceContent;
      }
    }
    const [width = 0, height = 0] = window.getContentSize();
    const fallback = defaultLayout(width, height);
    switch (entry.record.type) {
      case 'assistant':
        return fallback.assistantMode === 'floating'
          ? fallback.assistantFloating
          : fallback.assistantDock;
      case 'overlay':
        return fallback.overlay;
      case 'capture':
        return fallback.overlay;
      default:
        return fallback.resourceContent;
    }
  }
}
