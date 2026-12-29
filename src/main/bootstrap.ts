/**
 * Electron 进程入口（目标架构）。
 *
 * 只负责进程边界：单实例、scheme、数据根、session、remote debugging。
 * 业务模块由 NextApp / composition 装配；App 不直接认识具体模块。
 */

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app as electronApp, dialog, nativeImage, session } from 'electron';
import { PRODUCT_NAME } from '../shared/product.ts';
import { NextApp } from './app.ts';
import {
  dataRootPointerFile,
  resolveDataRoot,
  setDataRoot,
  type DataRootInfo,
} from './platform/data-root.ts';
import { createStorageLayout } from './platform/paths.ts';
import { readAppFlavor, resolveProfile } from './platform/profile.ts';
import { registerSchemes, serveProtocols } from './protocols.ts';
import { installApplicationMenu } from './platform/menu.ts';
import { installBackgroundTray } from './platform/tray.ts';
import {
  markStartupEvent,
  measureStartup,
  startStartupProfile,
} from './diagnostics/startup-profile.ts';
import type { ShellHostOptions } from './domains/shell/native.ts';

export interface BootstrapOptions {
  /** 默认工作区路径；缺省用当前进程目录。 */
  workspaceRoot?: string;
  /** 系统页产物目录；缺省 out/renderer。 */
  rendererRoot?: string;
  devBase?: string;
  debugPort?: string;
  ipcLog?: boolean;
  shell?: Omit<ShellHostOptions, 'origins'>;
  builtinPluginsRoot?: string;
}

export interface BootstrapResult {
  app: NextApp;
  dataRoot: DataRootInfo;
}

/** 首次启动选择工作区：原生面板就是 macOS 的目录授权入口。 */
async function pickWorkspace(): Promise<string | null> {
  const picked = await dialog.showOpenDialog({
    title: '选择工作区目录',
    buttonLabel: '打开',
    properties: ['openDirectory', 'createDirectory'],
  });
  return picked.canceled ? null : (picked.filePaths[0] ?? null);
}

export async function bootstrapNext(
  options: BootstrapOptions = {},
): Promise<BootstrapResult | null> {
  registerSchemes();
  applyRemoteDebugging(options.debugPort);

  // 开发档与安装包必须是两个 profile：否则开发会话的插件、设置与工作区
  // 会落进正式数据根，单实例锁也会互相挡。userData 必须在抢锁前定下来，
  // 锁是按 userData 划分的。
  const profile = resolveProfile({
    appData: electronApp.getPath('appData'),
    isPackaged: electronApp.isPackaged,
    flavor: readAppFlavor(electronApp.getAppPath()),
    // 显式 `--user-data-dir`（Playwright、隔离调试）优先：那是调用方自己的
    // profile，测试进程之间不能互相抢锁。
    explicitDir: electronApp.commandLine.hasSwitch('user-data-dir')
      ? electronApp.getPath('userData')
      : null,
  });
  // 在 Electron 初始化 Safe Storage 前指定运行档名称。
  electronApp.setName(profile.name);
  // Windows 系统通知按 AppUserModelID 归属应用，必须与打包配置的 appId 一致。
  if (process.platform === 'win32') {
    electronApp.setAppUserModelId(
      profile.dev ? 'com.qingo.workstudio.dev' : 'com.qingo.workstudio',
    );
  }
  mkdirSync(join(profile.dir, 'logs'), { recursive: true });
  electronApp.setPath('userData', profile.dir);
  // 日志跟档走，不落系统级的 `~/Library/Logs/<app>`。
  electronApp.setAppLogsPath(join(profile.dir, 'logs'));

  if (!electronApp.requestSingleInstanceLock()) {
    electronApp.quit();
    return null;
  }
  let dataRoot = resolveDataRoot({
    pointerFile: dataRootPointerFile(profile.dir),
    defaultRoot: join(profile.dir, 'data'),
    portableRoot: join(dirname(electronApp.getPath('exe')), 'data'),
  });
  try {
    mkdirSync(dataRoot.root, { recursive: true });
  } catch (error) {
    // 指针 / 便携目录不可用（典型是 Windows 盘根：mkdir 恒为 EPERM）：
    // 回退默认根并改写指针，否则启动在这里中断，表现为「点图标没反应」。
    const fallback = join(profile.dir, 'data');
    console.warn(
      `[next] data root ${dataRoot.root} is unusable, falling back to ${fallback}`,
      error,
    );
    mkdirSync(fallback, { recursive: true });
    setDataRoot(dataRootPointerFile(profile.dir), fallback);
    dataRoot = { root: fallback, source: 'default' };
  }
  // Chromium 数据与业务数据分家，避免缓存混入数据根。
  electronApp.setPath('sessionData', join(profile.dir, 'chromium'));

  await electronApp.whenReady();
  startStartupProfile();
  markStartupEvent('bootstrap.ready');
  applyDevDockIcon();
  const appDisplayName = profile.dev ? `${PRODUCT_NAME} Dev` : PRODUCT_NAME;
  if (process.platform === 'darwin') {
    electronApp.setAboutPanelOptions({ applicationName: appDisplayName });
  }

  const storage = createStorageLayout(dataRoot.root);
  // 安装包首次启动没有工作区：先弹原生目录面板（同时完成目录授权），
  // 不能像开发 / 测试那样把 cwd（安装包启动时是 `/`）当工作区。
  // Electron 44 起开发态 `app.isPackaged` 也是 true，只能用 defaultApp 区分源码运行。
  const firstRunPicker = process.defaultApp ? undefined : pickWorkspace;
  const app = new NextApp({
    dataRoot: storage.dataRoot,
    profileDir: profile.dir,
    ...(firstRunPicker
      ? { pickWorkspace: firstRunPicker }
      : { workspaceRoot: options.workspaceRoot ?? process.cwd() }),
    rendererRoot:
      options.rendererRoot ?? join(process.cwd(), 'out', 'renderer'),
    ...(options.devBase ? { devBase: options.devBase } : {}),
    ...(options.ipcLog === undefined ? {} : { ipcLog: options.ipcLog }),
    ...(options.shell ? { shell: options.shell } : {}),
    ...(options.builtinPluginsRoot
      ? { builtinPluginsRoot: options.builtinPluginsRoot }
      : {}),
  });

  serveProtocols(session.defaultSession, app.protocols);
  await measureStartup('bootstrap.app.start', () => app.start());
  installApplicationMenu(app.shellHost, appDisplayName);
  app.shellHost?.setRevealHandler((workspaceId) =>
    app.reopenWorkspaceWindow(workspaceId),
  );

  electronApp.on('second-instance', () => void activateOrReopen(app));
  electronApp.on('activate', () => void activateOrReopen(app));
  electronApp.on('window-all-closed', () => {
    // 订阅但不清空：主进程常驻，后台任务、提醒与托盘都靠它活着；
    // 真正退出走应用菜单 / 托盘菜单的系统退出（before-quit）。
  });
  electronApp.on('before-quit', () => {
    app.shellHost?.prepareQuit();
    void app.stop();
  });
  if (process.platform !== 'darwin') {
    const disposeTray = installBackgroundTray({
      appName: appDisplayName,
      onOpen: () => void activateOrReopen(app),
      onQuit: () => electronApp.quit(),
    });
    if (disposeTray) electronApp.once('will-quit', disposeTray);
  }
  markStartupEvent('bootstrap.completed');

  return { app, dataRoot };
}

/**
 * 开发态没有应用包，Dock 会显示 Electron 默认图标；用设计稿生成的一档位图兜底。
 * 安装包的图标由 electron-builder 写进 bundle，这里只管源码运行。
 */
function applyDevDockIcon(): void {
  if (!process.defaultApp || process.platform !== 'darwin') return;
  const icon = join(electronApp.getAppPath(), 'build', 'icon.png');
  if (!existsSync(icon)) return;
  const image = nativeImage.createFromPath(icon);
  if (!image.isEmpty()) electronApp.dock?.setIcon(image);
}

/**
 * Dock / 托盘 / 启动器再次激活：有工作区窗口就抬到前面，没有就按当前工作区重开。
 *
 * 主进程常驻，窗口可能只是隐藏（Windows/Linux 收进托盘）或已经关闭（macOS）；
 * 两种情况都要能把主窗口找回来。日志窗不算工作区窗口，只有日志窗开着时也要
 * 把主窗口找回来。
 */
async function activateOrReopen(app: NextApp): Promise<void> {
  if (app.shellHost?.revealActiveWindow() === true) return;
  // 新窗口在首屏加载完成后自己显示（openWindow 的既有逻辑），
  // 这里提前 show 会先闪一帧空白底。
  await app.reopenWorkspaceWindow();
}

function applyRemoteDebugging(port: string | undefined): void {
  if (electronApp.commandLine.hasSwitch('remote-debugging-port')) return;
  const value = port ?? process.env['WA_DEBUG_PORT'];
  if (!value || !/^\d+$/.test(value)) return;
  electronApp.commandLine.appendSwitch('remote-debugging-port', value);
}
