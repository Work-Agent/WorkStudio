/**
 * 轨迹增强：沿条目顺序动态累积系统提示词与工具定义，
 * 生成系统注入节点与每轮助手生效上下文的快照和变化。
 */
import { useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, Copy } from 'lucide-react';
import type { TraceEntry } from '../../../shared/types.ts';
import { formatDateTime, formatNumber, formatTime } from './meta.ts';

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function messageOf(
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  return asRecord(raw.message);
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 仅出现在 system 消息 content 里的附加指令，与 sections 分区区分开。 */
const INSTRUCTIONS_KEY = '__instructions';

const SECTION_LABELS: Record<string, string> = {
  preamble: '角色与基础准则',
  addendum: '补充约束',
  project_context: '项目上下文（AGENTS.md 等）',
  skills: '技能说明',
  cwd: '工作目录',
  [INSTRUCTIONS_KEY]: '附加指令',
};

export type ContextSection = {
  key: string;
  label: string;
  text: string;
};

export type ContextTool = {
  name: string;
  description: string;
  parameters?: unknown;
};

export type InjectedContext = {
  sections: ContextSection[];
  tools: ContextTool[];
  totalChars: number;
  searchText: string;
};

export type ContextDiff = {
  initial: boolean;
  changed: boolean;
  addedSections: string[];
  changedSections: string[];
  removedSections: string[];
  addedTools: string[];
  changedTools: string[];
  removedTools: string[];
  summary: string;
  searchText: string;
};

export type ContextInfo = {
  context: InjectedContext;
  diff: ContextDiff;
};

type ContextState = {
  sections: Map<string, string>;
  tools: Map<string, ContextTool>;
};

function sectionLabel(key: string): string {
  return SECTION_LABELS[key] ?? key;
}

function makeContext(state: ContextState): InjectedContext {
  const sections: ContextSection[] = [...state.sections.entries()].map(
    ([key, text]) => ({ key, label: sectionLabel(key), text }),
  );
  const tools = [...state.tools.values()];
  const totalChars = sections.reduce((sum, item) => sum + item.text.length, 0);
  const searchText = [
    ...sections.map((item) => `${item.label}\n${item.key}\n${item.text}`),
    ...tools.map(
      (tool) =>
        `${tool.name}\n${tool.description}\n${pretty(tool.parameters ?? {})}`,
    ),
  ]
    .join('\n')
    .toLowerCase();
  return { sections, tools, totalChars, searchText };
}

function toolFingerprint(tool: ContextTool): string {
  return `${tool.description}\n${pretty(tool.parameters ?? {})}`;
}

function emptyDiff(): ContextDiff {
  return {
    initial: false,
    changed: false,
    addedSections: [],
    changedSections: [],
    removedSections: [],
    addedTools: [],
    changedTools: [],
    removedTools: [],
    summary: '',
    searchText: '',
  };
}

function diffState(
  prev: ContextState,
  next: ContextState,
  initial: boolean,
): ContextDiff {
  const diff = emptyDiff();
  diff.initial = initial;
  for (const [key, text] of next.sections) {
    const before = prev.sections.get(key);
    if (before === undefined) diff.addedSections.push(key);
    else if (before !== text) diff.changedSections.push(key);
  }
  for (const key of prev.sections.keys()) {
    if (!next.sections.has(key)) diff.removedSections.push(key);
  }
  for (const [name, tool] of next.tools) {
    const before = prev.tools.get(name);
    if (!before) diff.addedTools.push(name);
    else if (toolFingerprint(before) !== toolFingerprint(tool)) {
      diff.changedTools.push(name);
    }
  }
  for (const name of prev.tools.keys()) {
    if (!next.tools.has(name)) diff.removedTools.push(name);
  }
  const parts: string[] = [];
  const sectionDelta = [
    diff.addedSections.length ? `+${diff.addedSections.length}` : '',
    diff.changedSections.length ? `~${diff.changedSections.length}` : '',
    diff.removedSections.length ? `-${diff.removedSections.length}` : '',
  ].filter(Boolean);
  if (sectionDelta.length > 0) {
    parts.push(`系统提示词 ${sectionDelta.join(' ')}`);
  }
  const toolDelta = [
    diff.addedTools.length ? `+${diff.addedTools.length}` : '',
    diff.changedTools.length ? `~${diff.changedTools.length}` : '',
    diff.removedTools.length ? `-${diff.removedTools.length}` : '',
  ].filter(Boolean);
  if (toolDelta.length > 0) parts.push(`工具 ${toolDelta.join(' ')}`);
  diff.changed =
    diff.addedSections.length > 0 ||
    diff.changedSections.length > 0 ||
    diff.removedSections.length > 0 ||
    diff.addedTools.length > 0 ||
    diff.changedTools.length > 0 ||
    diff.removedTools.length > 0;
  if (initial) {
    diff.summary = `首次注入：系统提示词 ${next.sections.size} 段 · 工具 ${next.tools.size} 个`;
  } else if (diff.changed) {
    diff.summary = `较上一轮：${parts.join(' · ')}`;
  } else {
    diff.summary = '与上一轮一致';
  }
  diff.searchText = [
    diff.addedSections.map((key) => `${key} ${sectionLabel(key)}`).join(' '),
    diff.changedSections.map((key) => `${key} ${sectionLabel(key)}`).join(' '),
    diff.removedSections.map((key) => `${key} ${sectionLabel(key)}`).join(' '),
    diff.addedTools.join(' '),
    diff.changedTools.join(' '),
    diff.removedTools.join(' '),
    diff.summary,
  ]
    .join('\n')
    .toLowerCase();
  return diff;
}

/** system 消息的 content 可以是字符串或文本块数组。 */
function systemContentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((item) => {
      if (typeof item === 'string') return item;
      const record = asRecord(item);
      return record && record.type === 'text' && typeof record.text === 'string'
        ? record.text
        : '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * 应用一份 system 载荷（增量补丁或压缩检查点）：
 * - content 非空时追加到附加指令；
 * - sections 按名称 patch，值为 null 表示删除；
 * - 工具先按 toolsRemoved 移除，再按 toolsAdded 新增（同名重定义保留新版本）。
 */
function applySystemPayload(
  payload: Record<string, unknown>,
  state: ContextState,
): boolean {
  let mutated = false;

  const content = systemContentText(payload.content).trim();
  if (content) {
    const existing = state.sections.get(INSTRUCTIONS_KEY);
    state.sections.set(
      INSTRUCTIONS_KEY,
      existing ? `${existing}\n\n${content}` : content,
    );
    mutated = true;
  }

  const rawSections = payload.sections;
  const recordSections = asRecord(rawSections);
  if (recordSections) {
    for (const [key, value] of Object.entries(recordSections)) {
      if (value === null) {
        if (state.sections.delete(key)) mutated = true;
      } else if (typeof value === 'string') {
        state.sections.set(key, value);
        mutated = true;
      }
    }
  } else if (Array.isArray(rawSections)) {
    for (const [i, item] of rawSections.entries()) {
      if (typeof item === 'string' && item) {
        state.sections.set(`section-${i}`, item);
        mutated = true;
      } else if (asRecord(item) && typeof item.text === 'string' && item.text) {
        const key =
          typeof item.key === 'string'
            ? item.key
            : typeof item.name === 'string'
              ? item.name
              : `section-${i}`;
        state.sections.set(key, item.text);
        mutated = true;
      }
    }
  }

  const removed = Array.isArray(payload.toolsRemoved)
    ? payload.toolsRemoved
    : [];
  for (const item of removed) {
    const name = typeof item === 'string' ? item : (asRecord(item)?.name ?? '');
    if (typeof name !== 'string' || !name) continue;
    if (state.tools.delete(name)) mutated = true;
  }

  const added = Array.isArray(payload.toolsAdded) ? payload.toolsAdded : [];
  for (const tool of added) {
    const record = asRecord(tool);
    if (!record || typeof record.name !== 'string' || !record.name) continue;
    state.tools.set(record.name, {
      name: record.name,
      description:
        typeof record.description === 'string' ? record.description : '',
      ...(record.parameters !== undefined
        ? { parameters: record.parameters }
        : {}),
    });
    mutated = true;
  }

  return mutated;
}

function applyContextMutation(entry: TraceEntry, state: ContextState): boolean {
  // 压缩条目携带压缩边界的完整检查点，替换之前的全部系统上下文。
  if (entry.type === 'compaction') {
    const checkpoint = asRecord(entry.raw.systemMessage);
    if (!checkpoint) return false;
    state.sections.clear();
    state.tools.clear();
    applySystemPayload(checkpoint, state);
    // 检查点整体替换旧上下文，即使检查点为空也视为一次注入。
    return true;
  }
  // 只有系统消息携带上下文注入；普通消息的文本不能混入系统提示词。
  if (entry.role !== 'system') return false;
  const message = messageOf(entry.raw);
  return applySystemPayload({ ...entry.raw, ...message }, state);
}

function cloneState(state: ContextState): ContextState {
  return {
    sections: new Map(state.sections),
    tools: new Map(state.tools),
  };
}

/**
 * 沿条目顺序动态累积上下文：
 * - 系统消息等注入点生成上下文节点快照（对比上一次注入）；
 * - 每个助手回合记录本轮生效上下文（对比上一轮助手）。
 */
export function buildContextTimeline(
  entries: TraceEntry[],
): Map<number, ContextInfo> {
  const result = new Map<number, ContextInfo>();
  const state: ContextState = { sections: new Map(), tools: new Map() };
  let hasInjection = false;
  let prevAssistant: ContextState | null = null;
  for (const entry of entries) {
    if (entry.type === 'session' || entry.type === 'session_info') continue;
    const before = cloneState(state);
    const mutated = applyContextMutation(entry, state);
    if (entry.role === 'system' || mutated) {
      const initial = !hasInjection && mutated;
      if (mutated) hasInjection = true;
      result.set(entry.index, {
        context: makeContext(state),
        diff: diffState(before, state, initial),
      });
    }
    if (entry.role === 'assistant') {
      const diff: ContextDiff = prevAssistant
        ? diffState(prevAssistant, state, false)
        : emptyDiff();
      result.set(entry.index, { context: makeContext(state), diff });
      prevAssistant = cloneState(state);
    }
  }
  return result;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span
      role="button"
      tabIndex={0}
      title="复制内容"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => undefined);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-[#2a2e30]"
    >
      {copied ? (
        <Check className="h-3 w-3 text-emerald-500" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
      复制
    </span>
  );
}

function Section({
  title,
  count,
  defaultOpen,
  testId,
  children,
}: {
  title: string;
  count?: string;
  defaultOpen?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <details
      {...(testId ? { 'data-testid': testId } : {})}
      open={defaultOpen}
      className="group rounded-md border border-zinc-200 bg-white dark:border-[#2c3039] dark:bg-[#1c1e1f]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2 py-1 text-[11px] text-zinc-600 dark:text-zinc-300">
        <ChevronRight className="h-3 w-3 shrink-0 transition-transform group-open:rotate-90" />
        <span className="font-medium">{title}</span>
        {count && (
          <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
            {count}
          </span>
        )}
      </summary>
      <div className="border-t border-zinc-200 px-2 py-2 dark:border-[#2c3039]">
        {children}
      </div>
    </details>
  );
}

export function ContextBody({
  info,
  needle,
}: {
  info: ContextInfo;
  needle: string;
}) {
  const { context, diff } = info;
  const match = (text: string): boolean =>
    !needle || text.toLowerCase().includes(needle);
  const matchedSections = context.sections.filter((section) =>
    match(`${section.label}\n${section.key}\n${section.text}`),
  );
  const matchedTools = context.tools.filter((tool) =>
    match(
      `${tool.name}\n${tool.description}\n${pretty(tool.parameters ?? {})}`,
    ),
  );
  // 搜索命中任一分段或工具时只展示命中项；完全未命中（例如只命中变化摘要）时展示全部。
  const hasMatch = matchedSections.length > 0 || matchedTools.length > 0;
  const sections = hasMatch ? matchedSections : context.sections;
  const tools = hasMatch ? matchedTools : context.tools;

  return (
    <div className="space-y-2">
      {diff.changed && (
        <div
          data-testid="trace-context-diff"
          className={`rounded-md border px-2 py-1 text-[10.5px] ${
            diff.initial
              ? 'border-sky-200 bg-sky-50/60 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/20 dark:text-sky-300'
              : 'border-amber-200 bg-amber-50/60 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300'
          }`}
        >
          {diff.summary}
          {!diff.initial && (
            <span className="ml-1 font-mono opacity-80">
              {[
                ...diff.addedSections.map((key) => `+${key}`),
                ...diff.changedSections.map((key) => `~${key}`),
                ...diff.removedSections.map((key) => `-${key}`),
                ...diff.addedTools.map((name) => `+工具:${name}`),
                ...diff.changedTools.map((name) => `~工具:${name}`),
                ...diff.removedTools.map((name) => `-工具:${name}`),
              ].join(' ')}
            </span>
          )}
        </div>
      )}
      {!diff.changed && !diff.initial && diff.summary && (
        <div className="text-[10.5px] text-zinc-500 dark:text-zinc-400">
          {diff.summary}
        </div>
      )}
      {context.sections.length === 0 && context.tools.length === 0 ? (
        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
          本轮没有注入系统提示词或工具定义。
        </div>
      ) : (
        <>
          <div data-testid="trace-context-sections" className="space-y-1.5">
            {sections.map((section) => (
              <details
                key={section.key}
                data-testid={`trace-context-section-${section.key}`}
                className="group rounded-md border border-zinc-200 bg-white dark:border-[#2c3039] dark:bg-[#1c1e1f]"
              >
                <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2 py-1 text-[11px]">
                  <ChevronRight className="h-3 w-3 shrink-0 text-zinc-400 transition-transform group-open:rotate-90" />
                  <span className="font-medium text-zinc-700 dark:text-zinc-200">
                    {section.label}
                  </span>
                  <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                    {section.key} · {formatNumber(section.text.length)} 字符
                  </span>
                  <span className="flex-1" />
                  <CopyButton text={section.text} />
                </summary>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words border-t border-zinc-200 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-zinc-600 dark:border-[#2c3039] dark:text-zinc-300">
                  {section.text}
                </pre>
              </details>
            ))}
          </div>
          {tools.length > 0 && (
            <Section
              title="工具定义"
              count={`${tools.length} 个`}
              testId="trace-context-tools"
            >
              <div className="space-y-1">
                {tools.map((tool) => (
                  <details
                    key={tool.name}
                    className="group/tool rounded border border-zinc-200 dark:border-[#2c3039]"
                  >
                    <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2 py-1 text-[11px]">
                      <ChevronRight className="h-3 w-3 shrink-0 text-zinc-400 transition-transform group-open/tool:rotate-90" />
                      <span className="font-mono font-medium text-emerald-700 dark:text-emerald-300">
                        {tool.name}
                      </span>
                      <span className="truncate text-zinc-500 dark:text-zinc-400">
                        {clip(tool.description, 90)}
                      </span>
                    </summary>
                    <div className="space-y-1.5 border-t border-zinc-200 px-2 py-1.5 dark:border-[#2c3039]">
                      {tool.description && (
                        <div className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                          {tool.description}
                        </div>
                      )}
                      {tool.parameters !== undefined && (
                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-50 p-1.5 font-mono text-[10.5px] leading-relaxed text-zinc-500 dark:bg-[#181a1b] dark:text-zinc-400">
                          {pretty(tool.parameters)}
                        </pre>
                      )}
                    </div>
                  </details>
                ))}
              </div>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

/** 动态上下文节点：系统提示词 / 工具定义注入条目。 */
export function ContextNodeRow({
  entry,
  info,
  expanded,
  selected,
  onToggle,
  needle,
}: {
  entry: TraceEntry;
  info: ContextInfo;
  expanded: boolean;
  selected: boolean;
  onToggle: (entry: TraceEntry) => void;
  needle: string;
}) {
  const { context, diff } = info;
  return (
    <div
      data-testid="trace-context-node"
      data-entry-index={entry.index}
      data-selected={selected ? 'true' : 'false'}
      data-expanded={expanded ? 'true' : 'false'}
      className={`border-b border-zinc-200/60 dark:border-[#24282a] ${
        expanded ? 'bg-violet-500/8 dark:bg-violet-500/15' : ''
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
        className="cursor-pointer px-3 py-2 hover:bg-zinc-200/50 dark:hover:bg-[#23272a]"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-zinc-400 dark:text-zinc-500">
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </span>
          <span className="rounded bg-violet-50 px-1.5 py-0.5 text-[10.5px] font-medium text-violet-600 dark:bg-violet-950/40 dark:text-violet-300">
            {entry.type === 'compaction' ? '上下文压缩' : '上下文注入'}
          </span>
          <span className="text-[11.5px] text-zinc-600 dark:text-zinc-300">
            系统提示词 {context.sections.length} 段 · 工具{' '}
            {context.tools.length} 个
          </span>
          {entry.type === 'compaction' && entry.summary && (
            <span className="max-w-[240px] truncate text-[11px] text-zinc-500 dark:text-zinc-400">
              {entry.summary}
            </span>
          )}
          {diff.changed && (
            <span
              data-testid="trace-context-node-diff"
              className={`rounded px-1.5 py-0.5 text-[10px] ${
                diff.initial
                  ? 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300'
                  : 'bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-300'
              }`}
            >
              {diff.summary}
            </span>
          )}
          <span className="flex-1" />
          <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
            #{entry.index} · {formatTime(entry.timestamp)}
          </span>
        </div>
      </div>
      {expanded && (
        <div className="space-y-2.5 border-t border-zinc-200 bg-zinc-50/70 px-3 py-2.5 dark:border-[#2c3039] dark:bg-[#181a1b]">
          <ContextBody info={info} needle={needle} />
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[10.5px] text-zinc-400 dark:text-zinc-500">
              <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
              原始条目
              <span className="font-mono">
                #{entry.index} · {formatDateTime(entry.timestamp)}
              </span>
            </summary>
            <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md border border-zinc-200 bg-white p-2 font-mono text-[10.5px] leading-relaxed text-zinc-500 dark:border-[#2c3039] dark:bg-[#1c1e1f] dark:text-zinc-400">
              {pretty(entry.raw)}
            </pre>
          </details>
        </div>
      )}
    </div>
  );
}
