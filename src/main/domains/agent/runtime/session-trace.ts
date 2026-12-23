/**
 * 会话 Trace 解析：把原始 JSONL 平铺成可检索、可画图的事件条目。
 *
 * 只读、无状态：每条 JSONL 对应一个 TraceEntry，父子关系来自 parentId；
 * base64 图片替换为占位文本，其余字段保留以便在窗口里查看原始 JSON。
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type {
  SessionTrace,
  TraceEntry,
  TraceHttpContentBlock,
  TraceHttpExchange,
  TraceHttpFinalResponse,
  TraceJsonlLine,
  TraceStats,
  TraceUsage,
} from '../../../../shared/types.ts';

type JsonlEntry = Record<string, unknown>;
type JsonlMessage = Record<string, unknown>;
type ContentBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  data?: string;
  mimeType?: string;
};

type EntryDescription = {
  label: string;
  summary: string;
  model?: string;
  provider?: string;
  stopReason?: string;
  toolName?: string;
  toolCallId?: string;
  toolCallIds?: string[];
  isError?: boolean;
  durationMs?: number;
  usage?: TraceUsage;
  /** assistant 消息里的工具调用数（统计用）。 */
  toolCallCount: number;
};

const EMPTY_USAGE = (): TraceUsage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 0,
  cost: 0,
});

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseUsage(value: unknown): TraceUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const raw = value as Record<string, unknown>;
  const input = finiteNumber(raw.input);
  const output = finiteNumber(raw.output);
  const cacheRead = finiteNumber(raw.cacheRead);
  const cacheWrite = finiteNumber(raw.cacheWrite);
  const reasoning = finiteNumber(raw.reasoning);
  const costRaw = raw.cost;
  let cost = 0;
  if (typeof costRaw === 'number') {
    cost = finiteNumber(costRaw);
  } else if (
    costRaw &&
    typeof costRaw === 'object' &&
    !Array.isArray(costRaw)
  ) {
    const costObject = costRaw as Record<string, unknown>;
    cost =
      finiteNumber(costObject.total) ||
      finiteNumber(costObject.input) +
        finiteNumber(costObject.output) +
        finiteNumber(costObject.cacheRead) +
        finiteNumber(costObject.cacheWrite);
  }
  const totalTokens = finiteNumber(raw.totalTokens) || input + output;
  if (
    !input &&
    !output &&
    !cacheRead &&
    !cacheWrite &&
    !reasoning &&
    !totalTokens &&
    !cost
  ) {
    return;
  }
  return { input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost };
}

function addUsage(total: TraceUsage, usage: TraceUsage): void {
  total.input += usage.input;
  total.output += usage.output;
  total.cacheRead += usage.cacheRead;
  total.cacheWrite += usage.cacheWrite;
  total.reasoning += usage.reasoning;
  total.totalTokens += usage.totalTokens;
  total.cost += usage.cost;
}

export function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const image = record.type === 'image';
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (image && key === 'data' && typeof item === 'string') {
      out[key] = `[image base64 omitted: ${item.length} chars]`;
    } else {
      out[key] = sanitizeValue(item);
    }
  }
  return out;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function contentBlocks(msg: JsonlMessage): ContentBlock[] {
  const content = msg.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const blocks: ContentBlock[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      blocks.push({ type: 'text', text: item });
    } else if (item && typeof item === 'object') {
      blocks.push(item as ContentBlock);
    }
  }
  return blocks;
}

function textBlocks(blocks: ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => (block.text as string).trim())
    .filter(Boolean)
    .join('\n');
}

function clip(text: string, max = 120): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function describeMessage(msg: JsonlMessage): EntryDescription {
  const role = typeof msg.role === 'string' ? msg.role : 'message';
  const blocks = contentBlocks(msg);
  const text = textBlocks(blocks);

  if (role === 'assistant') {
    const toolCalls = blocks.filter(
      (block) => block.type === 'toolCall' || block.type === 'tool_use',
    );
    const toolCallIds = toolCalls
      .map((block) => (typeof block.id === 'string' ? block.id : ''))
      .filter(Boolean);
    const toolNames = toolCalls.map((block) =>
      typeof block.name === 'string' && block.name ? block.name : 'tool',
    );
    const thinking = blocks
      .filter(
        (block) =>
          block.type === 'thinking' && typeof block.thinking === 'string',
      )
      .map((block) => (block.thinking as string).trim())
      .filter(Boolean)
      .join(' ');
    const summary = text
      ? clip(text)
      : toolNames.length
        ? clip(`调用 ${toolNames.join('、')}`)
        : thinking
          ? clip(`思考：${thinking}`)
          : '（空消息）';
    const model =
      typeof msg.model === 'string' && msg.model
        ? msg.model
        : typeof msg.modelId === 'string' && msg.modelId
          ? msg.modelId
          : undefined;
    const provider =
      typeof msg.provider === 'string' && msg.provider
        ? msg.provider
        : undefined;
    const stopReason =
      typeof msg.stopReason === 'string' && msg.stopReason
        ? msg.stopReason
        : undefined;
    const durationMs =
      typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs)
        ? msg.durationMs
        : undefined;
    const usage = parseUsage(msg.usage);
    return {
      label: '助手',
      summary,
      toolCallCount: toolCalls.length,
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(toolCallIds.length ? { toolCallIds } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  if (role === 'toolResult' || role === 'tool') {
    const toolName =
      typeof msg.toolName === 'string' && msg.toolName
        ? msg.toolName
        : undefined;
    const toolCallId =
      typeof msg.toolCallId === 'string' && msg.toolCallId
        ? msg.toolCallId
        : undefined;
    const isError = msg.isError === true;
    const durationMs =
      typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs)
        ? msg.durationMs
        : undefined;
    const images = blocks.filter((block) => block.type === 'image').length;
    const summary = text
      ? clip(text)
      : images
        ? `[图片 ×${images}]`
        : msg.details !== undefined
          ? clip(safeJson(msg.details))
          : '（空结果）';
    return {
      label: '工具结果',
      summary,
      toolCallCount: 0,
      ...(toolName ? { toolName } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(isError ? { isError } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  if (role === 'system') {
    const sections = Array.isArray(msg.sections) ? msg.sections : [];
    const sectionText = sections
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const textValue = (item as Record<string, unknown>).text;
          if (typeof textValue === 'string') return textValue;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
    const summary = text
      ? clip(text)
      : sectionText
        ? clip(sectionText)
        : '系统消息';
    return { label: '系统', summary, toolCallCount: 0 };
  }

  if (role === 'user') {
    const images = blocks.filter((block) => block.type === 'image').length;
    const summary = text
      ? clip(text)
      : images
        ? `[图片 ×${images}]`
        : '（空消息）';
    return { label: '用户', summary, toolCallCount: 0 };
  }

  return {
    label: role,
    summary: text ? clip(text) : '（空消息）',
    toolCallCount: 0,
  };
}

function describeEvent(entry: JsonlEntry, type: string): EntryDescription {
  if (type === 'session') {
    const cwd = typeof entry.cwd === 'string' ? entry.cwd : '';
    const version =
      entry.version !== undefined && entry.version !== null
        ? `v${String(entry.version)}`
        : '';
    return {
      label: '会话头',
      summary: clip([cwd, version].filter(Boolean).join(' · ') || '会话元数据'),
      toolCallCount: 0,
    };
  }
  if (type === 'model_change') {
    const provider = typeof entry.provider === 'string' ? entry.provider : '';
    const modelId = typeof entry.modelId === 'string' ? entry.modelId : '';
    return {
      label: '模型切换',
      summary: clip(
        [provider, modelId].filter(Boolean).join(' / ') || '切换模型',
      ),
      toolCallCount: 0,
      ...(provider ? { provider } : {}),
      ...(modelId ? { model: modelId } : {}),
    };
  }
  if (type === 'thinking_level_change') {
    const level =
      typeof entry.thinkingLevel === 'string' ? entry.thinkingLevel : '';
    return {
      label: '思考级别',
      summary: clip(level ? `思考级别：${level}` : '调整思考级别'),
      toolCallCount: 0,
    };
  }
  if (type === 'session_info') {
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    return {
      label: '会话信息',
      summary: name ? `命名为「${clip(name, 80)}」` : '清除会话名称',
      toolCallCount: 0,
    };
  }
  if (type === 'compaction') {
    const summaryText =
      typeof entry.summary === 'string' ? clip(entry.summary, 100) : '';
    const tokensBefore = finiteNumber(entry.tokensBefore);
    const usage = parseUsage(entry.usage);
    return {
      label: '上下文压缩',
      summary: clip(
        [tokensBefore ? `压缩前 ${tokensBefore} tokens` : '', summaryText]
          .filter(Boolean)
          .join(' · ') || '上下文压缩',
      ),
      toolCallCount: 0,
      ...(usage ? { usage } : {}),
    };
  }
  if (type === 'branch_summary') {
    const summaryText =
      typeof entry.summary === 'string' ? clip(entry.summary, 100) : '';
    const fromId = typeof entry.fromId === 'string' ? entry.fromId : '';
    const usage = parseUsage(entry.usage);
    return {
      label: '分支摘要',
      summary: summaryText || (fromId ? `来自分支 ${fromId}` : '分支摘要'),
      toolCallCount: 0,
      ...(usage ? { usage } : {}),
    };
  }
  if (type === 'usage') {
    const provider = typeof entry.provider === 'string' ? entry.provider : '';
    const model = typeof entry.model === 'string' ? entry.model : '';
    const kind = typeof entry.kind === 'string' ? entry.kind : '';
    const note = typeof entry.note === 'string' ? entry.note : '';
    const usage = parseUsage(entry.usage);
    return {
      label: '用量记录',
      summary: clip(
        [provider, model, kind, note].filter(Boolean).join(' · ') || '用量记录',
      ),
      toolCallCount: 0,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
    };
  }
  if (type === 'custom') {
    const customType =
      typeof entry.customType === 'string' ? entry.customType : '';
    const dataText =
      entry.data !== undefined ? clip(safeJson(entry.data), 100) : '';
    return {
      label: '自定义条目',
      summary: clip(
        [customType, dataText].filter(Boolean).join(' · ') || '自定义条目',
      ),
      toolCallCount: 0,
    };
  }
  if (type === 'custom_message') {
    const customType =
      typeof entry.customType === 'string' ? entry.customType : '';
    const text = textBlocks(contentBlocks(entry));
    return {
      label: '自定义消息',
      summary: clip(
        [customType, text ? clip(text) : ''].filter(Boolean).join(' · ') ||
          '自定义消息',
      ),
      toolCallCount: 0,
    };
  }
  if (type === 'context_edit') {
    const targetId = typeof entry.targetId === 'string' ? entry.targetId : '';
    const replacement =
      entry.replacement && typeof entry.replacement === 'object';
    return {
      label: '上下文编辑',
      summary: clip(
        `${targetId || '上下文'} · ${replacement ? '替换内容' : '移出上下文'}`,
      ),
      toolCallCount: 0,
    };
  }
  if (type === 'label') {
    const targetId = typeof entry.targetId === 'string' ? entry.targetId : '';
    const label =
      typeof entry.label === 'string' && entry.label ? entry.label : '';
    return {
      label: '标记',
      summary: clip(`${targetId || '条目'} → ${label || '清除标记'}`),
      toolCallCount: 0,
    };
  }
  return { label: type, summary: type, toolCallCount: 0 };
}

function resolveTitle(entries: JsonlEntry[], fallbackName?: string): string {
  if (fallbackName && fallbackName.trim()) return fallbackName.trim();
  let name = '';
  for (const entry of entries) {
    if (
      entry.type === 'session_info' &&
      typeof entry.name === 'string' &&
      entry.name.trim()
    ) {
      name = entry.name.trim();
    }
  }
  if (name) return name;
  for (const entry of entries) {
    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message as JsonlMessage;
    if (msg.role !== 'user') continue;
    const text = textBlocks(contentBlocks(msg));
    if (text) return clip(text, 30);
  }
  return '未命名会话';
}

const SENSITIVE_HEADER =
  /authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|x-api-key|access[-_]?token|refresh[-_]?token|secret|password/i;

/** 请求 / 响应头脱敏：凭证类字段统一替换为占位。 */
export function redactTraceHeaders(
  headers: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== 'string') continue;
    out[key] = SENSITIVE_HEADER.test(key) ? '[redacted]' : value;
  }
  return out;
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mapOpenAiResponsesOutput(output: unknown): TraceHttpContentBlock[] {
  if (!Array.isArray(output)) return [];
  const blocks: TraceHttpContentBlock[] = [];
  for (const item of output) {
    if (!isRecord(item)) continue;
    const itemType = typeof item.type === 'string' ? item.type : '';
    if (itemType === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!isRecord(part)) continue;
        if (typeof part.text === 'string') {
          blocks.push({ type: 'text', text: part.text });
        }
      }
    } else if (itemType === 'reasoning') {
      const texts: string[] = [];
      for (const key of ['summary', 'content']) {
        const list = item[key];
        if (!Array.isArray(list)) continue;
        for (const part of list) {
          if (isRecord(part) && typeof part.text === 'string') {
            texts.push(part.text);
          }
        }
      }
      if (texts.length > 0) {
        blocks.push({ type: 'thinking', text: texts.join('\n') });
      }
    } else if (itemType === 'function_call') {
      const name = typeof item.name === 'string' ? item.name : 'tool';
      const args = typeof item.arguments === 'string' ? item.arguments : '';
      blocks.push({
        type: 'toolCall',
        name,
        input: args ? parseJsonOrText(args) : {},
      });
    }
  }
  return blocks;
}

/**
 * 从 provider 原生流事件还原最终响应（Anthropic / OpenAI Chat / OpenAI
 * Responses / Gemini），供 UI 直接展示，避免让人翻数百个增量事件。
 */
function buildFinalResponse(
  stream: unknown[],
  context: {
    responseId?: string;
    stopReason?: string;
    model?: string;
    error?: string;
    responseText?: string;
  },
): TraceHttpFinalResponse | undefined {
  type DraftBlock =
    | { type: 'text' | 'thinking'; text: string }
    | { type: 'toolCall'; name: string; raw: string; input?: unknown };

  // Anthropic Messages
  const anthBlocks = new Map<number, DraftBlock>();
  let anthSaw = false;
  let anthId = context.responseId;
  let anthModel = context.model;
  let anthStop = context.stopReason;
  let anthUsage: unknown;
  // OpenAI Chat Completions
  let chatSaw = false;
  let chatId: string | undefined;
  let chatModel: string | undefined;
  let chatStop: string | undefined;
  let chatReasoning = '';
  let chatText = '';
  const chatTools = new Map<number, { name: string; raw: string }>();
  // OpenAI Responses
  let respSaw = false;
  let respId: string | undefined;
  let respModel: string | undefined;
  let respStop: string | undefined;
  let respUsage: unknown;
  let respBlocks: TraceHttpContentBlock[] | null = null;
  let respText = '';
  const respTools = new Map<string, { name: string; raw: string }>();
  // Gemini
  let geminiSaw = false;
  let geminiStop: string | undefined;
  let geminiText = '';
  let geminiThinking = '';
  const geminiTools: TraceHttpContentBlock[] = [];

  for (const raw of stream) {
    if (!isRecord(raw)) continue;
    const event = raw;
    const type = typeof event.type === 'string' ? event.type : '';

    if (Array.isArray(event.choices)) {
      chatSaw = true;
      if (!chatId && typeof event.id === 'string') chatId = event.id;
      if (!chatModel && typeof event.model === 'string')
        chatModel = event.model;
      for (const choice of event.choices) {
        if (!isRecord(choice)) continue;
        const delta = isRecord(choice.delta) ? choice.delta : null;
        if (delta) {
          if (typeof delta.content === 'string') chatText += delta.content;
          if (typeof delta.reasoning_content === 'string') {
            chatReasoning += delta.reasoning_content;
          } else if (typeof delta.reasoning === 'string') {
            chatReasoning += delta.reasoning;
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tool of delta.tool_calls) {
              if (!isRecord(tool)) continue;
              const idx = typeof tool.index === 'number' ? tool.index : 0;
              const current = chatTools.get(idx) ?? { name: '', raw: '' };
              const fn = isRecord(tool.function) ? tool.function : null;
              if (fn) {
                if (typeof fn.name === 'string' && fn.name)
                  current.name = fn.name;
                if (typeof fn.arguments === 'string') {
                  current.raw += fn.arguments;
                }
              }
              chatTools.set(idx, current);
            }
          }
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
          chatStop = choice.finish_reason;
        }
      }
      continue;
    }

    if (Array.isArray(event.candidates)) {
      geminiSaw = true;
      for (const candidate of event.candidates) {
        if (!isRecord(candidate)) continue;
        if (
          typeof candidate.finishReason === 'string' &&
          candidate.finishReason
        ) {
          geminiStop = candidate.finishReason;
        }
        const content = isRecord(candidate.content) ? candidate.content : null;
        if (!content || !Array.isArray(content.parts)) continue;
        for (const part of content.parts) {
          if (!isRecord(part)) continue;
          if (typeof part.text === 'string') {
            if (part.thought === true) geminiThinking += part.text;
            else geminiText += part.text;
          }
          if (isRecord(part.functionCall)) {
            geminiTools.push({
              type: 'toolCall',
              name:
                typeof part.functionCall.name === 'string'
                  ? part.functionCall.name
                  : 'tool',
              input: part.functionCall.args ?? {},
            });
          }
        }
      }
      continue;
    }

    if (type.startsWith('response.')) {
      respSaw = true;
      const response = isRecord(event.response) ? event.response : null;
      if (response) {
        if (!respId && typeof response.id === 'string') respId = response.id;
        if (!respModel && typeof response.model === 'string') {
          respModel = response.model;
        }
        if (response.usage !== undefined) respUsage = response.usage;
        const details = isRecord(response.incomplete_details)
          ? response.incomplete_details
          : null;
        if (typeof response.status === 'string' && response.status) {
          respStop =
            typeof details?.reason === 'string'
              ? details.reason
              : response.status;
        }
        if (Array.isArray(response.output)) {
          const mapped = mapOpenAiResponsesOutput(response.output);
          if (mapped.length > 0) respBlocks = mapped;
        }
      }
      if (
        type === 'response.output_text.delta' &&
        typeof event.delta === 'string'
      ) {
        respText += event.delta;
      } else if (type === 'response.function_call_arguments.delta') {
        const key =
          typeof event.item_id === 'string'
            ? event.item_id
            : String(event.output_index ?? '0');
        const current = respTools.get(key) ?? { name: '', raw: '' };
        if (typeof event.delta === 'string') current.raw += event.delta;
        respTools.set(key, current);
      } else if (type === 'response.output_item.added') {
        const item = isRecord(event.item) ? event.item : null;
        if (item && item.type === 'function_call') {
          const key = typeof item.id === 'string' ? item.id : '0';
          const current = respTools.get(key) ?? { name: '', raw: '' };
          if (typeof item.name === 'string') current.name = item.name;
          respTools.set(key, current);
        }
      }
      continue;
    }

    if (
      type.startsWith('message_') ||
      type === 'content_block_start' ||
      type === 'content_block_delta' ||
      type === 'content_block_stop'
    ) {
      anthSaw = true;
      if (type === 'message_start' && isRecord(event.message)) {
        const message = event.message;
        if (typeof message.id === 'string') anthId = message.id;
        if (typeof message.model === 'string') anthModel = message.model;
        if (message.usage !== undefined) anthUsage = message.usage;
        if (typeof message.stop_reason === 'string') {
          anthStop = message.stop_reason;
        }
      } else if (type === 'message_delta') {
        if (
          isRecord(event.delta) &&
          typeof event.delta.stop_reason === 'string'
        ) {
          anthStop = event.delta.stop_reason;
        }
        if (event.usage !== undefined) anthUsage = event.usage;
      } else if (type === 'content_block_start') {
        const idx = typeof event.index === 'number' ? event.index : 0;
        const block = isRecord(event.content_block)
          ? event.content_block
          : null;
        if (block) {
          if (block.type === 'tool_use') {
            anthBlocks.set(idx, {
              type: 'toolCall',
              name: typeof block.name === 'string' ? block.name : 'tool',
              raw: '',
              input: block.input,
            });
          } else if (block.type === 'thinking') {
            anthBlocks.set(idx, {
              type: 'thinking',
              text: typeof block.thinking === 'string' ? block.thinking : '',
            });
          } else {
            anthBlocks.set(idx, {
              type: 'text',
              text: typeof block.text === 'string' ? block.text : '',
            });
          }
        }
      } else if (type === 'content_block_delta') {
        const idx = typeof event.index === 'number' ? event.index : 0;
        const delta = isRecord(event.delta) ? event.delta : null;
        const current = anthBlocks.get(idx);
        if (delta && current) {
          if (current.type === 'toolCall') {
            if (typeof delta.partial_json === 'string') {
              current.raw += delta.partial_json;
            }
          } else if (
            delta.type === 'thinking_delta' &&
            typeof delta.thinking === 'string'
          ) {
            current.text += delta.thinking;
          } else if (typeof delta.text === 'string') {
            current.text += delta.text;
          }
        }
      }
      continue;
    }
  }

  const finishTool = (tool: {
    name: string;
    raw: string;
  }): TraceHttpContentBlock => ({
    type: 'toolCall',
    name: tool.name || 'tool',
    input: tool.raw ? parseJsonOrText(tool.raw) : {},
  });

  let content: TraceHttpContentBlock[] = [];
  let responseId = context.responseId;
  let model = context.model;
  let stopReason = context.stopReason;
  let usage: unknown;

  if (anthSaw) {
    responseId = anthId ?? responseId;
    model = anthModel ?? model;
    stopReason = anthStop ?? stopReason;
    usage = anthUsage;
    content = [...anthBlocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) =>
        block.type === 'toolCall'
          ? {
              type: 'toolCall' as const,
              name: block.name,
              input:
                block.raw !== ''
                  ? parseJsonOrText(block.raw)
                  : (block.input ?? {}),
            }
          : { type: block.type, text: block.text },
      );
  } else if (respSaw) {
    responseId = respId ?? responseId;
    model = respModel ?? model;
    stopReason = respStop ?? stopReason;
    usage = respUsage;
    if (respBlocks && respBlocks.length > 0) {
      content = respBlocks;
    } else {
      if (respText) content.push({ type: 'text', text: respText });
      content.push(...[...respTools.values()].map(finishTool));
    }
  } else if (chatSaw) {
    responseId = chatId ?? responseId;
    model = chatModel ?? model;
    stopReason = chatStop ?? stopReason;
    if (chatReasoning) content.push({ type: 'thinking', text: chatReasoning });
    if (chatText) content.push({ type: 'text', text: chatText });
    content.push(
      ...[...chatTools.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, tool]) => finishTool(tool)),
    );
  } else if (geminiSaw) {
    stopReason = geminiStop ?? stopReason;
    if (geminiThinking)
      content.push({ type: 'thinking', text: geminiThinking });
    if (geminiText) content.push({ type: 'text', text: geminiText });
    content.push(...geminiTools);
  }

  if (content.length === 0 && context.responseText) {
    content = [{ type: 'text', text: context.responseText }];
  }
  if (
    content.length === 0 &&
    !responseId &&
    !stopReason &&
    !context.error &&
    !context.responseText
  ) {
    return undefined;
  }
  return {
    ...(responseId ? { responseId } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(model ? { model } : {}),
    content,
    ...(usage !== undefined ? { usage } : {}),
    ...(context.error ? { error: context.error } : {}),
  };
}

function assembleAnthropicMessage(
  stream: unknown[],
): Record<string, unknown> | null {
  let message: Record<string, unknown> | null = null;
  const blocks = new Map<
    number,
    {
      block: Record<string, unknown>;
      partial: string;
    }
  >();
  for (const raw of stream) {
    if (!isRecord(raw)) continue;
    const type = typeof raw.type === 'string' ? raw.type : '';
    if (type === 'message_start' && isRecord(raw.message)) {
      const source = raw.message;
      message = {
        id: source.id,
        type: source.type ?? 'message',
        role: source.role ?? 'assistant',
        model: source.model,
        content: [],
        stop_reason: source.stop_reason ?? null,
        stop_sequence: source.stop_sequence ?? null,
        usage: source.usage,
      };
    } else if (type === 'content_block_start' && isRecord(raw.content_block)) {
      const idx = typeof raw.index === 'number' ? raw.index : blocks.size;
      blocks.set(idx, { block: { ...raw.content_block }, partial: '' });
    } else if (type === 'content_block_delta' && isRecord(raw.delta)) {
      const idx = typeof raw.index === 'number' ? raw.index : 0;
      const entry = blocks.get(idx);
      if (!entry) continue;
      const delta = raw.delta;
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        entry.block.text =
          (typeof entry.block.text === 'string' ? entry.block.text : '') +
          delta.text;
      } else if (
        delta.type === 'thinking_delta' &&
        typeof delta.thinking === 'string'
      ) {
        entry.block.thinking =
          (typeof entry.block.thinking === 'string'
            ? entry.block.thinking
            : '') + delta.thinking;
      } else if (
        delta.type === 'signature_delta' &&
        typeof delta.signature === 'string'
      ) {
        entry.block.signature =
          (typeof entry.block.signature === 'string'
            ? entry.block.signature
            : '') + delta.signature;
      } else if (
        delta.type === 'input_json_delta' &&
        typeof delta.partial_json === 'string'
      ) {
        entry.partial += delta.partial_json;
      }
    } else if (type === 'message_delta') {
      if (message) {
        if (isRecord(raw.delta)) {
          if (typeof raw.delta.stop_reason === 'string') {
            message.stop_reason = raw.delta.stop_reason;
          }
          if (typeof raw.delta.stop_sequence === 'string') {
            message.stop_sequence = raw.delta.stop_sequence;
          }
        }
        if (isRecord(raw.usage)) {
          message.usage = {
            ...(isRecord(message.usage) ? message.usage : {}),
            ...raw.usage,
          };
        }
      }
    }
  }
  if (!message) return null;
  const content = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => {
      const block = entry.block;
      if (block.type === 'tool_use' && entry.partial) {
        block.input = parseJsonOrText(entry.partial);
      }
      return block;
    });
  message.content = content;
  return message;
}

function assembleOpenAiChatCompletion(
  stream: unknown[],
): Record<string, unknown> | null {
  let saw = false;
  const top: Record<string, unknown> = { object: 'chat.completion' };
  type ChatChoice = {
    index: number;
    message: Record<string, unknown>;
    finishReason: string | null;
    logprobs: unknown;
  };
  const choices = new Map<number, ChatChoice>();
  for (const raw of stream) {
    if (!isRecord(raw) || !Array.isArray(raw.choices)) continue;
    saw = true;
    for (const key of [
      'id',
      'created',
      'model',
      'system_fingerprint',
      'service_tier',
    ]) {
      if (raw[key] !== undefined && top[key] === undefined) top[key] = raw[key];
    }
    if (raw.usage !== undefined) top.usage = raw.usage;
    for (const choice of raw.choices) {
      if (!isRecord(choice)) continue;
      const index = typeof choice.index === 'number' ? choice.index : 0;
      let target = choices.get(index);
      if (!target) {
        target = {
          index,
          message: { role: 'assistant' },
          finishReason: null,
          logprobs: null,
        };
        choices.set(index, target);
      }
      if (choice.logprobs !== undefined && choice.logprobs !== null) {
        target.logprobs = choice.logprobs;
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        target.finishReason = choice.finish_reason;
      }
      const delta = isRecord(choice.delta) ? choice.delta : null;
      if (!delta) continue;
      for (const [key, value] of Object.entries(delta)) {
        if (value === null || value === undefined) continue;
        if (key === 'role') {
          target.message.role = value;
        } else if (key === 'tool_calls' && Array.isArray(value)) {
          const calls = Array.isArray(target.message.tool_calls)
            ? (target.message.tool_calls as Record<string, unknown>[])
            : [];
          for (const partial of value) {
            if (!isRecord(partial)) continue;
            const toolIndex =
              typeof partial.index === 'number' ? partial.index : calls.length;
            let call = calls[toolIndex];
            if (!call) {
              call = {
                type: 'function',
                function: { name: '', arguments: '' },
              };
              calls[toolIndex] = call;
            }
            if (typeof partial.id === 'string') call.id = partial.id;
            if (typeof partial.type === 'string') call.type = partial.type;
            if (isRecord(partial.function)) {
              const fn = call.function as Record<string, unknown>;
              if (typeof partial.function.name === 'string') {
                fn.name = `${typeof fn.name === 'string' ? fn.name : ''}${partial.function.name}`;
              }
              if (typeof partial.function.arguments === 'string') {
                fn.arguments = `${typeof fn.arguments === 'string' ? fn.arguments : ''}${partial.function.arguments}`;
              }
            }
          }
          target.message.tool_calls = calls;
        } else if (typeof value === 'string') {
          const previous =
            typeof target.message[key] === 'string'
              ? (target.message[key] as string)
              : '';
          target.message[key] = previous + value;
        } else if (Array.isArray(value)) {
          const previous = Array.isArray(target.message[key])
            ? (target.message[key] as unknown[])
            : [];
          target.message[key] = [...previous, ...value];
        } else if (target.message[key] === undefined) {
          target.message[key] = value;
        }
      }
    }
  }
  if (!saw) return null;
  const outputChoices = [...choices.values()]
    .sort((a, b) => a.index - b.index)
    .map((choice) => {
      if (choice.message.tool_calls && choice.message.content === undefined) {
        choice.message.content = null;
      }
      return {
        index: choice.index,
        message: choice.message,
        logprobs: choice.logprobs,
        finish_reason: choice.finishReason,
      };
    });
  return { ...top, choices: outputChoices };
}

function assembleOpenAiResponse(
  stream: unknown[],
): Record<string, unknown> | null {
  let saw = false;
  let full: Record<string, unknown> | null = null;
  let id: string | undefined;
  let model: string | undefined;
  let status: string | undefined;
  let usage: unknown;
  const items = new Map<
    string,
    {
      outputIndex: number;
      item: Record<string, unknown>;
      text: string;
      args: string;
    }
  >();
  for (const raw of stream) {
    if (!isRecord(raw)) continue;
    const type = typeof raw.type === 'string' ? raw.type : '';
    if (!type.startsWith('response.')) continue;
    saw = true;
    if (isRecord(raw.response)) {
      const response = raw.response;
      if (typeof response.id === 'string') id = response.id;
      if (typeof response.model === 'string') model = response.model;
      if (typeof response.status === 'string') status = response.status;
      if (response.usage !== undefined) usage = response.usage;
      if (
        type === 'response.completed' ||
        type === 'response.done' ||
        type === 'response.failed' ||
        type === 'response.incomplete' ||
        Array.isArray(response.output)
      ) {
        full = response;
      }
    }
    const key =
      typeof raw.item_id === 'string'
        ? raw.item_id
        : String(raw.output_index ?? '0');
    const outputIndex =
      typeof raw.output_index === 'number' ? raw.output_index : 0;
    if (type === 'response.output_item.added' && isRecord(raw.item)) {
      items.set(key, {
        outputIndex,
        item: { ...raw.item },
        text: '',
        args: '',
      });
    } else if (type === 'response.output_item.done' && isRecord(raw.item)) {
      items.set(key, {
        outputIndex,
        item: { ...raw.item },
        text: '',
        args: '',
      });
    } else if (
      type === 'response.output_text.delta' &&
      typeof raw.delta === 'string'
    ) {
      const entry = items.get(key) ?? {
        outputIndex,
        item: {},
        text: '',
        args: '',
      };
      entry.text += raw.delta;
      items.set(key, entry);
    } else if (
      type === 'response.function_call_arguments.delta' &&
      typeof raw.delta === 'string'
    ) {
      const entry = items.get(key) ?? {
        outputIndex,
        item: {},
        text: '',
        args: '',
      };
      entry.args += raw.delta;
      items.set(key, entry);
    }
  }
  if (!saw) return null;
  if (full) return full;
  const output = [...items.values()]
    .sort((a, b) => a.outputIndex - b.outputIndex)
    .map((entry) => {
      const item = entry.item;
      if (typeof item.type !== 'string' && entry.text) {
        return {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: entry.text }],
        };
      }
      if (item.type === 'function_call' && entry.args) {
        item.arguments = `${typeof item.arguments === 'string' ? item.arguments : ''}${entry.args}`;
      }
      if (item.type === 'message' && entry.text) {
        item.content = [{ type: 'output_text', text: entry.text }];
      }
      return item;
    });
  return {
    ...(id ? { id } : {}),
    object: 'response',
    ...(model ? { model } : {}),
    ...(status ? { status } : {}),
    ...(usage !== undefined ? { usage } : {}),
    output,
  };
}

function assembleGeminiResponse(
  stream: unknown[],
): Record<string, unknown> | null {
  let saw = false;
  const top: Record<string, unknown> = {};
  const candidates = new Map<number, Record<string, unknown>>();
  for (const raw of stream) {
    if (!isRecord(raw) || !Array.isArray(raw.candidates)) continue;
    saw = true;
    for (const key of [
      'usageMetadata',
      'modelVersion',
      'responseId',
      'promptFeedback',
    ]) {
      if (raw[key] !== undefined) top[key] = raw[key];
    }
    for (const candidate of raw.candidates) {
      if (!isRecord(candidate)) continue;
      const index = typeof candidate.index === 'number' ? candidate.index : 0;
      let target = candidates.get(index);
      if (!target) {
        target = { content: { role: 'model', parts: [] } };
        candidates.set(index, target);
      }
      for (const [key, value] of Object.entries(candidate)) {
        if (key === 'content' || value === undefined || value === null)
          continue;
        target[key] = value;
      }
      const content = isRecord(candidate.content) ? candidate.content : null;
      if (!content || !Array.isArray(content.parts)) continue;
      if (typeof content.role === 'string') {
        (target.content as Record<string, unknown>).role = content.role;
      }
      const parts = (target.content as { parts: unknown[] }).parts;
      for (const part of content.parts) {
        if (!isRecord(part)) continue;
        if (typeof part.text === 'string') {
          const last = parts[parts.length - 1];
          if (
            isRecord(last) &&
            typeof last.text === 'string' &&
            (last.thought === true) === (part.thought === true)
          ) {
            last.text += part.text;
            continue;
          }
        }
        parts.push({ ...part });
      }
    }
  }
  if (!saw) return null;
  return {
    ...top,
    candidates: [...candidates.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, candidate]) => ({ index, ...candidate })),
  };
}

/** 把流式事件组装为完整的非流式响应 JSON 体（按 provider 协议识别）。 */
function assembleResponseBody(stream: unknown[]): unknown {
  if (stream.length === 0) return undefined;
  const anthropic = assembleAnthropicMessage(stream);
  if (anthropic) return anthropic;
  const responses = assembleOpenAiResponse(stream);
  if (responses) return responses;
  const chat = assembleOpenAiChatCompletion(stream);
  if (chat) return chat;
  const gemini = assembleGeminiResponse(stream);
  if (gemini) return gemini;
  return undefined;
}

/** 读取会话侧车的 LLM HTTP 记录；文件不存在或损坏行直接忽略。 */
function parseHttpExchanges(path: string): TraceHttpExchange[] {
  if (!existsSync(path)) return [];
  const byId = new Map<string, TraceHttpExchange>();
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const raw = value as Record<string, unknown>;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : null;
    if (!id) continue;
    const timestamp =
      typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)
        ? raw.timestamp
        : 0;
    const stream = Array.isArray(raw.stream)
      ? (sanitizeValue(raw.stream) as unknown[])
      : [];
    const record: TraceHttpExchange = {
      id,
      timestamp,
      durationMs:
        typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
          ? raw.durationMs
          : null,
      ...(typeof raw.provider === 'string' ? { provider: raw.provider } : {}),
      ...(typeof raw.api === 'string' ? { api: raw.api } : {}),
      ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
      ...(typeof raw.baseUrl === 'string' ? { baseUrl: raw.baseUrl } : {}),
      ...(raw.requestHeaders && typeof raw.requestHeaders === 'object'
        ? {
            requestHeaders: redactTraceHeaders(
              raw.requestHeaders as Record<string, unknown>,
            ),
          }
        : {}),
      ...(raw.requestBody !== undefined
        ? { requestBody: sanitizeValue(raw.requestBody) }
        : {}),
      ...(typeof raw.status === 'number' ? { status: raw.status } : {}),
      ...(raw.responseHeaders && typeof raw.responseHeaders === 'object'
        ? {
            responseHeaders: redactTraceHeaders(
              raw.responseHeaders as Record<string, unknown>,
            ),
          }
        : {}),
      stream,
      ...(raw.streamTruncated === true ? { streamTruncated: true } : {}),
      ...(typeof raw.responseText === 'string' && raw.responseText
        ? { responseText: raw.responseText }
        : {}),
      ...(typeof raw.responseId === 'string'
        ? { responseId: raw.responseId }
        : {}),
      ...(typeof raw.stopReason === 'string'
        ? { stopReason: raw.stopReason }
        : {}),
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    };
    if (!record.finalResponse) {
      const finalResponse = buildFinalResponse(record.stream, {
        responseId: record.responseId,
        stopReason: record.stopReason,
        model: record.model,
        error: record.error,
        responseText: record.responseText,
      });
      if (finalResponse) record.finalResponse = finalResponse;
    }
    if (record.responseBody === undefined) {
      const responseBody = assembleResponseBody(record.stream);
      if (responseBody !== undefined) record.responseBody = responseBody;
    }
    byId.set(id, record);
  }
  return [...byId.values()];
}

/** 会话 JSONL 文件 → Trace 快照。 */
/** 文件修订指纹：mtime 与大小任一变化都视为内容更新。 */
function fileRevision(path: string): string {
  try {
    const info = statSync(path);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return '';
  }
}

/** 只读文件头，取会话 header 的 id；失败时按文件名兜底。 */
function sessionIdOfFile(path: string): string {
  try {
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      const head = buffer.subarray(0, bytes).toString('utf-8');
      const newline = head.indexOf('\n');
      const firstLine = (newline === -1 ? head : head.slice(0, newline)).trim();
      if (firstLine) {
        const parsed = JSON.parse(firstLine) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if (
            record.type === 'session' &&
            typeof record.id === 'string' &&
            record.id
          ) {
            return record.id;
          }
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // 文件尚不存在或头部不可读：退回文件名。
  }
  return basename(path, '.jsonl');
}

/** 会话 Trace 当前修订（JSONL 与 HTTP 侧车文件的 mtime / size）。 */
export function traceRevision(path: string, tracesDir?: string): string {
  const sessionId = sessionIdOfFile(path);
  const httpFile = tracesDir
    ? join(tracesDir, `${sessionId}.http.jsonl`)
    : undefined;
  return `${fileRevision(path)}|${httpFile ? fileRevision(httpFile) : ''}`;
}

export function buildSessionTrace(
  path: string,
  fallbackName?: string,
  tracesDir?: string,
): SessionTrace {
  const lines = existsSync(path) ? readFileSync(path, 'utf-8').split('\n') : [];
  const parsed: JsonlEntry[] = [];
  const jsonl: TraceJsonlLine[] = [];
  let skippedLines = 0;
  lines.forEach((line, lineIndex) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const lineNumber = lineIndex + 1;
    const bytes = Buffer.byteLength(trimmed, 'utf-8');
    let value: unknown;
    try {
      value = JSON.parse(trimmed) as unknown;
    } catch {
      skippedLines++;
      jsonl.push({
        line: lineNumber,
        type: 'unknown',
        bytes,
        raw: trimmed,
        error: '不是合法的 JSON',
      });
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      skippedLines++;
      jsonl.push({
        line: lineNumber,
        type: 'unknown',
        bytes,
        raw: trimmed,
        error: '不是 JSON 对象',
      });
      return;
    }
    const entry = value as JsonlEntry;
    const entryIndex = parsed.length;
    parsed.push(entry);
    const type =
      typeof entry.type === 'string' && entry.type ? entry.type : 'unknown';
    const msg =
      type === 'message' &&
      entry.message &&
      typeof entry.message === 'object' &&
      !Array.isArray(entry.message)
        ? (entry.message as JsonlMessage)
        : undefined;
    const role =
      msg && typeof msg.role === 'string' && msg.role ? msg.role : undefined;
    const id = typeof entry.id === 'string' && entry.id ? entry.id : undefined;
    const parentId =
      typeof entry.parentId === 'string' && entry.parentId
        ? entry.parentId
        : undefined;
    jsonl.push({
      line: lineNumber,
      entryIndex,
      type,
      ...(role ? { role } : {}),
      ...(id ? { id } : {}),
      ...(parentId ? { parentId } : {}),
      bytes,
      raw: JSON.stringify(sanitizeValue(entry)) ?? trimmed,
    });
  });

  const header = parsed.find((entry) => entry.type === 'session');
  const sessionId =
    header && typeof header.id === 'string' && header.id
      ? header.id
      : basename(path, '.jsonl');
  const cwd = header && typeof header.cwd === 'string' ? header.cwd : '';
  const version =
    header && header.version !== undefined && header.version !== null
      ? String(header.version)
      : null;

  const stats: TraceStats = {
    entries: parsed.length,
    messages: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolResults: 0,
    systemMessages: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokens: EMPTY_USAGE(),
    durationMs: 0,
  };
  const entries: TraceEntry[] = [];
  let startedAt: number | null = null;
  let endedAt: number | null = null;
  let lastEntryId: string | null = null;
  let headerId: string | null = null;

  parsed.forEach((entry, index) => {
    const type =
      typeof entry.type === 'string' && entry.type ? entry.type : 'unknown';
    const id =
      typeof entry.id === 'string' && entry.id ? entry.id : `#${index}`;
    const parentId =
      typeof entry.parentId === 'string' && entry.parentId
        ? entry.parentId
        : null;
    const msg =
      type === 'message' &&
      entry.message &&
      typeof entry.message === 'object' &&
      !Array.isArray(entry.message)
        ? (entry.message as JsonlMessage)
        : undefined;
    const role =
      msg && typeof msg.role === 'string' && msg.role ? msg.role : undefined;
    const description = msg ? describeMessage(msg) : describeEvent(entry, type);
    const timestamp =
      parseTimestamp(entry.timestamp) ??
      (msg ? parseTimestamp(msg.timestamp) : null);
    const usage = description.usage;

    if (type === 'session') headerId = id;
    else lastEntryId = id;

    if (type === 'message') {
      stats.messages++;
      if (role === 'user') stats.userMessages++;
      else if (role === 'assistant') stats.assistantMessages++;
      else if (role === 'toolResult' || role === 'tool') stats.toolResults++;
      else if (role === 'system') stats.systemMessages++;
      stats.toolCalls += description.toolCallCount;
      if (description.isError) stats.toolErrors++;
      if (role === 'assistant' && usage) addUsage(stats.tokens, usage);
    }

    if (timestamp !== null) {
      startedAt =
        startedAt === null ? timestamp : Math.min(startedAt, timestamp);
      endedAt = endedAt === null ? timestamp : Math.max(endedAt, timestamp);
    }

    entries.push({
      index,
      id,
      parentId,
      type,
      ...(role ? { role } : {}),
      timestamp,
      label: description.label,
      summary: description.summary,
      ...(description.model ? { model: description.model } : {}),
      ...(description.provider ? { provider: description.provider } : {}),
      ...(description.stopReason ? { stopReason: description.stopReason } : {}),
      ...(description.toolName ? { toolName: description.toolName } : {}),
      ...(description.toolCallId ? { toolCallId: description.toolCallId } : {}),
      ...(description.toolCallIds && description.toolCallIds.length
        ? { toolCallIds: description.toolCallIds }
        : {}),
      ...(description.isError ? { isError: true } : {}),
      ...(description.durationMs !== undefined
        ? { durationMs: description.durationMs }
        : {}),
      ...(usage ? { usage } : {}),
      raw: sanitizeValue(entry) as Record<string, unknown>,
    });
  });

  stats.durationMs =
    startedAt !== null && endedAt !== null
      ? Math.max(0, endedAt - startedAt)
      : 0;

  const httpFile = tracesDir
    ? join(tracesDir, `${sessionId}.http.jsonl`)
    : undefined;
  return {
    sessionId,
    title: resolveTitle(parsed, fallbackName),
    cwd,
    version,
    startedAt,
    endedAt,
    durationMs: stats.durationMs,
    leafId: lastEntryId ?? headerId,
    entries,
    stats,
    skippedLines,
    jsonl,
    revision: `${fileRevision(path)}|${httpFile ? fileRevision(httpFile) : ''}`,
    http: httpFile ? parseHttpExchanges(httpFile) : [],
  };
}
