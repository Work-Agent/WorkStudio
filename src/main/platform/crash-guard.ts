/**
 * 渲染进程崩溃恢复。
 *
 * 渲染进程因内存不足或原生崩溃退出后，webContents 还活着，画面却永远停在白色：
 * 宿主不主动重载，用户只能重启应用（对话面板尤其明显——崩溃时助手还在流式输出）。
 * 这里按时间窗限次重载，连续崩溃时停手，把日志留给排查。
 */
import type { RenderProcessGoneDetails, WebContents } from 'electron';

/** 抖动窗口：窗口期内崩溃次数超过上限就不再重载。 */
const WINDOW_MS = 60_000;
const MAX_RELOADS = 2;
/** 退出那一刻进程刚被回收，稍等一下再拉起新的。 */
const RELOAD_DELAY_MS = 400;

const crashes = new WeakMap<WebContents, number[]>();

export function recoverFromRendererCrash(wc: WebContents, label: string): void {
  wc.on('render-process-gone', (_event, details: RenderProcessGoneDetails) => {
    if (details.reason === 'clean-exit') return;
    const now = Date.now();
    const recent = (crashes.get(wc) ?? []).filter((at) => now - at < WINDOW_MS);
    recent.push(now);
    crashes.set(wc, recent);
    console.error(
      `[crash] ${label} 渲染进程退出：${details.reason}（exitCode ${details.exitCode}）`,
    );
    if (recent.length > MAX_RELOADS) {
      console.error(`[crash] ${label} 一分钟内连续退出，停止自动重载`);
      return;
    }
    setTimeout(() => {
      if (!wc.isDestroyed()) wc.reload();
    }, RELOAD_DELAY_MS);
  });
}
