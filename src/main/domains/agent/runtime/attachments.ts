/**
 * 会话附件的落盘目录与路径判定。
 *
 * 只有落在附件目录里的文件才是「本次会话物化出来的」；有原路径的附件
 * （工作区内相对路径或工作区外绝对路径）不在这里，移除时只丢引用不删源文件。
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 会话附件的落盘目录（工作区内，agent 的 read 工具可直接读取）。 */
export const ATTACHMENTS_DIR = '.workstudio/attachments';

/**
 * 把附件 ref（`file://` 或工作区相对/绝对路径）解析为附件目录内的绝对路径；
 * 不在附件目录内返回 null。
 */
export function materializedAttachmentPath(
  root: string,
  ref: string,
): string | null {
  const raw = ref.trim();
  if (!raw) return null;
  let absolute: string;
  try {
    absolute = raw.startsWith('file://')
      ? fileURLToPath(raw)
      : resolve(root, raw);
  } catch {
    return null;
  }
  const dir = resolve(root, ATTACHMENTS_DIR);
  const rel = relative(dir, absolute);
  if (
    isAbsolute(rel) ||
    rel === '' ||
    rel === '..' ||
    rel.startsWith('..') ||
    rel.includes(sep)
  ) {
    return null;
  }
  return absolute;
}
