/**
 * 回收会话附件目录里的孤儿文件。
 *
 * 粘贴长文本 / 拖入无来源文件时，附件会落盘到工作区
 * `.workstudio/attachments/`；发送前被移除或从未发送的文件没人引用，
 * 打开工作区时后台清掉：只删超过宽限期且未出现在任何会话文件里的条目。
 */
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export interface SweepOptions {
  /** 附件目录绝对路径。 */
  attachmentsDir: string;
  /** 会话文件目录绝对路径（附件 ref 出现在会话 JSONL 的消息体里）。 */
  sessionsDir: string;
  /** 小于该年龄（毫秒）的文件不碰：可能正在粘贴或发送。 */
  graceMs?: number;
}

export async function sweepOrphanAttachments(
  options: SweepOptions,
): Promise<number> {
  const graceMs = options.graceMs ?? 24 * 60 * 60 * 1000;
  let names: string[];
  try {
    names = await readdir(options.attachmentsDir);
  } catch {
    return 0;
  }
  if (names.length === 0) return 0;
  const cutoff = Date.now() - graceMs;
  const candidates: Array<{ name: string; path: string; mtimeMs: number }> = [];
  for (const name of names) {
    const path = join(options.attachmentsDir, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) continue;
    if (info.mtimeMs > cutoff) continue;
    candidates.push({ name, path, mtimeMs: info.mtimeMs });
  }
  if (candidates.length === 0) return 0;
  let sessionFiles: string[];
  try {
    sessionFiles = await readdir(options.sessionsDir);
  } catch {
    // 会话目录还不存在时无法判断是否被引用，宁可不删。
    return 0;
  }
  const oldest = Math.min(...candidates.map((item) => item.mtimeMs));
  const contents: string[] = [];
  for (const file of sessionFiles) {
    if (!file.endsWith('.jsonl')) continue;
    const path = join(options.sessionsDir, file);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) continue;
    // 引用该附件的消息只会写在附件落盘之后：更早的会话文件不必读。
    if (info.mtimeMs < oldest - 60_000) continue;
    const text = await readFile(path, 'utf8').catch(() => '');
    if (text) contents.push(text);
  }
  let removed = 0;
  for (const candidate of candidates) {
    if (contents.some((text) => text.includes(candidate.name))) continue;
    try {
      await unlink(candidate.path);
      removed += 1;
    } catch {
      /* 已被清理或权限不足：下一轮再试 */
    }
  }
  return removed;
}
