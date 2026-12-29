/**
 * 展示用的 ref → 可读路径（纯函数）。
 *
 * `file://` ref 里的中文与空格会被编码成百分号形式（`%E7%A9%BA...`），
 * 直接显示既难读又像密文；展示层统一解码成人类可读路径。
 * 只影响显示，不改变 ref 身份与命令入参。
 */

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `file://` ref → 可读本地路径（解码、去 Windows 盘符前导斜杠）；其它 ref 原样解码。 */
export function readableRef(ref: string): string {
  const raw = String(ref ?? '').trim();
  if (!raw) return '';
  if (!raw.startsWith('file://')) return decodeSafe(raw);
  try {
    const url = new URL(raw);
    let pathname = decodeSafe(url.pathname);
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
    const prefix = url.hostname ? `//${url.hostname}` : '';
    return `${prefix}${pathname}${url.search}${url.hash}`;
  } catch {
    return decodeSafe(raw);
  }
}

/**
 * 芯片展示路径：在可读路径基础上隐藏会话附件落盘时的时间戳与 uuid 前缀
 * （与消息 `[附件]` 芯片的展示名一致）。
 */
export function readableFileLabel(ref: string): string {
  const path = readableRef(ref);
  return path.replace(/(^|[\\/])\d{13}-(?:[0-9a-f-]{36}-)?/gi, '$1');
}
