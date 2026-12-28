/**
 * 会话索引 / JSONL 解析（architecture.md §5.3）。
 *
 * 落盘由 pi SessionManager 负责；本模块只做只读解析：
 *   - 会话列表（标题 / 时间 / 预览 / token 与消息计数）
 *   - 历史消息 → ParsedMessage[]（thinking / tool / text 块，工具结果按 toolCallId 配对）
 *   - 删除文件
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from 'fs';
import { randomUUID } from 'crypto';
import { splitAssistantReply } from '../../../../shared/assistant-reply.ts';
import type {
  ParsedBlock,
  ParsedMessage,
  SessionMeta,
} from '../../../../shared/types.ts';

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

/** 汇总 token 统计（assistant usage 累加）。 */
export function readSessionTokens(path: string): {
  input: number;
  output: number;
} {
  const entries = readEntries(path);
  let input = 0;
  let output = 0;
  for (const entry of entries) {
    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message as JsonlMessage;
    if (msg.role !== 'assistant') continue;
    const usage = msg.usage as Record<string, unknown> | undefined;
    if (!usage) continue;
    input += Number(usage.input ?? 0);
    output += Number(usage.output ?? 0);
  }
  return { input, output };
}

/** 最后一条助手文本预览（截断 80 字）。 */
export function readSessionPreview(path: string): string {
  const entries = readEntries(path);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message as JsonlMessage;
    if (msg.role !== 'assistant') continue;
    const content = Array.isArray(msg.content)
      ? (msg.content as ContentBlock[])
      : [];
    for (let j = content.length - 1; j >= 0; j--) {
      const c = content[j];
      if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
        const body = splitAssistantReply(c.text).body.trim();
        if (body) return body.replace(/\s+/g, ' ').slice(0, 80);
      }
    }
  }
  return '';
}

/** 首条用户消息文本（无 session_info 时的标题来源）。 */
function readFirstUserMessage(entries: JsonlEntry[]): string {
  for (const entry of entries) {
    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message as JsonlMessage;
    if (msg.role !== 'user') continue;
    const content = Array.isArray(msg.content)
      ? (msg.content as ContentBlock[])
      : [];
    const text = content
      .filter(
        (c) => c.type === 'text' && typeof c.text === 'string' && c.text.trim(),
      )
      .map((c) => (c.text as string).trim())
      .join('\n');
    if (text) return text;
  }
  return '';
}

/** 会话文件 → UI 元数据。 */
export function readSessionMeta(path: string): SessionMeta {
  const entries = readEntries(path);
  let id: string | undefined;
  let createdAt = 0;
  let name: string | undefined;
  let messageCount = 0;
  for (const entry of entries) {
    if (
      entry.type === 'session' &&
      typeof entry.id === 'string' &&
      entry.id.trim()
    ) {
      id = entry.id;
    }
    createdAt ||= Number(entry.timestamp ?? 0);
    if (entry.type === 'session_info' && typeof entry.name === 'string')
      name = entry.name;
    if (entry.type === 'message') messageCount++;
  }
  const latest = entries.findLast(
    (entry) =>
      entry.type === 'message' &&
      typeof (entry.message as JsonlMessage | undefined)?.timestamp ===
        'number',
  );
  const updatedAt = (latest?.message as JsonlMessage | undefined)?.timestamp;
  const preview = readSessionPreview(path);
  // 没有显式命名时，用用户首条消息兜底（与写入侧命名规则一致）。
  const firstUser = readFirstUserMessage(entries)
    .split('\n')
    .filter((line) => !line.startsWith('[附件] '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const fallback = firstUser
    ? `${firstUser.slice(0, 30)}${firstUser.length > 30 ? '…' : ''}`
    : preview
      ? `${preview.slice(0, 30)}${preview.length > 30 ? '…' : ''}`
      : '未命名会话';
  const tokens = readSessionTokens(path);
  return {
    path,
    ...(id ? { id } : {}),
    name: name ?? fallback,
    createdAt,
    ...(typeof updatedAt === 'number' ? { updatedAt } : {}),
    preview,
    ...(tokens.input || tokens.output ? { tokens } : {}),
    messageCount,
  };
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
