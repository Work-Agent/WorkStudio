/** 后台驻留托盘：关闭主窗口后仍可从托盘恢复，或从托盘菜单真正退出。 */
import { Menu, Tray, nativeImage, app as electronApp } from 'electron';
import { join } from 'node:path';

/** 源码运行取 build/icons，安装包取 electron-builder 写入 resources 的 tray.png。 */
function trayIconPath(): string {
  return process.defaultApp
    ? join(electronApp.getAppPath(), 'build', 'icons', '32x32.png')
    : join(process.resourcesPath, 'tray.png');
}

/** 只在非 macOS 安装托盘：macOS 由 Dock 与系统菜单承担恢复 / 退出。 */
export function installBackgroundTray(options: {
  appName: string;
  onOpen: () => void;
  onQuit: () => void;
}): (() => void) | null {
  try {
    const icon = nativeImage.createFromPath(trayIconPath());
    if (icon.isEmpty()) {
      console.warn('[tray] icon missing:', trayIconPath());
      return null;
    }
    const tray = new Tray(icon);
    tray.setToolTip(options.appName);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `打开 ${options.appName}`, click: options.onOpen },
        { type: 'separator' },
        { label: `退出 ${options.appName}`, click: options.onQuit },
      ]),
    );
    tray.on('click', options.onOpen);
    tray.on('double-click', options.onOpen);
    return () => tray.destroy();
  } catch (error) {
    console.warn('[tray] create failed', error);
    return null;
  }
}
