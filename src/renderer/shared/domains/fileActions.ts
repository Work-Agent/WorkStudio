/**
 * 本地文件（`file://` ref）的统一操作菜单。
 *
 * 资源树与助手附件 / 生成文件芯片共用同一份菜单项与执行器：
 * 非本地 ref 不提供本地操作；错误统一落到通知条。
 */
import { command } from '../api/bridge.ts';
import { notifyError, notifyInfo } from './notices.ts';

export interface FileMenuItem {
  id: string;
  label: string;
  disabled?: boolean;
}

/**
 * 本地文件菜单项：目录不提供「用默认应用打开」与「另存为」。
 * 返回值不含「打开」——由调用方决定打开语义（资源页 / 文件打开）。
 */
export function localFileMenuItems(
  ref: string,
  options: { directory?: boolean } = {},
): FileMenuItem[] {
  if (!ref.startsWith('file://')) return [];
  const items: FileMenuItem[] = [
    { id: 'openFolder', label: '打开所在文件夹' },
    { id: 'reveal', label: '在文件管理器中显示' },
  ];
  if (!options.directory) {
    items.push(
      { id: 'openWithApp', label: '用默认应用打开' },
      { id: 'copyPath', label: '复制路径' },
      { id: 'saveAs', label: '另存为…' },
    );
  } else {
    items.push({ id: 'copyPath', label: '复制路径' });
  }
  return items;
}

/** 芯片菜单：打开 + 本地文件操作；非本地 ref 只剩「打开」。 */
export function fileChipMenuItems(ref: string): FileMenuItem[] {
  return [{ id: 'open', label: '打开' }, ...localFileMenuItems(ref)];
}

/** 执行本地文件操作；成功返回 true。`open` 不在此处理。 */
export async function runLocalFileAction(
  action: string,
  ref: string,
): Promise<boolean> {
  try {
    if (
      action === 'openFolder' ||
      action === 'reveal' ||
      action === 'openWithApp' ||
      action === 'copyPath'
    ) {
      await command('shell', 'native', action, { ref });
      if (action === 'copyPath') notifyInfo('已复制文件路径', 'files');
      return true;
    }
    if (action === 'saveAs') {
      const result = await command<{ cancelled: boolean; path?: string }>(
        'shell',
        'native',
        'saveAs',
        { ref },
      );
      if (!result.cancelled) notifyInfo('已另存为所选位置', 'files');
      return true;
    }
    return false;
  } catch (error) {
    notifyError(
      error instanceof Error ? error.message : String(error),
      'files',
    );
    return false;
  }
}
