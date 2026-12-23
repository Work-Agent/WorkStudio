import type { TraceEntry } from '../../../shared/types.ts';

export type EntryCategory =
  | 'user'
  | 'assistant'
  | 'tool'
  | 'system'
  | 'event'
  | 'error';

export const CATEGORY_ORDER: EntryCategory[] = [
  'user',
  'assistant',
  'tool',
  'system',
  'event',
  'error',
];

export const CATEGORY_META: Record<
  EntryCategory,
  { label: string; color: string; badge: string }
> = {
  user: {
    label: '用户',
    color: '#3b82f6',
    badge:
      'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-300',
  },
  assistant: {
    label: '助手',
    color: '#8b5cf6',
    badge:
      'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300',
  },
  tool: {
    label: '工具',
    color: '#10b981',
    badge:
      'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300',
  },
  system: {
    label: '系统',
    color: '#f59e0b',
    badge:
      'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300',
  },
  event: {
    label: '事件',
    color: '#71717a',
    badge:
      'border-zinc-200 bg-zinc-100 text-zinc-600 dark:border-[#303436] dark:bg-[#23272a] dark:text-zinc-300',
  },
  error: {
    label: '错误',
    color: '#ef4444',
    badge:
      'border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300',
  },
};

export function categoryOf(entry: TraceEntry): EntryCategory {
  if (entry.isError || entry.stopReason === 'error') return 'error';
  if (entry.role === 'user') return 'user';
  if (entry.role === 'assistant') return 'assistant';
  if (entry.role === 'toolResult' || entry.role === 'tool') return 'tool';
  if (entry.role === 'system') return 'system';
  if (entry.type === 'session' || entry.type === 'message') return 'system';
  return 'event';
}

const pad = (value: number, size = 2): string =>
  String(value).padStart(size, '0');

export function formatTime(timestamp: number | null): string {
  if (timestamp === null) return '—';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function formatDateTime(timestamp: number | null): string {
  if (timestamp === null) return '—';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return `${minutes}m ${rest}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString('en-US');
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  return formatNumber(value);
}

export function formatCost(cost: number): string {
  if (!Number.isFinite(cost)) return '$0';
  return `$${cost.toFixed(cost !== 0 && Math.abs(cost) < 0.001 ? 6 : 4)}`;
}
