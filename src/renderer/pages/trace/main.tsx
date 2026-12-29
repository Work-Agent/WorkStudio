/**
 * 会话 Trace 窗口：按原始 JSONL 条目平铺、默认折叠，左侧画执行图。
 *
 * 数据只读：主进程按窗口 URL 里的 session 参数解析 JSONL 并返回脱敏后的条目。
 * 搜索 / 类型筛选同时作用于条目列表与执行图（未命中节点与边淡化）。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  Search,
  Workflow,
  X,
} from 'lucide-react';
import { command, workStudio } from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import { startRendererProfile } from '../../shared/diagnostics/profile.ts';
import { ToastHost } from '../../shared/domains/toast-host.tsx';
import type {
  SessionTrace,
  TraceEntry,
  TraceHttpExchange,
  TraceJsonlLine,
  TraceUsage,
} from '../../../shared/types.ts';
import { TraceGraph } from './graph.tsx';
import {
  ContextBody,
  ContextNodeRow,
  buildContextTimeline,
  type ContextInfo,
} from './analysis.tsx';
import {
  CATEGORY_META,
  CATEGORY_ORDER,
  categoryOf,
  formatCost,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatTime,
  formatTokens,
  type EntryCategory,
} from './meta.ts';
import '../../shared/styles/index.css';

const ALL_CATEGORIES = (): Set<EntryCategory> => new Set(CATEGORY_ORDER);

function sessionIdFromUrl(): string {
  return new URLSearchParams(window.location.search).get('session') ?? '';
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

type ContentBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
};

function contentBlocks(raw: Record<string, unknown>): ContentBlock[] {
  const message = raw.message;
  const source =
    message && typeof message === 'object' && !Array.isArray(message)
      ? (message as Record<string, unknown>).content
      : raw.content;
  if (typeof source === 'string') return [{ type: 'text', text: source }];
  if (!Array.isArray(source)) return [];
  const blocks: ContentBlock[] = [];
  for (const item of source) {
    if (typeof item === 'string') {
      blocks.push({ type: 'text', text: item });
    } else if (item && typeof item === 'object') {
      blocks.push(item as ContentBlock);
    }
  }
  return blocks;
}

function StatChip({
  label,
  value,
  tone,
  title,
}: {
  label: string;
  value: string;
  tone?: string | undefined;
  title?: string | undefined;
}) {
  return (
    <span
      {...(title ? { title } : {})}
      className="inline-flex items-baseline gap-1 rounded bg-zinc-100 px-1.5 py-0.5 dark:bg-[#23272a]"
    >
      <span className="text-zinc-400 dark:text-zinc-500">{label}</span>
      <span
        className={`font-mono font-medium ${
          tone ?? 'text-zinc-700 dark:text-zinc-200'
        }`}
      >
        {value}
      </span>
    </span>
  );
}

function DetailItem({
  label,
  value,
  mono,
}: {
  label: string;
  value: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex min-w-0 gap-2">
      <span className="w-20 shrink-0 text-zinc-400 dark:text-zinc-500">
        {label}
      </span>
      <span
        className={`min-w-0 flex-1 break-all text-zinc-700 dark:text-zinc-200 ${
          mono ? 'font-mono' : ''
        }`}
      >
        {value}
      </span>
    </div>
  );
}

function UsageView({ usage }: { usage: TraceUsage }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      <StatChip label="输入" value={formatNumber(usage.input)} />
      <StatChip label="输出" value={formatNumber(usage.output)} />
      {usage.cacheRead > 0 && (
        <StatChip label="缓存读" value={formatNumber(usage.cacheRead)} />
      )}
      {usage.cacheWrite > 0 && (
        <StatChip label="缓存写" value={formatNumber(usage.cacheWrite)} />
      )}
      {usage.reasoning > 0 && (
        <StatChip label="推理" value={formatNumber(usage.reasoning)} />
      )}
      <StatChip label="合计" value={formatNumber(usage.totalTokens)} />
      {usage.cost > 0 && (
        <StatChip label="费用" value={formatCost(usage.cost)} />
      )}
    </div>
  );
}

function BlockView({ block }: { block: ContentBlock }) {
  if (block.type === 'text' && typeof block.text === 'string') {
    return (
      <pre className="whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11.5px] leading-relaxed text-zinc-700 dark:border-[#2c3039] dark:bg-[#1c1e1f] dark:text-zinc-200">
        {block.text}
      </pre>
    );
  }
  if (block.type === 'thinking' && typeof block.thinking === 'string') {
    return (
      <div>
        <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-violet-500 dark:text-violet-400">
          思考
        </div>
        <pre className="whitespace-pre-wrap break-words rounded-md border border-violet-200/70 bg-violet-50/50 p-2 font-mono text-[11.5px] leading-relaxed text-zinc-600 dark:border-violet-900/50 dark:bg-violet-950/20 dark:text-zinc-300">
          {block.thinking}
        </pre>
      </div>
    );
  }
  if (block.type === 'image') {
    return (
      <div className="rounded-md border border-dashed border-zinc-300 px-2 py-1.5 text-[11px] text-zinc-500 dark:border-[#303436] dark:text-zinc-400">
        图片{block.mimeType ? `（${block.mimeType}）` : ''}：
        {typeof block.data === 'string' ? block.data : '（无数据）'}
      </div>
    );
  }
  if (block.type === 'toolCall' || block.type === 'tool_use') {
    const name = typeof block.name === 'string' ? block.name : 'tool';
    return (
      <div>
        <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
          工具调用
        </div>
        <div className="mb-1 flex items-center gap-2 text-[11px]">
          <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300">
            {name}
          </span>
          {typeof block.id === 'string' && (
            <span className="font-mono text-[10.5px] text-zinc-400 dark:text-zinc-500">
              {block.id}
            </span>
          )}
        </div>
        <pre className="whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed text-zinc-600 dark:border-[#2c3039] dark:bg-[#1c1e1f] dark:text-zinc-300">
          {pretty(block.input ?? {})}
        </pre>
      </div>
    );
  }
  return (
    <pre className="whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed text-zinc-600 dark:border-[#2c3039] dark:bg-[#1c1e1f] dark:text-zinc-300">
      {pretty(block)}
    </pre>
  );
}

function EntryDetail({
  entry,
  contextInfo,
  needle,
  onCopy,
  copied,
}: {
  entry: TraceEntry;
  contextInfo?: ContextInfo;
  needle?: string;
  onCopy: (entry: TraceEntry) => void;
  copied: boolean;
}) {
  const raw = entry.raw;
  const message =
    raw.message &&
    typeof raw.message === 'object' &&
    !Array.isArray(raw.message)
      ? (raw.message as Record<string, unknown>)
      : null;
  const blocks = contentBlocks(raw);
  const sections = Array.isArray(message?.sections)
    ? (message?.sections as unknown[])
    : Array.isArray(raw.sections)
      ? (raw.sections as unknown[])
      : [];
  const toolsAdded = Array.isArray(message?.toolsAdded)
    ? (message?.toolsAdded as unknown[])
    : Array.isArray(raw.toolsAdded)
      ? (raw.toolsAdded as unknown[])
      : [];

  return (
    <div
      data-testid="trace-detail"
      className="space-y-2.5 border-t border-zinc-200 bg-zinc-50/70 px-3 py-2.5 text-[11.5px] dark:border-[#2c3039] dark:bg-[#181a1b]"
    >
      <div className="grid grid-cols-1 gap-x-6 gap-y-1 md:grid-cols-2">
        <DetailItem label="类型" value={entry.type} mono />
        {entry.role && <DetailItem label="角色" value={entry.role} mono />}
        <DetailItem label="条目 ID" value={entry.id} mono />
        <DetailItem label="父条目" value={entry.parentId ?? '（根）'} mono />
        <DetailItem label="时间" value={formatDateTime(entry.timestamp)} mono />
        {entry.model && (
          <DetailItem
            label="模型"
            value={`${entry.provider ? `${entry.provider} / ` : ''}${entry.model}`}
            mono
          />
        )}
        {entry.stopReason && (
          <DetailItem label="结束原因" value={entry.stopReason} mono />
        )}
        {entry.toolName && (
          <DetailItem label="工具" value={entry.toolName} mono />
        )}
        {entry.toolCallId && (
          <DetailItem label="工具调用" value={entry.toolCallId} mono />
        )}
        {entry.toolCallIds && entry.toolCallIds.length > 0 && (
          <DetailItem
            label="调用列表"
            value={entry.toolCallIds.join('、')}
            mono
          />
        )}
        {entry.durationMs !== undefined && (
          <DetailItem
            label="耗时"
            value={formatDuration(entry.durationMs)}
            mono
          />
        )}
        {entry.isError && (
          <DetailItem
            label="状态"
            value={
              <span className="text-red-600 dark:text-red-400">执行出错</span>
            }
          />
        )}
      </div>

      {entry.usage && (
        <div>
          <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
            用量
          </div>
          <UsageView usage={entry.usage} />
        </div>
      )}

      {blocks.length > 0 && (
        <div className="space-y-2">
          <div className="text-[10.5px] font-medium uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
            内容 · {blocks.length}
          </div>
          {blocks.map((block, index) => (
            <BlockView key={index} block={block} />
          ))}
        </div>
      )}

      {sections.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10.5px] font-medium uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
            系统分段 · {sections.length}
          </div>
          {sections.map((section, index) => (
            <BlockView
              key={index}
              block={
                typeof section === 'string'
                  ? { type: 'text', text: section }
                  : ((section ?? {}) as ContentBlock)
              }
            />
          ))}
        </div>
      )}

      {toolsAdded.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10.5px] font-medium uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
            新增工具 · {toolsAdded.length}
          </div>
          <div className="flex flex-wrap gap-1">
            {toolsAdded.map((tool, index) => (
              <span
                key={index}
                className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[10.5px] text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300"
              >
                {typeof tool === 'string' ? tool : pretty(tool)}
              </span>
            ))}
          </div>
        </div>
      )}

      {contextInfo && (
        <div data-testid="trace-entry-context" className="space-y-1.5">
          <div className="text-[10.5px] font-medium uppercase tracking-wide text-sky-600 dark:text-sky-400">
            本轮上下文（动态累积）
          </div>
          <ContextBody info={contextInfo} needle={needle ?? ''} />
        </div>
      )}

      <details className="group/raw rounded-md border border-zinc-200 bg-white dark:border-[#2c3039] dark:bg-[#1c1e1f]">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2 py-1.5 text-[11px] font-medium text-zinc-500 marker:hidden hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200">
          <ChevronRight className="h-3 w-3 transition-transform group-open/raw:rotate-90" />
          原始 JSON
          <span className="flex-1" />
          <button
            type="button"
            title="复制原始 JSON"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onCopy(entry);
            }}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-500" />
                已复制
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                复制
              </>
            )}
          </button>
        </summary>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all border-t border-zinc-200 p-2 font-mono text-[11px] leading-relaxed text-zinc-600 dark:border-[#2c3039] dark:text-zinc-300">
          {pretty(entry.raw)}
        </pre>
      </details>
    </div>
  );
}

function EntryRow({
  entry,
  contextInfo,
  needle,
  selected,
  expanded,
  onToggle,
  onCopy,
  copied,
}: {
  entry: TraceEntry;
  contextInfo?: ContextInfo;
  needle?: string;
  selected: boolean;
  expanded: boolean;
  onToggle: (entry: TraceEntry) => void;
  onCopy: (entry: TraceEntry) => void;
  copied: boolean;
}) {
  const category = categoryOf(entry);
  const meta = CATEGORY_META[category];
  return (
    <div
      data-testid="trace-row"
      data-entry-index={entry.index}
      data-selected={selected ? 'true' : 'false'}
      data-expanded={expanded ? 'true' : 'false'}
      className={`border-b border-zinc-200/60 dark:border-[#24282a] ${
        selected ? 'bg-[#4F6BED]/8 dark:bg-[#4F6BED]/15' : ''
      }`}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => onToggle(entry)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle(entry);
          }
        }}
        className="flex cursor-pointer items-start gap-2 px-3 py-1.5 hover:bg-zinc-200/50 dark:hover:bg-[#23272a]"
      >
        <span className="mt-0.5 shrink-0 text-zinc-400 dark:text-zinc-500">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
        <span className="mt-0.5 w-7 shrink-0 text-right font-mono text-[10.5px] text-zinc-400 dark:text-zinc-600">
          {entry.index}
        </span>
        <span
          className="mt-1 h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: meta.color }}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${meta.badge}`}
            >
              {entry.label}
            </span>
            {entry.toolName && (
              <span className="rounded border border-zinc-200 bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-600 dark:border-[#303436] dark:bg-[#23272a] dark:text-zinc-300">
                {entry.toolName}
              </span>
            )}
            {entry.model && (
              <span className="max-w-52 truncate rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 font-mono text-[10.5px] text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300">
                {entry.model}
              </span>
            )}
            {entry.stopReason && (
              <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                {entry.stopReason}
              </span>
            )}
            {contextInfo && (
              <span
                data-testid="trace-entry-context-chip"
                className={`rounded border px-1.5 py-0.5 text-[10px] ${
                  contextInfo.diff.changed
                    ? 'border-amber-200 bg-amber-50/70 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300'
                    : 'border-zinc-200 bg-zinc-50 text-zinc-500 dark:border-[#303436] dark:bg-[#181a1b] dark:text-zinc-400'
                }`}
                title={contextInfo.diff.summary}
              >
                上下文 {contextInfo.context.sections.length}段·
                {contextInfo.context.tools.length}工具
                {contextInfo.diff.changed && !contextInfo.diff.initial
                  ? ' · 变'
                  : ''}
              </span>
            )}
            {entry.durationMs !== undefined && (
              <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                {formatDuration(entry.durationMs)}
              </span>
            )}
            {entry.usage && (
              <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                {formatTokens(entry.usage.totalTokens)} tokens
              </span>
            )}
            <span className="flex-1" />
            <span className="shrink-0 font-mono text-[10px] text-zinc-400 dark:text-zinc-600">
              {formatTime(entry.timestamp)}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[12px] text-zinc-600 dark:text-zinc-300">
            {entry.summary}
          </div>
        </div>
      </div>
      {expanded && (
        <EntryDetail
          entry={entry}
          contextInfo={contextInfo}
          needle={needle}
          onCopy={onCopy}
          copied={copied}
        />
      )}
    </div>
  );
}

function httpStatusTone(status: number | undefined): string {
  if (status === undefined) return 'text-zinc-500 dark:text-zinc-400';
  if (status >= 500) return 'text-red-600 dark:text-red-400';
  if (status >= 400) return 'text-amber-600 dark:text-amber-400';
  return 'text-emerald-600 dark:text-emerald-400';
}

function HttpRow({
  exchange,
  index,
  selected,
  expanded,
  onToggle,
  onCopy,
  copied,
}: {
  exchange: TraceHttpExchange;
  index: number;
  selected: boolean;
  expanded: boolean;
  onToggle: (exchange: TraceHttpExchange) => void;
  onCopy: (exchange: TraceHttpExchange) => void;
  copied: boolean;
}) {
  const finalContent = exchange.finalResponse?.content ?? [];
  const finalText = finalContent
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const toolNames = finalContent
    .filter((block) => block.type === 'toolCall')
    .map((block) => block.name);
  const summary = exchange.error
    ? `错误：${exchange.error}`
    : finalText || exchange.responseText
      ? finalText || (exchange.responseText ?? '').replace(/\s+/g, ' ').trim()
      : toolNames.length > 0
        ? `调用工具：${toolNames.join('、')}`
        : exchange.status !== undefined
          ? '（响应无文本内容）'
          : '（未收到响应）';
  const truncated =
    summary.length > 160 ? `${summary.slice(0, 160)}…` : summary;
  const statusTone = httpStatusTone(exchange.status);
  return (
    <div
      data-testid="trace-http-row"
      data-http-index={index}
      data-selected={selected ? 'true' : 'false'}
      data-expanded={expanded ? 'true' : 'false'}
      className={`border-b border-zinc-200/60 dark:border-[#24282a] ${
        selected ? 'bg-[#4F6BED]/8 dark:bg-[#4F6BED]/15' : ''
      }`}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => onToggle(exchange)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle(exchange);
          }
        }}
        className="flex cursor-pointer items-start gap-2 px-3 py-1.5 hover:bg-zinc-200/50 dark:hover:bg-[#23272a]"
      >
        <span className="mt-0.5 shrink-0 text-zinc-400 dark:text-zinc-500">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
        <span className="mt-0.5 w-7 shrink-0 text-right font-mono text-[10.5px] text-zinc-400 dark:text-zinc-600">
          {index}
        </span>
        <span
          className="mt-1 h-2 w-2 shrink-0 rounded-full"
          style={{
            backgroundColor: exchange.error
              ? '#ef4444'
              : exchange.status === undefined
                ? '#a1a1aa'
                : exchange.status >= 400
                  ? '#f59e0b'
                  : '#10b981',
          }}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10.5px] font-medium text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300">
              模型
            </span>
            <span
              className={`rounded border border-zinc-200 bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] dark:border-[#303436] dark:bg-[#23272a] ${statusTone}`}
            >
              {exchange.status ?? (exchange.error ? '错误' : '…')}
            </span>
            {exchange.model && (
              <span className="max-w-52 truncate rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 font-mono text-[10.5px] text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300">
                {exchange.model}
              </span>
            )}
            {exchange.provider && (
              <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                {exchange.provider}
                {exchange.api ? ` · ${exchange.api}` : ''}
              </span>
            )}
            {exchange.stream.length > 0 && (
              <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                {formatNumber(exchange.stream.length)} events
              </span>
            )}
            {exchange.durationMs !== null && (
              <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                {formatDuration(exchange.durationMs)}
              </span>
            )}
            <span className="flex-1" />
            <span className="shrink-0 font-mono text-[10px] text-zinc-400 dark:text-zinc-600">
              {formatTime(exchange.timestamp)}
            </span>
          </div>
          <div
            className={`mt-0.5 truncate text-[12px] ${
              exchange.error
                ? 'text-red-600 dark:text-red-400'
                : 'text-zinc-600 dark:text-zinc-300'
            }`}
          >
            {truncated}
          </div>
        </div>
      </div>
      {expanded && (
        <HttpDetail exchange={exchange} onCopy={onCopy} copied={copied} />
      )}
    </div>
  );
}

function CopyButton({
  label,
  onClick,
  copied,
}: {
  label: string;
  onClick: () => void;
  copied: boolean;
}) {
  return (
    <button
      type="button"
      title={`复制${label}`}
      onClick={onClick}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
    >
      {copied ? (
        <>
          <Check className="h-3 w-3 text-emerald-500" />
          已复制
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" />
          复制
        </>
      )}
    </button>
  );
}

function RawSection({
  title,
  value,
  testId,
  onCopy,
  copied,
}: {
  title: string;
  value: unknown;
  testId: string;
  onCopy: () => void;
  copied: boolean;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <span className="text-[10.5px] font-medium uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
          {title}
        </span>
        <span className="flex-1" />
        <CopyButton label={title} onClick={onCopy} copied={copied} />
      </div>
      <pre
        data-testid={testId}
        className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed text-zinc-600 dark:border-[#2c3039] dark:bg-[#1c1e1f] dark:text-zinc-300"
      >
        {pretty(value)}
      </pre>
    </div>
  );
}

function ResponseBodyView({
  exchange,
  onCopySection,
  copiedSection,
}: {
  exchange: TraceHttpExchange;
  onCopySection: (key: string, text: string) => void;
  copiedSection: string | null;
}) {
  const [view, setView] = useState<'body' | 'stream'>('body');
  const hasBody = exchange.responseBody !== undefined;
  const showBody = view === 'body' && hasBody;
  const bodyText = hasBody ? pretty(exchange.responseBody) : '';
  const streamText =
    exchange.stream.length > 0
      ? pretty(exchange.stream)
      : '（没有捕获到响应流事件）';
  const copyKey = showBody ? 'responseBody' : 'stream';
  return (
    <div data-testid="trace-http-response">
      <div className="mb-1 flex items-center gap-2">
        <div className="inline-flex overflow-hidden rounded-md border border-zinc-200 dark:border-[#303436]">
          <button
            type="button"
            data-testid="trace-http-view-body"
            data-active={showBody}
            onClick={() => setView('body')}
            disabled={!hasBody}
            className={
              showBody
                ? 'bg-zinc-200 px-2 py-0.5 text-[10.5px] font-medium text-zinc-800 dark:bg-[#2f3438] dark:text-zinc-100'
                : 'px-2 py-0.5 text-[10.5px] text-zinc-500 hover:bg-zinc-100 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-[#25292b]'
            }
          >
            响应体
          </button>
          <button
            type="button"
            data-testid="trace-http-view-stream"
            data-active={!showBody}
            onClick={() => setView('stream')}
            className={
              !showBody
                ? 'bg-zinc-200 px-2 py-0.5 text-[10.5px] font-medium text-zinc-800 dark:bg-[#2f3438] dark:text-zinc-100'
                : 'px-2 py-0.5 text-[10.5px] text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-[#25292b]'
            }
          >
            原始响应流 · {formatNumber(exchange.stream.length)} 个事件
            {exchange.streamTruncated ? '（已截断）' : ''}
          </button>
        </div>
        <span className="flex-1" />
        <CopyButton
          label={showBody ? '响应体' : '响应流'}
          onClick={() =>
            onCopySection(copyKey, showBody ? bodyText : streamText)
          }
          copied={copiedSection === copyKey}
        />
      </div>
      {showBody ? (
        <pre
          data-testid="trace-http-response-body"
          className="max-h-[28rem] overflow-auto whitespace-pre rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed text-zinc-600 dark:border-[#2c3039] dark:bg-[#1c1e1f] dark:text-zinc-300"
        >
          {bodyText}
        </pre>
      ) : (
        <pre
          data-testid="trace-http-response-stream"
          className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-all rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed text-zinc-600 dark:border-[#2c3039] dark:bg-[#1c1e1f] dark:text-zinc-300"
        >
          {streamText}
        </pre>
      )}
      {!hasBody && view === 'body' && exchange.error && (
        <div className="mt-1 text-[11px] text-red-600 dark:text-red-400">
          请求失败：{exchange.error}
        </div>
      )}
    </div>
  );
}

function HttpDetail({
  exchange,
  onCopy,
  copied,
}: {
  exchange: TraceHttpExchange;
  onCopy: (exchange: TraceHttpExchange) => void;
  copied: boolean;
}) {
  const [copiedSection, setCopiedSection] = useState<string | null>(null);
  const sectionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(
    () => () => {
      if (sectionTimer.current) clearTimeout(sectionTimer.current);
    },
    [],
  );
  const copySection = (key: string, text: string): void => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedSection(key);
        if (sectionTimer.current) clearTimeout(sectionTimer.current);
        sectionTimer.current = setTimeout(() => setCopiedSection(null), 1500);
      })
      .catch((reason: unknown) =>
        notifyError(
          reason instanceof Error ? reason.message : String(reason),
          'trace',
        ),
      );
  };
  return (
    <div
      data-testid="trace-http-detail"
      className="space-y-2.5 border-t border-zinc-200 bg-zinc-50/70 px-3 py-2.5 text-[11.5px] dark:border-[#2c3039] dark:bg-[#181a1b]"
    >
      <div className="flex items-center gap-2">
        <span className="font-mono text-[10.5px] text-zinc-400 dark:text-zinc-500">
          {exchange.id}
        </span>
        <span className="flex-1" />
        <CopyButton
          label="完整记录"
          onClick={() => onCopy(exchange)}
          copied={copied}
        />
      </div>
      <div className="grid grid-cols-1 gap-x-6 gap-y-1 md:grid-cols-2">
        <DetailItem
          label="状态"
          value={
            exchange.status !== undefined ? (
              <span className={httpStatusTone(exchange.status)}>
                {exchange.status}
              </span>
            ) : (
              '（未收到响应）'
            )
          }
          mono
        />
        {exchange.model && (
          <DetailItem
            label="模型"
            value={`${exchange.provider ? `${exchange.provider} / ` : ''}${exchange.model}`}
            mono
          />
        )}
        {exchange.api && <DetailItem label="API" value={exchange.api} mono />}
        {exchange.baseUrl && (
          <DetailItem label="端点" value={exchange.baseUrl} mono />
        )}
        <DetailItem
          label="时间"
          value={formatDateTime(exchange.timestamp)}
          mono
        />
        {exchange.durationMs !== null && (
          <DetailItem
            label="耗时"
            value={formatDuration(exchange.durationMs)}
            mono
          />
        )}
        {exchange.responseId && (
          <DetailItem label="响应 ID" value={exchange.responseId} mono />
        )}
        {exchange.stopReason && (
          <DetailItem label="结束原因" value={exchange.stopReason} mono />
        )}
        {exchange.error && (
          <DetailItem
            label="错误"
            value={
              <span className="text-red-600 dark:text-red-400">
                {exchange.error}
              </span>
            }
          />
        )}
      </div>

      {exchange.requestHeaders && (
        <RawSection
          title="请求头"
          value={exchange.requestHeaders}
          testId="trace-http-request-headers"
          onCopy={() =>
            copySection('requestHeaders', pretty(exchange.requestHeaders))
          }
          copied={copiedSection === 'requestHeaders'}
        />
      )}
      {exchange.requestBody !== undefined && (
        <RawSection
          title="请求体"
          value={exchange.requestBody}
          testId="trace-http-request-body"
          onCopy={() =>
            copySection('requestBody', pretty(exchange.requestBody))
          }
          copied={copiedSection === 'requestBody'}
        />
      )}
      {exchange.responseHeaders && (
        <RawSection
          title="响应头"
          value={exchange.responseHeaders}
          testId="trace-http-response-headers"
          onCopy={() =>
            copySection('responseHeaders', pretty(exchange.responseHeaders))
          }
          copied={copiedSection === 'responseHeaders'}
        />
      )}
      <ResponseBodyView
        exchange={exchange}
        onCopySection={copySection}
        copiedSection={copiedSection}
      />
    </div>
  );
}

type TraceDimension = 'entries' | 'http' | 'jsonl';

/** JSONL 文件视图的一行：默认显示磁盘上的原始行，可切换格式化，并支持复制与跳转轨迹。 */
function JsonlRow({
  item,
  onGoto,
}: {
  item: TraceJsonlLine;
  onGoto: (entryIndex: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [formatted, setFormatted] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prettyText = useMemo(() => {
    if (item.error) return item.raw;
    try {
      return (
        JSON.stringify(JSON.parse(item.raw) as unknown, null, 2) ?? item.raw
      );
    } catch {
      return item.raw;
    }
  }, [item]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = (): void => {
    void navigator.clipboard
      ?.writeText(item.raw)
      .then(() => {
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1500);
      })
      .catch((reason: unknown) =>
        notifyError(
          reason instanceof Error ? reason.message : String(reason),
          'trace',
        ),
      );
  };

  return (
    <div
      data-testid="trace-jsonl-row"
      data-jsonl-line={item.line}
      data-entry-index={item.entryIndex}
      data-expanded={expanded ? 'true' : 'false'}
      data-error={item.error ? 'true' : 'false'}
      className="border-b border-zinc-100 dark:border-[#24282a]"
    >
      <div className="flex items-center gap-1.5 px-3 py-1.5 text-[11.5px]">
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          )}
          <span className="w-8 shrink-0 font-mono text-[10.5px] text-zinc-400">
            #{item.line}
          </span>
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium ${
              item.error
                ? 'bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-400'
                : 'bg-zinc-100 text-zinc-600 dark:bg-[#2a2e30] dark:text-zinc-300'
            }`}
          >
            {item.role ?? item.type}
          </span>
          {item.role && (
            <span className="shrink-0 font-mono text-[10.5px] text-zinc-400">
              {item.type}
            </span>
          )}
          {item.id && (
            <span className="truncate font-mono text-[10.5px] text-zinc-500 dark:text-zinc-400">
              {item.id}
            </span>
          )}
          {item.parentId && (
            <span className="hidden shrink-0 font-mono text-[10px] text-zinc-400 sm:inline dark:text-zinc-500">
              ← {item.parentId}
            </span>
          )}
          {item.error && (
            <span className="shrink-0 text-[10.5px] text-red-600 dark:text-red-400">
              {item.error}
            </span>
          )}
        </button>
        <span className="shrink-0 font-mono text-[10px] text-zinc-400">
          {formatNumber(item.bytes)} B
        </span>
        <button
          type="button"
          title="复制原始行"
          onClick={copy}
          className="shrink-0 rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-[#2a2e30]"
        >
          {copied ? (
            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
        </button>
      </div>
      {expanded && (
        <div
          data-testid="trace-jsonl-detail"
          className="border-t border-zinc-100 bg-zinc-50 px-3 py-2 dark:border-[#24282a] dark:bg-[#181a1b]"
        >
          <div className="mb-1.5 flex items-center gap-1">
            <button
              type="button"
              data-testid="trace-jsonl-view-raw"
              data-active={formatted ? 'false' : 'true'}
              onClick={() => setFormatted(false)}
              className={`rounded px-1.5 py-0.5 text-[10.5px] transition-colors ${
                formatted
                  ? 'text-zinc-500 hover:bg-zinc-200 dark:text-zinc-400 dark:hover:bg-[#2a2e30]'
                  : 'bg-white font-medium text-zinc-800 shadow-sm dark:bg-[#2a2e30] dark:text-zinc-100'
              }`}
            >
              原始行
            </button>
            <button
              type="button"
              data-testid="trace-jsonl-view-formatted"
              data-active={formatted ? 'true' : 'false'}
              disabled={Boolean(item.error)}
              onClick={() => setFormatted(true)}
              className={`rounded px-1.5 py-0.5 text-[10.5px] transition-colors disabled:opacity-40 ${
                formatted
                  ? 'bg-white font-medium text-zinc-800 shadow-sm dark:bg-[#2a2e30] dark:text-zinc-100'
                  : 'text-zinc-500 hover:bg-zinc-200 dark:text-zinc-400 dark:hover:bg-[#2a2e30]'
              }`}
            >
              格式化
            </button>
            <span className="flex-1" />
            {item.entryIndex !== undefined && (
              <button
                type="button"
                data-testid="trace-jsonl-goto-entry"
                onClick={() => onGoto(item.entryIndex as number)}
                className="rounded px-1.5 py-0.5 text-[10.5px] text-[#4F6BED] hover:bg-zinc-200 dark:text-[#8ea3f5] dark:hover:bg-[#2a2e30]"
              >
                在轨迹中查看
              </button>
            )}
          </div>
          <pre
            data-testid={
              formatted ? 'trace-jsonl-formatted' : 'trace-jsonl-raw'
            }
            className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-4 text-zinc-700 dark:border-[#303436] dark:bg-[#161819] dark:text-zinc-300"
          >
            {formatted ? prettyText : item.raw}
          </pre>
        </div>
      )}
    </div>
  );
}

function TraceWindow() {
  const sessionId = useMemo(() => sessionIdFromUrl(), []);
  const [trace, setTrace] = useState<SessionTrace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);
  const [query, setQuery] = useState('');
  const [categories, setCategories] =
    useState<Set<EntryCategory>>(ALL_CATEGORIES);
  const [selected, setSelected] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [copied, setCopied] = useState<number | null>(null);
  const [dimension, setDimension] = useState<TraceDimension>('entries');
  const [httpSelected, setHttpSelected] = useState<string | null>(null);
  const [httpExpanded, setHttpExpanded] = useState<Set<string>>(new Set());
  const [copiedHttp, setCopiedHttp] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollTarget = useRef<number | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const revisionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!sessionId) {
      setError('缺少会话标识');
      setLoading(false);
      return;
    }
    const ws = workStudio()?.workspaceId;
    if (!ws) {
      setError('缺少工作区上下文');
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    command<SessionTrace>('agent', `${ws}/sessions`, 'trace', {
      id: sessionId,
    })
      .then((data) => {
        if (!alive) return;
        revisionRef.current = data.revision;
        setTrace(data);
        setSelected(null);
        setExpanded(new Set());
        setHttpSelected(null);
        setHttpExpanded(new Set());
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!alive) return;
        const message =
          reason instanceof Error ? reason.message : String(reason);
        setError(message);
        setLoading(false);
        notifyError(message, 'trace');
      });
    return () => {
      alive = false;
    };
  }, [sessionId, reloadToken]);

  // 会话运行中也保持实时：轮询修订指纹，仅在文件更新时重读并替换数据，
  // 保留当前展开 / 选中 / 搜索状态，实现边跑边看。
  useEffect(() => {
    if (!sessionId) return;
    const ws = workStudio()?.workspaceId;
    if (!ws) return;
    let alive = true;
    let busy = false;
    let viewVisible = true;
    const poll = async (): Promise<void> => {
      if (!alive || busy || !viewVisible || document.hidden) return;
      busy = true;
      try {
        const result = await command<{ revision: string }>(
          'agent',
          `${ws}/sessions`,
          'traceRevision',
          { id: sessionId },
        );
        if (!alive) return;
        const revision = result.revision;
        if (revision === revisionRef.current) return;
        if (!revision && !revisionRef.current) return;
        const data = await command<SessionTrace>(
          'agent',
          `${ws}/sessions`,
          'trace',
          { id: sessionId },
        );
        if (!alive) return;
        revisionRef.current = data.revision;
        setTrace(data);
        setError(null);
        setLoading(false);
      } catch {
        // 会话正在写入时的瞬时读取失败不影响当前视图，下个周期继续。
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, 1000);
    const onVisibility = (): void => {
      if (!document.hidden) void poll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    // 标签页切走时暂停轮询；切回 Trace 标签立即检查一次，保证继续对话后回来就能看到最新内容。
    const offViewVisibility =
      workStudio()?.onVisibilityChange((visible) => {
        viewVisible = visible;
        if (visible) void poll();
      }) ?? undefined;
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      offViewVisibility?.();
    };
  }, [sessionId]);

  useEffect(() => {
    if (!trace) return;
    document.title = `${trace.title} · 会话 Trace`;
  }, [trace]);

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const entries = useMemo(() => trace?.entries ?? [], [trace]);
  const exchanges = useMemo(() => trace?.http ?? [], [trace]);
  const jsonl = useMemo(() => trace?.jsonl ?? [], [trace]);

  const searchText = useMemo(() => {
    const map = new Map<number, string>();
    for (const entry of entries) {
      const parts = [
        entry.label,
        entry.summary,
        entry.type,
        entry.role ?? '',
        entry.model ?? '',
        entry.provider ?? '',
        entry.stopReason ?? '',
        entry.toolName ?? '',
        entry.toolCallId ?? '',
        ...(entry.toolCallIds ?? []),
        entry.isError ? 'error 错误' : '',
        JSON.stringify(entry.raw),
      ];
      map.set(entry.index, parts.join('\n').toLowerCase());
    }
    return map;
  }, [entries]);

  const counts = useMemo(() => {
    const result: Record<EntryCategory, number> = {
      user: 0,
      assistant: 0,
      tool: 0,
      system: 0,
      event: 0,
      error: 0,
    };
    for (const entry of entries) result[categoryOf(entry)] += 1;
    return result;
  }, [entries]);

  const needle = query.trim().toLowerCase();

  // 动态上下文时间线：系统提示词 / 工具注入节点 + 每个助手回合的生效上下文。
  const contextTimeline = useMemo(
    () => buildContextTimeline(entries),
    [entries],
  );
  const contextSearchText = useMemo(() => {
    const map = new Map<number, string>();
    for (const [index, info] of contextTimeline) {
      map.set(index, `${info.context.searchText}\n${info.diff.searchText}`);
    }
    return map;
  }, [contextTimeline]);
  const graphContexts = useMemo(() => {
    const map = new Map<
      number,
      { label: string; changed: boolean; title: string }
    >();
    for (const entry of entries) {
      if (entry.role !== 'assistant') continue;
      const info = contextTimeline.get(entry.index);
      if (!info) continue;
      map.set(entry.index, {
        label: `上下文 ${info.context.sections.length}段·${info.context.tools.length}工具`,
        changed: info.diff.changed,
        title: info.diff.summary || '本轮上下文',
      });
    }
    return map;
  }, [contextTimeline, entries]);

  const matchedSet = useMemo(() => {
    const set = new Set<number>();
    for (const entry of entries) {
      if (!categories.has(categoryOf(entry))) continue;
      if (
        needle &&
        !(searchText.get(entry.index) ?? '').includes(needle) &&
        !(contextSearchText.get(entry.index) ?? '').includes(needle)
      ) {
        continue;
      }
      set.add(entry.index);
    }
    return set;
  }, [categories, contextSearchText, entries, needle, searchText]);

  const filtered = useMemo(
    () => entries.filter((entry) => matchedSet.has(entry.index)),
    [entries, matchedSet],
  );

  const httpSearchText = useMemo(() => {
    const map = new Map<string, string>();
    for (const exchange of exchanges) {
      map.set(
        exchange.id,
        `${JSON.stringify(exchange)}\n${exchange.responseText ?? ''}`.toLowerCase(),
      );
    }
    return map;
  }, [exchanges]);

  const filteredHttp = useMemo(
    () =>
      exchanges.filter(
        (exchange) =>
          !needle || (httpSearchText.get(exchange.id) ?? '').includes(needle),
      ),
    [exchanges, httpSearchText, needle],
  );

  // JSONL 文件维度：按原始行全文搜索（含解析失败的行与未建模字段）。
  const filteredJsonl = useMemo(
    () =>
      jsonl.filter(
        (item) =>
          !needle ||
          `${item.raw}\n${item.type}\n${item.role ?? ''}\n${item.id ?? ''}\n${item.parentId ?? ''}\n${item.error ?? ''}`
            .toLowerCase()
            .includes(needle),
      ),
    [jsonl, needle],
  );

  const matches = useMemo(
    () => entries.map((entry) => matchedSet.has(entry.index)),
    [entries, matchedSet],
  );

  useEffect(() => {
    if (
      selected !== null &&
      !entries.some((entry) => entry.index === selected)
    ) {
      setSelected(null);
    }
  }, [entries, selected]);

  useEffect(() => {
    const target = scrollTarget.current;
    if (target === null) return;
    const node = listRef.current?.querySelector(
      `[data-entry-index="${target}"]`,
    );
    if (!node) return;
    scrollTarget.current = null;
    node.scrollIntoView({ block: 'nearest' });
  }, [filtered, query, categories, selected]);

  const toggleCategory = (category: EntryCategory): void => {
    setCategories((current) => {
      const next = new Set(current);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });
  };

  const toggleRow = (entry: TraceEntry): void => {
    setSelected(entry.index);
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(entry.index)) next.delete(entry.index);
      else next.add(entry.index);
      return next;
    });
  };

  const revealFromGraph = (index: number): void => {
    setDimension('entries');
    setSelected(index);
    scrollTarget.current = index;
    if (!matchedSet.has(index)) {
      setQuery('');
      setCategories(ALL_CATEGORIES());
    }
  };

  const toggleHttpRow = (exchange: TraceHttpExchange): void => {
    setHttpSelected(exchange.id);
    setHttpExpanded((current) => {
      const next = new Set(current);
      if (next.has(exchange.id)) next.delete(exchange.id);
      else next.add(exchange.id);
      return next;
    });
  };

  const copyExchange = (exchange: TraceHttpExchange): void => {
    const text = pretty(exchange);
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedHttp(exchange.id);
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopiedHttp(null), 1500);
      })
      .catch((reason: unknown) =>
        notifyError(
          reason instanceof Error ? reason.message : String(reason),
          'trace',
        ),
      );
  };

  const copyEntry = (entry: TraceEntry): void => {
    const text = pretty(entry.raw);
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(entry.index);
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(null), 1500);
      })
      .catch((reason: unknown) =>
        notifyError(
          reason instanceof Error ? reason.message : String(reason),
          'trace',
        ),
      );
  };

  const stats = trace?.stats;
  const filtersActive =
    needle.length > 0 || categories.size !== CATEGORY_ORDER.length;

  return (
    <div
      data-testid="trace-window"
      className="flex h-screen flex-col overflow-hidden bg-zinc-100 text-zinc-800 dark:bg-[#1a1c1d] dark:text-zinc-200"
    >
      <header className="flex shrink-0 flex-col gap-2 border-b border-zinc-200 bg-white px-4 py-2.5 dark:border-[#2c3039] dark:bg-[#1c1e1f]">
        <div className="flex min-w-0 items-center gap-2">
          <Workflow className="h-4 w-4 shrink-0 text-[#4F6BED] dark:text-[#8ea3f5]" />
          <span
            data-testid="trace-title"
            className="truncate text-[13px] font-semibold"
          >
            {trace?.title ?? '会话 Trace'}
          </span>
          <span className="max-w-56 truncate font-mono text-[10.5px] text-zinc-400 dark:text-zinc-500">
            {trace?.sessionId ?? sessionId}
          </span>
          {trace?.cwd && (
            <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-zinc-400 dark:text-zinc-500">
              {trace.cwd}
            </span>
          )}
          <span className="flex-1" />
          {trace && (
            <span
              data-testid="trace-live"
              title="会话运行中边跑边看：文件更新时自动刷新（约 1 秒）"
              className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              实时
            </span>
          )}
          <button
            type="button"
            title="重新读取"
            onClick={() => setReloadToken((value) => value + 1)}
            className="flex h-7 w-7 items-center justify-center rounded text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
            />
          </button>
        </div>

        {stats && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px]">
            <StatChip label="条目" value={formatNumber(stats.entries)} />
            <StatChip
              label="消息"
              value={formatNumber(stats.messages)}
              title={`用户 ${stats.userMessages} · 助手 ${stats.assistantMessages} · 工具结果 ${stats.toolResults} · 系统 ${stats.systemMessages}`}
            />
            <StatChip label="用户" value={formatNumber(stats.userMessages)} />
            <StatChip
              label="助手"
              value={formatNumber(stats.assistantMessages)}
            />
            <StatChip label="工具调用" value={formatNumber(stats.toolCalls)} />
            <StatChip
              label="工具出错"
              value={formatNumber(stats.toolErrors)}
              {...(stats.toolErrors > 0
                ? { tone: 'text-red-600 dark:text-red-400' }
                : {})}
            />
            <StatChip
              label="Token"
              value={formatTokens(stats.tokens.totalTokens)}
              title={`输入 ${formatNumber(stats.tokens.input)} · 输出 ${formatNumber(stats.tokens.output)} · 缓存读 ${formatNumber(stats.tokens.cacheRead)} · 缓存写 ${formatNumber(stats.tokens.cacheWrite)} · 推理 ${formatNumber(stats.tokens.reasoning)}`}
            />
            <StatChip
              label="费用"
              value={formatCost(stats.tokens.cost)}
              tone="text-emerald-600 dark:text-emerald-400"
            />
            <StatChip label="时长" value={formatDuration(stats.durationMs)} />
            {trace && trace.skippedLines > 0 && (
              <StatChip
                label="跳过行"
                value={formatNumber(trace.skippedLines)}
                tone="text-amber-600 dark:text-amber-400"
                title="无法解析的 JSONL 行"
              />
            )}
            {trace?.leafId && (
              <StatChip
                label="当前叶子"
                value={
                  trace.leafId.length > 12
                    ? `${trace.leafId.slice(0, 12)}…`
                    : trace.leafId
                }
                title={trace.leafId}
              />
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              data-testid="trace-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={
                dimension === 'http'
                  ? '搜索请求体 / 响应 / 模型 / 状态码'
                  : dimension === 'jsonl'
                    ? '搜索原始 JSON / 字段 / 值'
                    : '搜索内容 / 思考 / 工具 / 上下文 / JSON'
              }
              className="w-72 rounded-md border border-zinc-200 bg-zinc-50 py-1 pl-7 pr-7 text-[12px] outline-none focus:border-[#4F6BED] dark:border-[#303436] dark:bg-[#181a1b] dark:focus:border-[#8ea3f5]"
            />
            {query && (
              <button
                type="button"
                title="清除搜索"
                onClick={() => setQuery('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-600 dark:hover:bg-[#2a2e30]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          {dimension === 'entries' && (
            <div className="flex flex-wrap items-center gap-1">
              {CATEGORY_ORDER.map((category) => {
                const meta = CATEGORY_META[category];
                const active = categories.has(category);
                return (
                  <button
                    key={category}
                    type="button"
                    data-testid={`trace-filter-${category}`}
                    data-active={active ? 'true' : 'false'}
                    aria-pressed={active}
                    onClick={() => toggleCategory(category)}
                    className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors ${
                      active
                        ? meta.badge
                        : 'border-transparent text-zinc-400 hover:bg-zinc-100 dark:text-zinc-600 dark:hover:bg-[#23272a]'
                    }`}
                  >
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: meta.color }}
                    />
                    {meta.label}
                    <span className="font-mono opacity-70">
                      {formatNumber(counts[category])}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          <span className="flex-1" />
          <span
            data-testid="trace-match-count"
            className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400"
          >
            {dimension === 'http'
              ? `${filteredHttp.length} / ${exchanges.length}`
              : dimension === 'jsonl'
                ? `${filteredJsonl.length} / ${jsonl.length}`
                : `${filtered.length} / ${entries.length}`}
          </span>
          {filtersActive && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setCategories(ALL_CATEGORIES());
                setHttpSelected(null);
              }}
              className="rounded px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
            >
              重置筛选
            </button>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <section className="flex w-[43%] min-w-[360px] shrink-0 flex-col border-r border-zinc-200 dark:border-[#2c3039]">
          <div className="flex shrink-0 items-center gap-2 border-b border-zinc-200 px-3 py-1.5 dark:border-[#24282a]">
            <span className="text-[11.5px] font-semibold">执行图</span>
            <span className="truncate text-[10.5px] text-zinc-400 dark:text-zinc-500">
              拖拽平移 · 滚轮缩放 · 点击节点定位条目
            </span>
          </div>
          {trace && entries.length > 0 ? (
            <TraceGraph
              entries={entries}
              matches={matches}
              selected={selected}
              contexts={graphContexts}
              onSelect={revealFromGraph}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center bg-zinc-50 text-[12px] text-zinc-400 dark:bg-[#161819] dark:text-zinc-500">
              {loading ? '正在读取会话…' : '没有可绘制的条目'}
            </div>
          )}
        </section>

        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-2 border-b border-zinc-200 px-3 py-1.5 dark:border-[#24282a]">
            <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50 p-0.5 dark:border-[#303436] dark:bg-[#181a1b]">
              <button
                type="button"
                data-testid="trace-dimension-entries"
                data-active={dimension === 'entries' ? 'true' : 'false'}
                onClick={() => setDimension('entries')}
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                  dimension === 'entries'
                    ? 'bg-white font-medium text-zinc-800 shadow-sm dark:bg-[#2a2e30] dark:text-zinc-100'
                    : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
                }`}
              >
                轨迹
                <span className="font-mono opacity-70">
                  {formatNumber(entries.length)}
                </span>
              </button>
              <button
                type="button"
                data-testid="trace-dimension-http"
                data-active={dimension === 'http' ? 'true' : 'false'}
                onClick={() => setDimension('http')}
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                  dimension === 'http'
                    ? 'bg-white font-medium text-zinc-800 shadow-sm dark:bg-[#2a2e30] dark:text-zinc-100'
                    : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
                }`}
              >
                模型
                <span className="font-mono opacity-70">
                  {formatNumber(exchanges.length)}
                </span>
              </button>
              <button
                type="button"
                data-testid="trace-dimension-jsonl"
                data-active={dimension === 'jsonl' ? 'true' : 'false'}
                onClick={() => setDimension('jsonl')}
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                  dimension === 'jsonl'
                    ? 'bg-white font-medium text-zinc-800 shadow-sm dark:bg-[#2a2e30] dark:text-zinc-100'
                    : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
                }`}
              >
                会话
                <span className="font-mono opacity-70">
                  {formatNumber(jsonl.length)}
                </span>
              </button>
            </div>
            <span className="truncate text-[10.5px] text-zinc-400 dark:text-zinc-500">
              {dimension === 'http'
                ? '每次模型调用的原始请求 / 响应 · 凭证已脱敏 · 点击展开'
                : dimension === 'jsonl'
                  ? '会话 JSONL 文件：逐行查看 · 原始行 / 格式化切换 · 点击展开'
                  : '按时间线平铺：注入上下文节点 · 原始条目（助手条目附带本轮上下文）'}
            </span>
          </div>
          <div
            ref={listRef}
            data-testid="trace-list"
            data-dimension={dimension}
            className="min-h-0 flex-1 overflow-y-auto"
          >
            {error && (
              <div className="px-4 py-6 text-[12px] text-red-600 dark:text-red-400">
                读取会话失败：{error}
              </div>
            )}
            {!error && loading && !trace && (
              <div className="px-4 py-6 text-[12px] text-zinc-500">
                正在读取会话…
              </div>
            )}
            {!error &&
              !loading &&
              trace &&
              dimension === 'entries' &&
              entries.length === 0 && (
                <div className="px-4 py-6 text-[12px] text-zinc-500">
                  这个会话文件没有可解析的 JSONL 条目。
                </div>
              )}
            {!error &&
              trace &&
              dimension === 'entries' &&
              entries.length > 0 &&
              filtered.length === 0 && (
                <div className="px-4 py-6 text-[12px] text-zinc-500">
                  没有匹配的条目，试着调整搜索词或类型筛选。
                </div>
              )}
            {dimension === 'entries' &&
              filtered.map((entry) => {
                const contextInfo = contextTimeline.get(entry.index);
                if (
                  contextInfo &&
                  (entry.role === 'system' || entry.type === 'compaction')
                ) {
                  return (
                    <ContextNodeRow
                      key={entry.index}
                      entry={entry}
                      info={contextInfo}
                      selected={selected === entry.index}
                      expanded={expanded.has(entry.index)}
                      onToggle={toggleRow}
                      needle={needle}
                    />
                  );
                }
                return (
                  <EntryRow
                    key={entry.index}
                    entry={entry}
                    contextInfo={contextInfo}
                    needle={needle}
                    selected={selected === entry.index}
                    expanded={expanded.has(entry.index)}
                    onToggle={toggleRow}
                    onCopy={copyEntry}
                    copied={copied === entry.index}
                  />
                );
              })}
            {!error &&
              !loading &&
              trace &&
              dimension === 'http' &&
              exchanges.length === 0 && (
                <div className="px-4 py-6 text-[12px] text-zinc-500">
                  这个会话还没有捕获到模型调用（仅记录 Trace
                  上线后新发起的调用）。
                </div>
              )}
            {!error &&
              trace &&
              dimension === 'http' &&
              exchanges.length > 0 &&
              filteredHttp.length === 0 && (
                <div className="px-4 py-6 text-[12px] text-zinc-500">
                  没有匹配的 HTTP 调用，试着调整搜索词。
                </div>
              )}
            {dimension === 'http' &&
              filteredHttp.map((exchange) => {
                const index = exchanges.indexOf(exchange) + 1;
                return (
                  <HttpRow
                    key={exchange.id}
                    exchange={exchange}
                    index={index}
                    selected={httpSelected === exchange.id}
                    expanded={httpExpanded.has(exchange.id)}
                    onToggle={toggleHttpRow}
                    onCopy={copyExchange}
                    copied={copiedHttp === exchange.id}
                  />
                );
              })}
            {!error &&
              !loading &&
              trace &&
              dimension === 'jsonl' &&
              jsonl.length === 0 && (
                <div className="px-4 py-6 text-[12px] text-zinc-500">
                  这个会话文件没有可查看的 JSONL 行。
                </div>
              )}
            {!error &&
              trace &&
              dimension === 'jsonl' &&
              jsonl.length > 0 &&
              filteredJsonl.length === 0 && (
                <div className="px-4 py-6 text-[12px] text-zinc-500">
                  没有匹配的 JSONL 行，试着调整搜索词。
                </div>
              )}
            {dimension === 'jsonl' &&
              filteredJsonl.map((item) => (
                <JsonlRow
                  key={item.line}
                  item={item}
                  onGoto={revealFromGraph}
                />
              ))}
          </div>
        </section>
      </div>

      <ToastHost />
    </div>
  );
}

startRendererProfile('trace');
createRoot(document.getElementById('root')!).render(<TraceWindow />);
