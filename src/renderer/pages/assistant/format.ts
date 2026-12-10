/** 助手视图的纯格式化函数。 */
import type {
  ContextUsageView,
  ParsedMessage,
  SessionMeta,
} from '../../../shared/types.ts';

export function tabLabel(sessions: SessionMeta[], path: string): string {
  const name = sessions.find((s) => s.path === path)?.name;
  if (name) return name;
  const base = path.split(/[/\\]/).pop() ?? path;
  return base.replace(/\.jsonl?$/i, '').slice(0, 24) || '会话';
}

/** token 简写（↑/↓ 状态行）。 */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/** 上下文占用到多少开始提示（接近压缩阈值再变色，平时保持安静）。 */
export const CONTEXT_WARN_PERCENT = 85;

/** 上下文窗口容量简写（状态行分母：1.0M / 200k）。 */
export function formatContextWindow(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1000)}k`;
}

/** 状态行里的上下文占用：`9.1%/1.0M`；占用未知时只给窗口。 */
export function contextStatusText(usage: ContextUsageView): string {
  const window = formatContextWindow(usage.contextWindow);
  if (usage.tokens == null || usage.percent == null) return `--/${window}`;
  return `${usage.percent.toFixed(1)}%/${window}`;
}

/** 上下文占用的悬浮说明（具体 token 数给需要精确值的时候）。 */
export function contextStatusTitle(usage: ContextUsageView): string {
  const window = usage.contextWindow.toLocaleString();
  if (usage.tokens == null || usage.percent == null) {
    return `上下文占用未知（压缩后尚未产生新用量）· 窗口 ${window} tokens`;
  }
  return `上下文 ${usage.tokens.toLocaleString()} / ${window} tokens（${usage.percent.toFixed(1)}%）`;
}

/** 工具调用参数的单行预览（折叠摘要行用；截断到 80 字符）。 */
export function argsPreview(args: unknown): string {
  let text: string;
  if (typeof args === 'string') {
    text = args;
  } else if (args && typeof args === 'object') {
    // 对象取前几个原始字段值，比整段 JSON 更可读
    const parts = Object.values(args as Record<string, unknown>)
      .filter((value) => typeof value === 'string' || typeof value === 'number')
      .map((value) => String(value));
    text = parts.join(' · ') || JSON.stringify(args);
  } else {
    text = args == null ? '' : String(args);
  }
  text = text.replace(/\s+/g, ' ').slice(0, 80);
  // 空参数 / 空容器没有信息量，不显示预览
  return text === '{}' || text === '[]' ? '' : text;
}

/** 结果正文的展示过滤：空白或空容器（{} / []）视为无内容。 */
export function resultBody(result: string | undefined): string {
  const text = result?.trim() ?? '';
  return text === '{}' || text === '[]' ? '' : text;
}

function savedPageRef(result: string): string | null {
  if (!result) return null;
  try {
    const parsed = JSON.parse(result) as {
      ref?: unknown;
      details?: { ref?: unknown };
    } | null;
    const ref = parsed?.ref ?? parsed?.details?.ref;
    return typeof ref === 'string' && /^sites:\/\/[^/]+\/.+\.md$/.test(ref)
      ? ref
      : null;
  } catch {
    return null;
  }
}

export function conversationActivity(
  messages: readonly ParsedMessage[],
  running: boolean,
): { progress: string; savedPages: Map<number, string[]> } {
  const savedPages = new Map<number, string[]>();
  let refs = new Set<string>();
  let lastReply = -1;
  let progress = '正在处理…';
  const finishTurn = (): void => {
    if (lastReply >= 0 && refs.size) savedPages.set(lastReply, [...refs]);
    refs = new Set<string>();
    lastReply = -1;
    progress = '正在处理…';
  };

  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') {
      finishTurn();
      continue;
    }
    lastReply = index;
    for (const block of message.blocks) {
      if (block.type !== 'tool') continue;
      if (block.toolName === 'browser_save') {
        const ref = savedPageRef(block.result);
        if (ref) refs.add(ref);
        progress = ref ? '正在整理结果…' : '正在保存网页…';
      } else if (block.toolName === 'browser_open') {
        progress = '正在打开网页…';
      } else if (block.toolName.startsWith('browser_')) {
        progress = '正在浏览网页…';
      } else if (block.toolName === 'web_search') {
        progress = '正在查找网页…';
      }
    }
  }
  if (!running) finishTurn();
  return { progress, savedPages };
}
