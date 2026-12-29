/**
 * 本地文件操作的前置校验与搬运：只接受 `file://` ref，且源必须真实存在。
 *
 * 与 Electron 解耦，便于直接对边界写单测；宿主只负责对话框与系统调用。
 */
import { copyFile, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CallFailure } from '../../contract.ts';

export interface LocalFileInfo {
  path: string;
  isDirectory: boolean;
}

export interface LocalFileInfoView {
  ref: string;
  exists: boolean;
  isDirectory?: boolean;
  size?: number;
  modifiedAt?: number;
}

/** 仅用于 UI 展示的文件元信息：不抛错，缺失 / 非本地 / 非法地址返回 exists:false。 */
export function describeLocalFile(ref: string): LocalFileInfoView {
  const raw = String(ref ?? '').trim();
  if (!raw.startsWith('file://')) return { ref: raw, exists: false };
  let path: string;
  try {
    path = fileURLToPath(raw);
  } catch {
    return { ref: raw, exists: false };
  }
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) return { ref: raw, exists: false };
  return {
    ref: raw,
    exists: true,
    isDirectory: info.isDirectory(),
    ...(info.isDirectory() ? {} : { size: info.size }),
    modifiedAt: info.mtimeMs,
  };
}

/** `file://` ref → 已存在的本地路径；非本地或不存在给出明确失败码。 */
export function localFileOf(ref: string): LocalFileInfo {
  const raw = ref.trim();
  if (!raw.startsWith('file://')) {
    throw new CallFailure('invalid', '只支持本地文件');
  }
  let path: string;
  try {
    path = fileURLToPath(raw);
  } catch {
    throw new CallFailure('invalid', `无效的本地文件地址：${ref}`);
  }
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) throw new CallFailure('not_found', `文件不存在：${path}`);
  return { path, isDirectory: info.isDirectory() };
}

/** 本地文件所在目录：传文件取父目录，传目录就是它自己。 */
export function localFolderOf(ref: string): string {
  const { path, isDirectory } = localFileOf(ref);
  return isDirectory ? path : dirname(path);
}

/** 另存为：只做本地文件复制，源与目标同一个路径时视为成功。 */
export async function copyLocalFile(
  source: string,
  target: string,
): Promise<string> {
  const from = resolve(source);
  const to = resolve(target);
  if (from === to) return to;
  const info = await stat(to).catch(() => null);
  if (info?.isDirectory()) {
    throw new CallFailure('invalid', '另存目标不能是目录');
  }
  try {
    await copyFile(from, to);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CallFailure('failed', `另存失败：${reason}`);
  }
  return to;
}
