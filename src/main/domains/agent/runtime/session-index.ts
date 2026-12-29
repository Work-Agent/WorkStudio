/**
 * 会话索引 / JSONL 解析（architecture.md §5.3）。
 *
 * 落盘由 pi SessionManager 负责；本模块只做只读解析：
 *   - 会话列表（标题 / 时间 / 预览 / token 与消息计数）
 *   - 历史消息 → ParsedMessage[]（thinking / tool / text 块，工具结果按 toolCallId 配对）
 *   - 删除文件
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from 'fs';
import { stat } from 'fs/promises';
import { randomUUID } from 'crypto';
import { resolve, sep } from 'path';
import type {
  ParsedBlock,
  ParsedMessage,
  SessionMeta,
} from '../../../../shared/types.ts';

import {
  emptySessionMeta,
  scanSessionFile,
  type SessionFileScan,
} from './session-file-scan.ts';

interface SessionScanCacheEntry {
  /** 规范化前的绝对路径，用于按目录清理。 */
  path: string;
  key: string;
  size: number;
  mtimeMs: number;
  scan: SessionFileScan;
}

const scanCache = new Map<string, SessionScanCacheEntry>();
const scanInFlight = new Map<string, Promise<SessionFileScan>>();
/** 每个文件的解析序号：并发解析（含 fresh）时只允许最新一次写入缓存。 */
const scanParseSeq = new Map<string, number>();

export interface SessionMetaParseStats {
  cacheHits: number;
  cacheMisses: number;
  /** 实际文件读取次数（只有未命中缓存才读取）。 */
  fileReads: number;
  /** 逐行 JSON.parse 的调用次数。 */
  linesParsed: number;
}

const metaStats: SessionMetaParseStats = {
  cacheHits: 0,
  cacheMisses: 0,
  fileReads: 0,
  linesParsed: 0,
};

/** 诊断用计数：仅累加，不影响解析结果。 */
export function sessionMetaStats(): Readonly<SessionMetaParseStats> {
  return { ...metaStats };
}

export function clearSessionMetaCache(): void {
  scanCache.clear();
  scanInFlight.clear();
  scanParseSeq.clear();
}

function pathKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 目录内已不存在的会话文件从缓存移除（删除 / 改名后不残留）。 */
export function pruneSessionMetaCache(
  sessionsDir: string,
  presentKeys: ReadonlySet<string>,
): void {
  const dir = resolve(sessionsDir);
  const normalizedDir = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const prefix = normalizedDir.endsWith(sep)
    ? normalizedDir
    : `${normalizedDir}${sep}`;
  for (const key of scanCache.keys()) {
    if (key.startsWith(prefix) && !presentKeys.has(key)) scanCache.delete(key);
  }
}

type JsonlEntry = Record<string, unknown>;
type JsonlMessage = Record<string, unknown>;
type ContentBlock = {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  /** 落盘的工具参数：pi 写 `arguments`，别名兼容 `input`。 */
  arguments?: unknown;
  data?: string;
  mimeType?: string;
};

function readEntries(path: string): JsonlEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l) as JsonlEntry;
      } catch {
        return null;
      }
    })
    .filter((e): e is JsonlEntry => e !== null);
}

/** 解析历史消息（用户 / 助手；工具结果配对进 tool 块）。 */
export function readSessionMessages(path: string): ParsedMessage[] {
  const entries = readEntries(path);
  const toolResults = new Map<string, { text: string; error: boolean }>();
  for (const entry of entries) {
    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message as JsonlMessage;
    if (msg.role !== 'toolResult' && msg.role !== 'tool') continue;
    const content = Array.isArray(msg.content)
      ? (msg.content as ContentBlock[])
      : [];
    const text = content
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text as string)
      .join('\n');
    const toolCallId = String(msg.toolCallId ?? msg.id ?? '');
    if (toolCallId)
      toolResults.set(toolCallId, {
        text: clipToolResult(text),
        error: msg.isError === true,
      });
  }

  const messages: ParsedMessage[] = [];
  for (const entry of entries) {
    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message as JsonlMessage;
    const content = Array.isArray(msg.content)
      ? (msg.content as ContentBlock[])
      : [];
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const blocks = extractBlocks(content, toolResults);
    if (blocks.length > 0)
      messages.push({
        role: msg.role,
        ...(typeof entry.id === 'string' ? { entryId: entry.id } : {}),
        blocks,
      });
  }
  return messages;
}

function extractBlocks(
  content: ContentBlock[],
  toolResults: Map<string, { text: string; error: boolean }>,
): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  for (const c of content) {
    if (c.type === 'text' && typeof c.text === 'string') {
      blocks.push({ type: 'text', text: c.text });
    } else if (c.type === 'image' && typeof c.data === 'string') {
      blocks.push({
        type: 'image',
        data: c.data,
        mimeType:
          typeof c.mimeType === 'string' && c.mimeType
            ? c.mimeType
            : 'image/png',
      });
    } else if (c.type === 'thinking' && typeof c.thinking === 'string') {
      blocks.push({ type: 'thinking', text: c.thinking });
    } else if (c.type === 'toolCall' || c.type === 'tool_use') {
      const id = String(c.id ?? '');
      blocks.push({
        type: 'tool',
        toolCallId: id,
        toolName: String(c.name ?? 'unknown'),
        args: c.arguments ?? c.input ?? {},
        result: toolResults.get(id)?.text ?? '',
        status: toolResults.has(id)
          ? toolResults.get(id)?.error
            ? 'error'
            : 'done'
          : 'interrupted',
      });
    }
  }
  return blocks;
}

/**
 * 会话文件扫描（单次流式读取 + 单遍解析 + 按 size/mtime 缓存）。
 *
 * 一份缓存同时保存 pi 列表字段与 WorkStudio SessionMeta，不再维护两套缓存。
 * `fresh` 用于导出等需要强制重读最新内容的场景。
 */
export async function readSessionScan(
  path: string,
  options: { fresh?: boolean } = {},
): Promise<SessionFileScan> {
  const key = pathKey(path);
  let size: number;
  let mtimeMs: number;
  try {
    const info = await stat(path);
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch {
    scanCache.delete(key);
    return { meta: emptySessionMeta(path), pi: null, scannedLines: 0 };
  }
  const cached = scanCache.get(key);
  if (
    !options.fresh &&
    cached &&
    cached.size === size &&
    cached.mtimeMs === mtimeMs
  ) {
    metaStats.cacheHits += 1;
    return cached.scan;
  }
  if (!options.fresh) {
    const pending = scanInFlight.get(key);
    if (pending) return pending;
  }
  metaStats.cacheMisses += 1;
  const seq = (scanParseSeq.get(key) ?? 0) + 1;
  scanParseSeq.set(key, seq);
  let task: Promise<SessionFileScan>;
  task = scanSessionFile({ path, mtimeMs })
    .then((scan) => {
      metaStats.fileReads += 1;
      metaStats.linesParsed += scan.scannedLines;
      if (scanParseSeq.get(key) === seq) {
        scanCache.set(key, { path: resolve(path), key, size, mtimeMs, scan });
      }
      return scan;
    })
    .finally(() => {
      if (scanInFlight.get(key) === task) scanInFlight.delete(key);
    });
  scanInFlight.set(key, task);
  return task;
}

/** 会话文件 → WorkStudio UI 元数据（读扫描缓存的 meta 部分）。 */
export async function readSessionMeta(
  path: string,
  options: { fresh?: boolean } = {},
): Promise<SessionMeta> {
  return (await readSessionScan(path, options)).meta;
}

export function deleteSessionFile(path: string): void {
  try {
    if (existsSync(path)) rmSync(path);
  } catch {
    /* ignore */
  }
}

/** 8 位短 id，与 pi SessionManager 的 generateId 同构。 */
function generateEntryId(taken: Set<string>): string {
  for (let i = 0; i < 100; i++) {
    const id = randomUUID().slice(0, 8);
    if (!taken.has(id)) return id;
  }
  return randomUUID();
}

/**
 * 给任意会话文件追加一条 session_info 命名条目（与 pi 写入侧同构）：
 * 接在当前叶子之后（parentId 指向最后一条非 header 条目），重开会话时
 * 叶子路径经它回溯仍能取到完整历史。用于重命名未打开的会话。
 */
export function renameSessionFile(path: string, name: string): void {
  if (!existsSync(path)) return;
  const entries = readEntries(path);
  const taken = new Set(
    entries.map((e) => String(e.id ?? '')).filter((id) => id !== ''),
  );
  const leaf = [...entries].reverse().find((e) => e.type !== 'session');
  const entry = {
    type: 'session_info',
    id: generateEntryId(taken),
    ...(leaf?.id ? { parentId: leaf.id } : {}),
    timestamp: new Date().toISOString(),
    name: name.replace(/[\r\n]+/g, ' ').trim(),
  };
  appendFileSync(path, `${JSON.stringify(entry)}\n`, 'utf-8');
}

/**
 * 工具结果进投影的显示上限（字符）。
 *
 * 会话文件保留完整输出；网页正文、截图 base64、构建日志这类结果的体积
 * 远超阅读需要，原样送进渲染层会让每帧快照都背上几百 KB。
 */
export const TOOL_RESULT_LIMIT = 8_000;

/** 超长工具结果截断：留开头一段，末尾标注省略。 */
export function clipToolResult(text: string): string {
  if (text.length <= TOOL_RESULT_LIMIT) return text;
  return `${text.slice(0, TOOL_RESULT_LIMIT)}\n…（结果过长，已截断）`;
}

/** 工具结果 → 文本（事件载荷 / 工具卡摘要）。 */
export function stringifyToolResult(result: unknown): string {
  if (result == null) return '';
  let content: Array<{ type: string; text?: string }> | null = null;
  try {
    const raw = (result as { content?: unknown }).content;
    if (Array.isArray(raw))
      content = raw as Array<{ type: string; text?: string }>;
  } catch {
    /* 非结构化结果：走 JSON 兜底 */
  }
  // 有 content 数组就只认文本块：图片块（截图 base64）不进文本投影。
  if (content) {
    return clipToolResult(
      content
        .filter((c) => c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text as string)
        .join('\n'),
    );
  }
  try {
    return clipToolResult(JSON.stringify(result) ?? '');
  } catch {
    return clipToolResult(String(result));
  }
}
