/** 应用菜单：编辑 / 视图 / 窗口；重载与开发者工具作用于当前内容视图。 */
import { Menu } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import type { ShellHost } from '../domains/shell/native.ts';

export function installApplicationMenu(
  host: ShellHost | null,
  appDisplayName: string,
): void {
  const isMac = process.platform === 'darwin';
  const target = (): ReturnType<ShellHost['activeContentWebContents']> =>
    host?.activeContentWebContents() ?? null;
  const appMenu: MenuItemConstructorOptions = {
    label: appDisplayName,
    submenu: [
      { label: `关于 ${appDisplayName}`, role: 'about' },
      { type: 'separator' },
      { role: 'services', label: '服务' },
      { type: 'separator' },
      { label: `隐藏 ${appDisplayName}`, role: 'hide' },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '显示全部' },
      { type: 'separator' },
      { label: `退出 ${appDisplayName}`, role: 'quit' },
    ],
  };
  // role 自带文案是 Electron 内置英文，不随系统语言变化，所以每项都显式给中文 label。
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [appMenu] : []),
    { role: 'editMenu', label: '编辑' },
    {
      label: '视图',
      submenu: [
        {
          label: '搜索工作区',
          accelerator: 'CmdOrCtrl+K',
          click: () => host?.focusWorkspaceSearch(),
        },
        {
          label: '重载当前视图',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            const wc = target();
            if (wc && !wc.isDestroyed()) wc.reload();
          },
        },
        {
          label: '开发者工具',
          accelerator: isMac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I',
          click: () => {
            const wc = target();
            if (!wc || wc.isDestroyed()) return;
            if (wc.isDevToolsOpened()) wc.closeDevTools();
            // 视图是 WebContentsView：停靠在视图里只会挤在页面中间那块区域，
            // 还会改动视图尺寸。开发者工具一律单开一个窗口。
            else wc.openDevTools({ mode: 'detach' });
          },
        },
        {
          label: '日志',
          accelerator: 'CmdOrCtrl+Shift+L',
          click: () => host?.openLogsWindow(),
        },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入全屏' },
      ],
    },
    { role: 'windowMenu', label: '窗口' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
