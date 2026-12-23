/**
 * LLM HTTP Trace 采集：通过 pi 扩展事件捕获每一次 provider 调用的原始
 * 请求体 / 请求头 / 响应状态与响应头 / 原始流事件，按调用聚合后追加写入
 * 会话侧车文件（traces/<sessionId>.http.jsonl），供 Trace 页面查看。
 *
 * 只做旁路记录：任何写入失败都静默忽略，不能影响正常对话。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { TraceHttpExchange } from '../../../../shared/types.ts';
import { redactTraceHeaders, sanitizeValue } from './session-trace.ts';

/** 单次调用最多保留的原始流事件数。 */
const MAX_STREAM_EVENTS = 4000;

type Draft = {
  id: string;
  timestamp: number;
  provider?: string;
  api?: string;
  model?: string;
  baseUrl?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: unknown;
  status?: number;
  responseHeaders?: Record<string, string>;
  stream: unknown[];
  streamTruncated: boolean;
  responseText: string;
  responseId?: string;
  stopReason?: string;
  error?: string;
};

function redactHeaders(
  headers: Record<string, string | null>,
): Record<string, string> {
  const present: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== null) present[key] = value;
  }
  return redactTraceHeaders(present);
}

/** 从 provider 原生流事件里提取响应 id、文本与错误，方便检索和摘要。 */
function absorbStreamEvent(draft: Draft, data: unknown): void {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const event = data as Record<string, unknown>;
  const type = typeof event.type === 'string' ? event.type : '';

  // Anthropic / Responses：message_start / response.created
  const started =
    event.message && typeof event.message === 'object'
      ? (event.message as Record<string, unknown>)
      : event.response && typeof event.response === 'object'
        ? (event.response as Record<string, unknown>)
        : null;
  if (started) {
    if (!draft.responseId && typeof started.id === 'string' && started.id) {
      draft.responseId = started.id;
    }
    if (!draft.model && typeof started.model === 'string' && started.model) {
      draft.model = started.model;
    }
  }
  if (!draft.responseId && typeof event.id === 'string' && event.id) {
    draft.responseId = event.id;
  }

  // Anthropic content_block_delta
  if (type === 'content_block_delta') {
    const delta =
      event.delta && typeof event.delta === 'object'
        ? (event.delta as Record<string, unknown>)
        : null;
    if (typeof delta?.text === 'string') draft.responseText += delta.text;
    else if (typeof delta?.thinking === 'string') {
      draft.responseText += delta.thinking;
    }
  } else if (type === 'message_delta') {
    const delta =
      event.delta && typeof event.delta === 'object'
        ? (event.delta as Record<string, unknown>)
        : null;
    if (typeof delta?.stop_reason === 'string' && delta.stop_reason) {
      draft.stopReason = delta.stop_reason;
    }
  } else if (type === 'response.output_text.delta') {
    if (typeof event.delta === 'string') draft.responseText += event.delta;
  } else if (
    type === 'response.reasoning_summary_text.delta' ||
    type === 'response.reasoning_text.delta'
  ) {
    if (typeof event.delta === 'string') draft.responseText += event.delta;
  } else if (type === 'response.completed' || type === 'response.done') {
    const response =
      event.response && typeof event.response === 'object'
        ? (event.response as Record<string, unknown>)
        : null;
    if (typeof response?.id === 'string' && response.id) {
      draft.responseId = response.id;
    }
    if (typeof response?.stop_reason === 'string' && response.stop_reason) {
      draft.stopReason = response.stop_reason;
    }
  } else if (type === 'response.failed' || type === 'response.incomplete') {
    const response =
      event.response && typeof event.response === 'object'
        ? (event.response as Record<string, unknown>)
        : null;
    if (typeof response?.id === 'string' && response.id) {
      draft.responseId = response.id;
    }
    const error =
      response?.error && typeof response.error === 'object'
        ? (response.error as Record<string, unknown>)
        : null;
    if (typeof error?.message === 'string') draft.error = error.message;
  } else if (type === 'error' || event.error) {
    const error =
      event.error && typeof event.error === 'object'
        ? (event.error as Record<string, unknown>)
        : null;
    if (typeof error?.message === 'string') draft.error = error.message;
    else if (typeof event.message === 'string') draft.error = event.message;
  }

  // OpenAI Chat Completions chunk
  if (Array.isArray(event.choices)) {
    for (const choice of event.choices) {
      if (!choice || typeof choice !== 'object') continue;
      const record = choice as Record<string, unknown>;
      const delta =
        record.delta && typeof record.delta === 'object'
          ? (record.delta as Record<string, unknown>)
          : null;
      if (typeof delta?.content === 'string') {
        draft.responseText += delta.content;
      }
      if (typeof delta?.reasoning_content === 'string') {
        draft.responseText += delta.reasoning_content;
      } else if (typeof delta?.reasoning === 'string') {
        draft.responseText += delta.reasoning;
      }
      if (typeof record.finish_reason === 'string' && record.finish_reason) {
        draft.stopReason = record.finish_reason;
      }
    }
  }
  if (
    typeof event.error === 'object' &&
    event.error &&
    typeof (event.error as Record<string, unknown>).message === 'string'
  ) {
    draft.error = (event.error as Record<string, unknown>).message as string;
  }
}

/**
 * 创建 HTTP Trace 扩展。
 * @param file 侧车文件路径 getter（会话文件确定后返回对应 traces/<sessionId>.http.jsonl）。
 */
export function createHttpTraceExtension(file: () => string): InlineExtension {
  return (pi) => {
    let current: Draft | null = null;
    let seq = 0;

    const start = (): Draft => {
      current = {
        id: `${Date.now().toString(36)}-${++seq}`,
        timestamp: Date.now(),
        stream: [],
        streamTruncated: false,
        responseText: '',
      };
      return current;
    };

    const applyContext = (
      draft: Draft,
      model:
        | {
            provider?: string;
            api?: string;
            id?: string;
            name?: string;
            baseUrl?: string;
          }
        | undefined,
    ): void => {
      if (!model) return;
      if (!draft.provider && model.provider) draft.provider = model.provider;
      if (!draft.api && model.api) draft.api = model.api;
      if (!draft.model) draft.model = model.id || model.name;
      if (!draft.baseUrl && model.baseUrl) draft.baseUrl = model.baseUrl;
    };

    const flush = (): void => {
      const draft = current;
      current = null;
      if (!draft) return;
      const record: TraceHttpExchange = {
        id: draft.id,
        timestamp: draft.timestamp,
        durationMs: Math.max(0, Date.now() - draft.timestamp),
        ...(draft.provider ? { provider: draft.provider } : {}),
        ...(draft.api ? { api: draft.api } : {}),
        ...(draft.model ? { model: draft.model } : {}),
        ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
        ...(draft.requestHeaders
          ? { requestHeaders: draft.requestHeaders }
          : {}),
        ...(draft.requestBody !== undefined
          ? { requestBody: draft.requestBody }
          : {}),
        ...(draft.status !== undefined ? { status: draft.status } : {}),
        ...(draft.responseHeaders
          ? { responseHeaders: draft.responseHeaders }
          : {}),
        stream: draft.stream,
        ...(draft.streamTruncated ? { streamTruncated: true } : {}),
        ...(draft.responseText ? { responseText: draft.responseText } : {}),
        ...(draft.responseId ? { responseId: draft.responseId } : {}),
        ...(draft.stopReason ? { stopReason: draft.stopReason } : {}),
        ...(draft.error ? { error: draft.error } : {}),
      };
      try {
        const target = file();
        mkdirSync(dirname(target), { recursive: true });
        appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf-8');
      } catch {
        // 旁路记录失败不影响对话
      }
    };

    pi.on('before_provider_headers', (event, ctx) => {
      // 上一次调用已带上请求体仍在进行：说明是新的重试/调用，先落盘。
      if (current?.requestBody !== undefined) flush();
      const draft = current ?? start();
      draft.requestHeaders = redactHeaders(event.headers);
      applyContext(draft, ctx.model);
    });

    pi.on('before_provider_request', (event, ctx) => {
      if (current?.requestBody !== undefined) flush();
      const draft = current ?? start();
      draft.requestBody = sanitizeValue(event.payload);
      applyContext(draft, ctx.model);
    });

    pi.on('after_provider_response', (event, ctx) => {
      const draft = current ?? start();
      draft.status = event.status;
      draft.responseHeaders = redactHeaders(event.headers);
      applyContext(draft, ctx.model);
    });

    pi.on('provider_stream_event', (event) => {
      const draft = current ?? start();
      if (!draft.provider) draft.provider = event.provider;
      if (!draft.api) draft.api = event.api;
      if (!draft.model) draft.model = event.model;
      const data = sanitizeValue(event.data);
      absorbStreamEvent(draft, data);
      if (draft.stream.length < MAX_STREAM_EVENTS) {
        draft.stream.push(data);
      } else if (!draft.streamTruncated) {
        draft.streamTruncated = true;
      }
    });

    pi.on('message_end', (event) => {
      const message = event.message as
        | { role?: string; stopReason?: string; errorMessage?: string }
        | undefined;
      if (message?.role !== 'assistant' || !current) return;
      if (typeof message.stopReason === 'string') {
        current.stopReason = message.stopReason;
      }
      if (typeof message.errorMessage === 'string' && message.errorMessage) {
        current.error = message.errorMessage;
      }
      flush();
    });

    pi.on('agent_end', () => flush());
    pi.on('session_shutdown', () => flush());
  };
}
