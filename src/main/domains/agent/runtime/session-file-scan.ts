/**
 * 单个会话文件的单遍扫描（只读、无缓存、无调度）。
 *
 * 一次流式读取同时产出两份结果：
 * - `meta`：WorkStudio 的 SessionMeta（与旧 readSessionMeta 结果一致）；
 * - `pi`：SessionManager.list() 中被 WorkStudio 使用的字段子集
 *   （name / created / modified / messageCount / firstMessage / cwd）。
 *
 * pi 侧语义按 @earendil-works/pi-coding-agent 1.2.0 的 buildSessionInfo 复刻；
 * 依赖升级时由 session-file-scan.test.ts 的 oracle 对照回归保护。
 * 不负责 cwd 过滤、排序、缓存与资源发布。
 */
import { createReadStream } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { splitAssistantReply } from '../../../../shared/assistant-reply.ts';
import type { SessionMeta } from '../../../../shared/types.ts';

const SLICE_MS = 8;
const READ_CHUNK_BYTES = 1 << 20;

type JsonRecord = Record<string, unknown>;

type ContentBlock = {
  type?: unknown;
  text?: unknown;
};

export interface PiSessionFields {
  name?: string;
  /** 与 `new Date(header.timestamp).getTime()` 一致（无效时间为 NaN）。 */
  created: number;
  /** pi 的 modified（毫秒）：消息活动时间 → header 时间 → 文件 mtime。 */
  modified: number;
  messageCount: number;
  firstMessage: string;
  cwd: string;
}

export interface SessionFileScan {
  meta: SessionMeta;
  /** 按 pi 规则被排除（无 header / 首个有效记录非 session / 解析抛错）时为 null。 */
  pi: PiSessionFields | null;
  /** 本次解析的非空行数（诊断统计用）。 */
  scannedLines: number;
}

export function emptySessionMeta(path: string): SessionMeta {
  return {
    path,
    name: '未命名会话',
    createdAt: 0,
    preview: '',
    messageCount: 0,
  };
}

function isRecordLike(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null;
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function extractAssistantPreview(message: JsonRecord): string {
  const content = Array.isArray(message['content'])
    ? (message['content'] as ContentBlock[])
    : [];
  for (let j = content.length - 1; j >= 0; j--) {
    const block = content[j];
    if (
      !block ||
      block.type !== 'text' ||
      typeof block.text !== 'string' ||
      !block.text.trim()
    )
      continue;
    const body = splitAssistantReply(block.text).body.trim();
    if (body) return body.replace(/\s+/g, ' ').slice(0, 80);
  }
  return '';
}

function extractFirstUserText(message: JsonRecord): string {
  const content = Array.isArray(message['content'])
    ? (message['content'] as ContentBlock[])
    : [];
  return content
    .filter(
      (c) =>
        c && c.type === 'text' && typeof c.text === 'string' && c.text.trim(),
    )
    .map((c) => (c.text as string).trim())
    .join('\n');
}

/** 严格复刻 pi 的 extractTextContent（非字符串 content 按数组处理，异常由调用方排除文件）。 */
function extractPiTextContent(message: JsonRecord): string {
  const content = message['content'];
  if (typeof content === 'string') return content;
  return (content as Array<{ type?: unknown; text?: unknown }>)
    .filter((block) => block['type'] === 'text')
    .map((block) => block['text'])
    .join(' ');
}

/** 严格复刻 pi 的 isMessageWithContent；message 为 null/undefined 时访问 .role 抛错。 */
function piIsMessageWithContent(message: unknown): message is JsonRecord {
  const record = message as JsonRecord;
  return typeof record['role'] === 'string' && 'content' in record;
}

function piActivityOf(entry: JsonRecord): number | undefined {
  const message = entry['message'];
  if (!piIsMessageWithContent(message)) return undefined;
  if (message['role'] !== 'user' && message['role'] !== 'assistant')
    return undefined;
  const value = message['timestamp'];
  if (typeof value === 'number') return value;
  const time = new Date(entry['timestamp'] as string).getTime();
  return Number.isNaN(time) ? undefined : time;
}

export async function scanSessionFile(input: {
  path: string;
  mtimeMs: number;
}): Promise<SessionFileScan> {
  const { path, mtimeMs } = input;

  // WorkStudio SessionMeta 状态（与旧 readSessionMeta 完全一致）
  let metaId: string | undefined;
  let metaCreatedAt = 0;
  let metaName: string | undefined;
  let metaMessageCount = 0;
  let metaUpdatedAt: number | undefined;
  let metaPreview = '';
  let metaFirstUser = '';
  const tokens = { input: 0, output: 0 };

  // pi 字段状态
  let header: JsonRecord | null = null;
  let piActive = true;
  let piName: string | undefined;
  let piMessageCount = 0;
  let piFirstMessage = '';
  let piLastActivity: number | undefined;
  let scannedLines = 0;

  const applyPiEntry = (entry: unknown): void => {
    if (!piActive || !entry) return;
    try {
      const record = entry as JsonRecord;
      if (!header) {
        if (record['type'] !== 'session') {
          piActive = false;
          return;
        }
        header = record;
        return;
      }
      if (record['type'] === 'session_info') {
        // 与 pi 的 `entry.name?.trim() || undefined` 一致（非字符串会抛错 → 排除文件）。
        const rawName = record['name'] as string | null | undefined;
        piName = rawName?.trim() || undefined;
      }
      if (record['type'] !== 'message') return;
      piMessageCount += 1;
      const activity = piActivityOf(record);
      if (typeof activity === 'number')
        piLastActivity = Math.max(piLastActivity ?? 0, activity);
      const message = record['message'];
      if (!piIsMessageWithContent(message)) return;
      if (message['role'] !== 'user' && message['role'] !== 'assistant') return;
      const textContent = extractPiTextContent(message);
      if (!textContent) return;
      if (!piFirstMessage && message['role'] === 'user')
        piFirstMessage = textContent;
    } catch {
      // pi 的 buildSessionInfo 外层 catch：整文件返回 null（排除）。
      piActive = false;
    }
  };

  const handleLine = (rawLine: string): void => {
    if (!rawLine.trim()) return;
    scannedLines += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      parsed = null;
    }
    if (isRecordLike(parsed)) {
      const entry = parsed;
      if (
        entry['type'] === 'session' &&
        typeof entry['id'] === 'string' &&
        entry['id'].trim()
      )
        metaId = entry['id'];
      metaCreatedAt ||= Number(entry['timestamp'] ?? 0);
      if (entry['type'] === 'session_info' && typeof entry['name'] === 'string')
        metaName = entry['name'];
      if (entry['type'] === 'message') {
        metaMessageCount += 1;
        const message = entry['message'];
        if (isRecordLike(message)) {
          if (typeof message['timestamp'] === 'number')
            metaUpdatedAt = message['timestamp'];
          const role = message['role'];
          if (role === 'assistant') {
            const usage = message['usage'];
            if (isRecordLike(usage)) {
              tokens.input += Number(usage['input'] ?? 0);
              tokens.output += Number(usage['output'] ?? 0);
            }
            const nextPreview = extractAssistantPreview(message);
            if (nextPreview) metaPreview = nextPreview;
          } else if (role === 'user' && !metaFirstUser) {
            const text = extractFirstUserText(message);
            if (text) metaFirstUser = text;
          }
        }
      }
    }
    if (!piActive) return;
    // 旧 meta 只按 \n 分行；pi readline 还按 \r 分行。带 \r 的行单独按 pi 规则拆段，
    // 普通 CRLF 仅行尾 \r 时复用已解析结果，避免重复 JSON.parse。
    if (rawLine.includes('\r')) {
      const segments = rawLine.split('\r');
      if (segments.length === 2 && segments[1] === '') {
        applyPiEntry(parsed);
      } else {
        for (const segment of segments) {
          if (!segment.trim()) continue;
          let segmentEntry: unknown;
          try {
            segmentEntry = JSON.parse(segment);
          } catch {
            segmentEntry = null;
          }
          applyPiEntry(segmentEntry);
          if (!piActive) break;
        }
      }
    } else {
      applyPiEntry(parsed);
    }
  };

  let pending = '';
  let lastYield = performance.now();
  const stream = createReadStream(path, {
    encoding: 'utf8',
    highWaterMark: READ_CHUNK_BYTES,
  });
  try {
    for await (const chunk of stream) {
      pending += chunk;
      let start = 0;
      let newline = pending.indexOf('\n', start);
      while (newline >= 0) {
        handleLine(pending.slice(start, newline));
        start = newline + 1;
        newline = pending.indexOf('\n', start);
        if (performance.now() - lastYield >= SLICE_MS) {
          await yieldToLoop();
          lastYield = performance.now();
        }
      }
      pending = pending.slice(start);
    }
    if (pending.length > 0) handleLine(pending);
  } catch {
    return { meta: emptySessionMeta(path), pi: null, scannedLines: 0 };
  }

  // WorkStudio meta 收尾（与旧 readSessionMeta 一致）
  const first = metaFirstUser
    .split('\n')
    .filter((line) => !line.startsWith('[附件] '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const fallback = first
    ? `${first.slice(0, 30)}${first.length > 30 ? '…' : ''}`
    : metaPreview
      ? `${metaPreview.slice(0, 30)}${metaPreview.length > 30 ? '…' : ''}`
      : '未命名会话';
  const meta: SessionMeta = {
    path,
    ...(metaId ? { id: metaId } : {}),
    name: metaName ?? fallback,
    createdAt: metaCreatedAt,
    ...(typeof metaUpdatedAt === 'number' ? { updatedAt: metaUpdatedAt } : {}),
    preview: metaPreview,
    ...(tokens.input || tokens.output ? { tokens } : {}),
    messageCount: metaMessageCount,
  };

  let pi: PiSessionFields | null = null;
  if (piActive && header) {
    const headerRecord = header;
    const cwd =
      typeof headerRecord['cwd'] === 'string' ? headerRecord['cwd'] : '';
    const headerTime =
      typeof headerRecord['timestamp'] === 'string'
        ? new Date(headerRecord['timestamp']).getTime()
        : Number.NaN;
    const created = new Date(headerRecord['timestamp'] as string).getTime();
    const modified =
      typeof piLastActivity === 'number' && piLastActivity > 0
        ? new Date(piLastActivity).getTime()
        : !Number.isNaN(headerTime)
          ? headerTime
          : new Date(mtimeMs).getTime();
    pi = {
      ...(piName !== undefined ? { name: piName } : {}),
      created,
      modified,
      messageCount: piMessageCount,
      firstMessage: piFirstMessage || '(no messages)',
      cwd,
    };
  }
  return { meta, pi, scannedLines };
}
