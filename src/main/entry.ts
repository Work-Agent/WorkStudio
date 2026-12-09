/**
 * 目标架构主进程入口。
 *
 * 这里只负责 Electron 进程参数；业务由 bootstrapNext / NextApp 装配。
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNext } from './index.ts';

/**
 * 安装版被更新器 / 安装器 / 启动器拉起时，stdout 与 stderr 可能是读端已退出的
 * 管道：console 写入抛 EPIPE，没有监听者就升级为未捕获异常，Electron 随即弹出
 * 主进程错误框把启动卡死（表现为「点图标没反应」）。写入失败没有恢复价值，吞掉。
 */
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => {});
}

/** 未捕获异常只记日志：默认的模态错误框会挡住启动，窗口永远等不到显示。 */
process.on('uncaughtException', (error: unknown) => {
  console.error('[main] uncaught exception', error);
});

const here = dirname(fileURLToPath(import.meta.url));
const devBase = process.env['ELECTRON_RENDERER_URL']?.replace(/\/+$/, '');

runNext({
  rendererRoot: join(here, '../renderer'),
  ...(devBase ? { devBase } : {}),
  builtinPluginsRoot: join(here, '../plugins'),
  shell: {
    preload: join(here, '../preload/work-studio.cjs'),
    capturePreload: join(here, '../preload/capture.cjs'),
    shellUrl: 'work://studio/shell',
    assistantUrl: 'work://studio/assistant',
    overlayUrl: 'work://studio/overlay',
    welcomeUrl: 'work://studio/welcome',
    captureUrl: 'work://studio/capture',
  },
});
