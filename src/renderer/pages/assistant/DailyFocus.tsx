import { useEffect, useRef, useState } from 'react';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Sparkles,
} from 'lucide-react';
import { command, useResource, workStudio } from '../../shared/api/bridge.ts';
import { useLayout } from '../shell/domains/layout.ts';

const domain = 'dingtalk-oa';
type Card = {
  role: string;
  count: number;
  partial: boolean;
  late: number;
  meetings: number;
  next: string;
  picks: Array<{ title: string; reason: string }>;
};
type Focus = { id: string; card: Card; draft?: string };
function validCard(card: Card) {
  return (
    card &&
    typeof card.role === 'string' &&
    typeof card.next === 'string' &&
    typeof card.partial === 'boolean' &&
    [card.count, card.late, card.meetings].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
    Array.isArray(card.picks) &&
    card.picks.length <= 3 &&
    card.picks.every(
      (p) => typeof p?.title === 'string' && typeof p.reason === 'string',
    )
  );
}
function request<T>(id: string, operation: string, index?: number) {
  return command<T>(domain, domain, 'dailyContext', {
    workspaceId: workStudio()?.workspaceId,
    id,
    operation,
    ...(index === undefined ? {} : { index }),
  });
}

// 只接收当前工作区可见日清页的短期标记。焦点不写进会话，也不触发模型请求。
export function useDailyFocus(available: boolean) {
  const layout = useLayout();
  const visible = available && layout?.assistantVisible === true;
  useResource(domain, available ? 'events' : null, null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const active = useRef('');
  useEffect(() => {
    const api = workStudio();
    const ws = api?.workspaceId;
    if (!api || !ws || !visible) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function clear() {
      clearTimeout(timer);
      active.current = '';
      setFocus(null);
    }
    const off = api.onUpdate((update) => {
      if (
        update.type !== 'event' ||
        update.domain !== domain ||
        update.resource !== 'events'
      )
        return;
      if (
        ['accountChanging', 'nativeSwitching', 'nativeReset'].includes(
          update.event,
        )
      ) {
        clear();
        return;
      }
      const marker = update.data as {
        workspaceId?: string;
        id?: string;
      } | null;
      const id = marker?.id;
      if (
        marker?.workspaceId !== ws ||
        typeof id !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(id)
      )
        return;
      if (update.event === 'dailyFocus') {
        if (active.current !== id) clear();
        active.current = id;
        void request<Card>(id, 'read')
          .then((card) => {
            if (active.current !== id || !validCard(card)) return;
            setFocus((previous) => ({
              id,
              card,
              draft: previous?.id === id ? previous.draft : undefined,
            }));
            clearTimeout(timer);
            timer = setTimeout(clear, 95000);
          })
          .catch(() => {
            if (active.current === id) clear();
          });
      } else if (active.current === id && update.event === 'dailyBlur') clear();
      else if (active.current === id && update.event === 'dailyDraft') {
        void request<{ prompt?: string }>(id, 'takeDraft')
          .then(({ prompt }) => {
            if (
              active.current === id &&
              typeof prompt === 'string' &&
              prompt.length <= 600
            )
              setFocus((prev) =>
                prev?.id === id ? { ...prev, draft: prompt } : prev,
              );
          })
          .catch(() => undefined);
      }
    });
    // 助手可能晚于右侧页面打开或恢复。旧版插件继续显示原有对话。
    void request('', 'request').catch(() => undefined);
    return () => {
      off();
      if (active.current)
        void request(active.current, 'detach').catch(() => undefined);
      clear();
    };
  }, [visible]);
  if (!visible || !focus) return null;
  return {
    ...focus,
    locate: (index: number) =>
      void request(focus.id, 'locate', index).catch(() => {
        if (active.current === focus.id) setFocus(null);
      }),
    dismiss: () =>
      setFocus((prev) =>
        prev?.id === focus.id ? { ...prev, draft: undefined } : prev,
      ),
  };
}

export function DailyFocus({
  focus,
  compact,
  fill,
}: {
  focus: NonNullable<ReturnType<typeof useDailyFocus>>;
  compact: boolean;
  fill?: (prompt: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const { card, draft, locate, dismiss } = focus;
  const small = compact && collapsed;
  return (
    <section
      data-testid="daily-focus"
      aria-label="今日工作安排"
      className={`min-w-0 text-[13px] leading-5 break-words text-zinc-800 dark:text-zinc-100 ${compact ? 'mx-4 mt-2 max-h-[40%] shrink-0 overflow-auto' : 'mx-auto max-w-md'}`}
    >
      {!compact && (
        <div className="mb-3 flex items-center gap-2 font-semibold">
          <Sparkles
            size={17}
            className="text-indigo-600 dark:text-indigo-300"
          />
          Titan 助手
        </div>
      )}
      {!small && (
        <p className="mb-3">
          {card.partial ? '当前已读取' : '今天有'} <b>{card.count} 项待办</b>、
          <b>{card.meetings} 场会议</b>。
          {card.late > 0 && (
            <span className="text-red-700 dark:text-red-300">
              其中 {card.late} 项已逾期。
            </span>
          )}
          {card.partial && '仅按已同步内容排序。'}
        </p>
      )}
      <div className="rounded-xl border border-zinc-200 bg-white px-3 dark:border-zinc-700 dark:bg-[#232627]">
        <div className="flex items-center justify-between gap-2 py-2.5">
          {compact ? (
            <button
              type="button"
              className="flex items-center gap-1 font-semibold"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed(!collapsed)}
            >
              今日焦点
              {small ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            </button>
          ) : (
            <b>今日焦点</b>
          )}
          <button
            type="button"
            onClick={() => locate(-1)}
            className="flex items-center gap-1 text-xs text-indigo-700 dark:text-indigo-300"
            title="更改推荐岗位"
          >
            {card.role}
            <ChevronDown size={13} />
          </button>
        </div>
        {!small &&
          (card.picks.length ? (
            card.picks.map((p, i) => (
              <button
                type="button"
                key={i}
                onClick={() => locate(i)}
                className="flex w-full items-start gap-2 border-t border-zinc-100 py-3 text-left hover:bg-indigo-50 focus-visible:outline-2 dark:border-zinc-700 dark:hover:bg-indigo-400/10"
              >
                <span className="size-5 shrink-0 rounded-md bg-indigo-50 text-center text-xs leading-5 font-semibold text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-200">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{p.title}</span>
                  <span className="mt-1 block text-xs leading-5 text-zinc-600 dark:text-zinc-300">
                    {p.reason}
                  </span>
                </span>
                <ChevronRight
                  size={13}
                  className="mt-1 shrink-0 text-zinc-400"
                />
              </button>
            ))
          ) : (
            <p className="border-t border-zinc-100 py-3 text-xs dark:border-zinc-700">
              {card.partial
                ? '请在工作台核对同步状态。'
                : card.meetings
                  ? '暂无其他待办，请留意会议。'
                  : '今天的业务待办已清。'}
            </p>
          ))}
      </div>
      {!small && card.next && (
        <div className="mt-3 flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
          <CalendarClock size={15} className="shrink-0" />
          下一场 · {card.next}
        </div>
      )}
      {draft && (
        <div
          role="status"
          className="mt-3 rounded-lg bg-indigo-50 p-3 text-xs leading-5 dark:bg-indigo-400/10"
        >
          <b>待核对的助手指令</b>
          <p className="my-2 select-text break-all">{draft}</p>
          <button
            type="button"
            disabled={!fill}
            className="rounded bg-indigo-600 px-2 py-1 text-white disabled:opacity-60"
            onClick={() => {
              fill?.(draft);
              dismiss();
            }}
          >
            填入输入框
          </button>
          <button type="button" className="ml-3" onClick={dismiss}>
            取消
          </button>
        </div>
      )}
      {!compact && !draft && fill && (
        <div className="mt-5 flex flex-wrap gap-2 text-xs">
          {[
            [
              card.next && '准备会议',
              '请用 ledger-today 只读查看今天的下一场会议，帮我整理会前准备和议程。',
            ],
            [
              card.count ? '梳理跟进项' : '总结今天',
              '请用 ledger-today 只读梳理今日已办、需跟进事项和卡点，注明未能读取的来源。',
            ],
          ].map(
            ([name, prompt]) =>
              name &&
              prompt && (
                <button
                  key={name}
                  type="button"
                  className="rounded-full border border-zinc-200 px-3 py-1.5 hover:bg-indigo-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  onClick={() => fill(prompt)}
                >
                  {name}
                </button>
              ),
          )}
        </div>
      )}
    </section>
  );
}
