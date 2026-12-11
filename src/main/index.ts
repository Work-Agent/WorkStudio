/**
 * 目标架构入口。
 *
 * 当前不接入 package.json；等 next 实现完整后一次性切换 out/main。
 */

import { app as electronApp, dialog } from 'electron';
import { PRODUCT_NAME } from '../shared/product.ts';
import { bootstrapNext, type BootstrapOptions } from './bootstrap.ts';

export { NextApp, type NextAppOptions } from './app.ts';
export { bootstrapNext, type BootstrapOptions };

/** 直接启动；失败时给出可见错误后退出进程，避免 Electron 悬挂。 */
export function runNext(options: BootstrapOptions = {}): void {
  void bootstrapNext(options)
    .then((result) => {
      if (!result) electronApp.quit();
    })
    .catch((error: unknown) => {
      console.error('[next] failed to start', error);
      // 打包版在 Windows 上没有控制台，静默退出只会表现为「点图标没反应」。
      const detail =
        error instanceof Error ? (error.stack ?? error.message) : String(error);
      dialog.showErrorBox(
        `${PRODUCT_NAME} 启动失败`,
        `启动过程中出现错误，应用无法继续。\n\n${detail}\n\n` +
          '若与数据目录有关，可删除或修改用户目录下的 data-root.json 后重试。',
      );
      electronApp.quit();
    });
}
