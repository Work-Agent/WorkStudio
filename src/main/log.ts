/**
 * 日志：类型来自 @work-studio/sdk，宿主只提供写入实现。
 *
 * 除了打到控制台，所有日志同时进一个有界的环形缓冲 `logBus`：
 * 日志窗（`work://studio/logs`）订阅 `shell/logs` 就能实时看到主进程发生了什么，
 * 不必去 DevTools 的 renderer 控制台里翻——那里看不到主进程。
 */

import type { Log } from '@work-studio/sdk';

export type { Log };

export type LogLevel = 'info' | 'warn' | 'error';

/** IPC 请求的结构化字段（日志窗按列展示）。 */
export interface LogIpcFields {
  op: string;
  origin: string;
  address: string;
  action: string;
  durationMs: number;
  outcome: 'ok' | 'error' | 'missing';
  exitCode?: number;
  error?: string;
  /** 请求入参（已脱敏、截断）。 */
  input?: string;
  /** 返回摘要（已脱敏、截断）。 */
  result?: string;
}

export interface LogRecord {
  seq: number;
  at: number;
  level: LogLevel;
  scope: string;
  message: string;
  /** IPC 请求的结构化字段。 */
  ipc?: LogIpcFields;
}

/** 缓冲上限：日志窗开得再久也不会把内存吃满。 */
const MAX_RECORDS = 1000;

export class LogBus {
  private records: LogRecord[] = [];
  private seq = 0;
  private readonly listeners = new Set<(record: LogRecord) => void>();

  push(record: Omit<LogRecord, 'seq' | 'at'>, at = Date.now()): void {
    this.seq += 1;
    const entry: LogRecord = { seq: this.seq, at, ...record };
    this.records.push(entry);
    if (this.records.length > MAX_RECORDS) {
      this.records = this.records.slice(this.records.length - MAX_RECORDS);
    }
    for (const listener of this.listeners) listener(entry);
  }

  list(): readonly LogRecord[] {
    return this.records;
  }

  clear(): void {
    this.records = [];
  }

  onRecord(listener: (record: LogRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export const logBus = new LogBus();

/** 入参 / 返回里的这些键不外露：凭证值不进日志。 */
const SECRET_KEY =
  /(api[-_]?key|token|secret|password|credential|authorization|cookie)/i;

/**
 * 把任意值转成可读、可检索的一行：脱敏 + 截断。
 * 日志是排查工具，不是数据备份——超过 800 字符的部分和信息量无关。
 */
export function describeValue(value: unknown, limit = 800): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  try {
    text = JSON.stringify(value, (key, item) => {
      if (key && SECRET_KEY.test(key) && typeof item === 'string') return '***';
      if (typeof item === 'string' && item.length > 200) {
        return `${item.slice(0, 200)}…(${item.length})`;
      }
      return item;
    });
  } catch {
    text = String(value);
  }
  if (text === undefined) return undefined;
  return text.length > limit
    ? `${text.slice(0, limit)}…(${text.length})`
    : text;
}

/** IPC 请求：一条结构化记录 + 一行可读消息。 */
export function logRequest(fields: LogIpcFields, toConsole: boolean): void {
  // watch / unwatch 没有 action，别拼出 `address/` 这种悬空斜杠。
  const target = fields.action
    ? `${fields.address}/${fields.action}`
    : fields.address.replace(/\/$/, '');
  const message = `${fields.op} ${target} ${fields.outcome} ${fields.durationMs}ms${
    fields.error ? `：${fields.error}` : ''
  }`;
  const level: LogLevel =
    fields.outcome === 'ok'
      ? 'info'
      : fields.outcome === 'missing'
        ? 'warn'
        : 'error';
  logBus.push({ level, scope: 'ipc', message, ipc: fields });
  if (!toConsole) return;
  const line = `[ipc] ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export function createLog(scope: string): Log {
  const write = (level: LogLevel, message: string): void => {
    const line = `[${scope}] ${message}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
    logBus.push({ level, scope, message });
  };
  return {
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
  };
}
