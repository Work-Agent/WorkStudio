/** Electron 内容策略：所有窗口 / 视图共用的导航与权限基线。 */
import { shell } from 'electron';
import type { WebContents } from 'electron';

export interface HardenOptions {
  /** 允许的页面内导航；缺省放行 http(s) / work / plugin。 */
  allowNavigation?: (url: string) => boolean;
  /** 拦截 window.open / target=_blank；返回 true 表示宿主已处理。 */
  onWindowOpen?: (url: string) => boolean;
}

function defaultNavigation(url: string): boolean {
  return /^https?:/i.test(url) || /^work:/i.test(url) || /^plugin:/i.test(url);
}

/** 剪贴板属于本地桌面语义：宿主自己的页面放行，外部网页照旧拒绝。 */
const CLIPBOARD_PERMISSIONS = new Set<string>([
  'clipboard-read',
  'clipboard-sanitized-write',
]);

function isHostOrigin(url: string): boolean {
  return /^(work|plugin):/i.test(url);
}

/**
 * 权限按来源分级，不做一刀切拒绝。
 *
 * 不装 handler 时 Electron 默认放行；这里收敛为「宿主自己的页面只多给剪贴板」，
 * 其余权限（media / display-capture / serial / notifications …）与外部网页维持拒绝。
 * 剪贴板必须放行：Univer 这类编辑器用 navigator.clipboard.* 读写，被拒会直接弹
 * 「无法访问剪贴板」；而 DOM copy / paste 事件路径不看这份权限，同样是复制粘贴，
 * 有的编辑器好、有的报错，问题极难定位。
 */
function decides(permission: string, url: string): boolean {
  return CLIPBOARD_PERMISSIONS.has(permission) && isHostOrigin(url);
}

export function hardenWebContents(
  wc: WebContents,
  options: HardenOptions = {},
): void {
  const allow = options.allowNavigation ?? defaultNavigation;
  // 导航策略只管主文档：子框架（如编辑器预览的 loopback 页面）的导航与重定向
  // 不该被这层拦掉——拦了会在 302 处中止请求，页面永远停在「加载中」。
  const guard = (
    event: { preventDefault(): void },
    url: string,
    _isInPlace?: boolean,
    isMainFrame?: boolean,
  ): void => {
    if (isMainFrame === false) return;
    if (!allow(url)) event.preventDefault();
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    if (options.onWindowOpen?.(url)) return { action: 'deny' };
    // 只把真正的网页交给系统浏览器；file/work/plugin 等协议一律拒绝。
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.session.setPermissionRequestHandler(
    (view, permission, callback, details) => {
      // requestingUrl 可能为空（合成请求）：回落到该 webContents 自身的地址。
      callback(decides(permission, details.requestingUrl || view.getURL()));
    },
  );
  // 检查层与请求层保持一致：否则 navigator.permissions.query 报 granted、实际写入
  // 又被拒，页面失去「发现不可用 → 走降级路径」的机会。未列出的权限仍按默认放行。
  wc.session.setPermissionCheckHandler((view, permission, requestingOrigin) => {
    if (!CLIPBOARD_PERMISSIONS.has(permission)) return true;
    return decides(permission, requestingOrigin || view?.getURL() || '');
  });
}
