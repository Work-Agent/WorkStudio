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
      {
        label: `关于 ${appDisplayName}`,
        role: 'about',
        // 不向系统注册快捷键：避免异常的原生键码/组合键命中 About。
        registerAccelerator: false,
      },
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
  // macOS 的 editMenu / windowMenu 连子菜单也由 Electron 生成，同理自建：
  // 逐项保留 role，行为与快捷键不变，只换显示文字。
  const editMenu: MenuItemConstructorOptions = isMac
    ? {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '拷贝' },
          { role: 'paste', label: '粘贴' },
          { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
          { role: 'delete', label: '删除' },
          { role: 'selectAll', label: '全选' },
          { type: 'separator' },
          {
            label: '替换',
            submenu: [
              { role: 'showSubstitutions', label: '显示替换' },
              { type: 'separator' },
              { role: 'toggleSmartQuotes', label: '智能引号' },
              { role: 'toggleSmartDashes', label: '智能破折号' },
              { role: 'toggleTextReplacement', label: '文本替换' },
            ],
          },
          {
            label: '朗读',
            submenu: [
              { role: 'startSpeaking', label: '开始朗读' },
              { role: 'stopSpeaking', label: '停止朗读' },
            ],
          },
        ],
      }
    : { role: 'editMenu', label: '编辑' };
  const windowMenu: MenuItemConstructorOptions = isMac
    ? {
        role: 'windowMenu',
        label: '窗口',
        submenu: [
          { role: 'minimize', label: '最小化' },
          { role: 'zoom', label: '缩放' },
          { type: 'separator' },
          { role: 'front', label: '前置全部窗口' },
        ],
      }
    : { role: 'windowMenu', label: '窗口' };
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [appMenu] : []),
    editMenu,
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
        {
          label: '放大内容',
          accelerator: 'CmdOrCtrl+=',
          click: () => host?.requestZoom('in'),
        },
        {
          label: '缩小内容',
          accelerator: 'CmdOrCtrl+-',
          click: () => host?.requestZoom('out'),
        },
        {
          label: '实际大小',
          accelerator: 'CmdOrCtrl+0',
          click: () => host?.requestZoom('reset'),
        },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入全屏' },
      ],
    },
    windowMenu,
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
