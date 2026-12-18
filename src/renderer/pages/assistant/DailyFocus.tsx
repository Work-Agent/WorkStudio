import { useEffect, useRef, useState } from 'react';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Sparkles,
} from 'lucide-react';
import { command, workStudio } from '../../shared/api/bridge.ts';
import { parsePluginUrl, workUrl } from '../../../shared/pages.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import {
  dailyRef,
  dingTalk as domain,
  openDaily,
  type Card,
  useTodaySummary,
  validCard,
} from '../../shared/domains/daily.ts';
import { useLayout } from '../shell/domains/layout.ts';
import { useViews } from '../shell/domains/views.ts';

type Focus = { id: string; card: Card; draft?: string };
function request<T>(id: string, operation: string, index?: number) {
  return command<T>(domain, domain, 'dailyContext', {
    workspaceId: workStudio()?.workspaceId,
    id,
    operation,
    ...(index === undefined ? {} : { index }),
  });
}

// 只接收当前工作区可见日清页的短期标记。焦点不写进会话，也不触发模型请求。
function usePageFocus(session: number) {
  const [focus, setFocus] = useState<Focus | null>(null);
  const active = useRef('');
  useEffect(() => {
    const api = workStudio();
    const ws = api?.workspaceId;
    if (!api || !ws || !session) return;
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
  }, [session]);
  if (!session || !focus) return null;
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

const actions = {
  email: [
    '梳理邮件',
    '请只读梳理当前邮件的要点、需要我回复的问题和截止时间，不发送邮件。',
  ],
  approval: [
    '核对审批',
    '请只读核对当前审批的申请事项、关键依据和需要我确认的风险，不代为提交。',
  ],
  web: [
    '总结网页',
    '请只读总结当前网页的要点，列出与我相关的下一步，不执行网页操作。',
  ],
} as const;

type Target = { pick?: Card['picks'][number] };

export function useDailyFocus(session: number) {
  const visible = useLayout()?.assistantVisible === true;
  const view = useViews().find((v) => v.active);
  const page = view && parsePluginUrl(view.url);
  const home = view?.url === workUrl('welcome');
  const today = page?.id === domain && page.ref === dailyRef;
  const action =
    view?.type === 'browser'
      ? actions.web
      : page?.kind !== 'content'
        ? undefined
        : page.id === 'email'
          ? actions.email
          : page.id === domain && !page.ref?.startsWith('dingtalk-oa://ledger/')
            ? actions.approval
            : undefined;
  const [expanded, setExpanded] = useState(false);
  const pending = useRef<Target | null>(null);
  const live = usePageFocus(visible && today ? session : 0);
  const summary = useTodaySummary(
    session,
    visible && (home || (!!action && expanded)),
  );

  useEffect(() => {
    setExpanded(false);
  }, [view?.id]);
  useEffect(() => {
    const api = workStudio();
    if (!api || !session) return;
    const off = api.onUpdate((update) => {
      if (
        update.type === 'event' &&
        update.domain === domain &&
        ['accountChanging', 'nativeSwitching', 'nativeReset'].includes(
          update.event,
        )
      )
        pending.current = null;
    });
    return () => {
      off();
      pending.current = null;
    };
  }, [session]);
  useEffect(() => {
    const target = pending.current;
    if (!today || !target) {
      pending.current = null;
      return;
    }
    // 日清页可能停在收件箱、设置或未保存的便签，不强制重载。
    const timer = setTimeout(() => {
      if (pending.current !== target) return;
      pending.current = null;
      notifyError('请在今日日清切到「今日」，核对最新清单。', 'assistant');
    }, 8000);
    return () => clearTimeout(timer);
  }, [today]);
  useEffect(() => {
    const target = pending.current;
    if (!target || !today || !live) return;
    // 右侧可能先返回本机清单，再合入审批。按内容核对后再定位，避免排序变化时误开另一项。
    const { pick } = target;
    const matches = live.card.picks
      .map((item, index) =>
        item.title === pick?.title && item.reason === pick.reason ? index : -1,
      )
      .filter((index) => index >= 0);
    if (pick && matches.length === 0 && live.card.partial) return;
    pending.current = null;
    if (!pick || matches.length === 1) live.locate(matches[0] ?? -1);
    else notifyError('清单已更新，请在今日工作台重新选择。', 'assistant');
  }, [today, live?.id]);

  if (!visible || !session) return null;
  if (today)
    return (
      live && {
        ...live,
        action: undefined,
        status: null,
        toggle: undefined,
        expanded: true,
      }
    );
  if (!home && !action) return null;
  if (!summary && !action) return null;
  const card = typeof summary === 'object' ? summary : null;
  return {
    card,
    status: typeof summary === 'string' ? summary : null,
    action,
    expanded: home || expanded,
    toggle: action ? () => setExpanded((value) => !value) : undefined,
    draft: undefined,
    dismiss: () => undefined,
    locate: (index: number) => {
      pending.current = card ? { pick: card.picks[index] } : null;
      void openDaily().catch(() => {
        pending.current = null;
        notifyError('暂时无法打开今日日清，请检查钉钉插件。', 'assistant');
      });
    },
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
  const { card, draft, locate, dismiss, action, expanded, toggle } = focus;
  const small = !action && compact && collapsed;
  const controls = action && (
    <div className="flex items-center justify-between gap-2 text-xs font-medium">
      {fill && (
        <button
          type="button"
          onClick={() => fill(action[1])}
          className="rounded-md bg-indigo-50 px-3 py-2 text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-950 dark:text-indigo-200"
        >
          {action[0]}
        </button>
      )}
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        className="flex items-center gap-1 rounded-md px-2 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800"
      >
        今日焦点{' '}
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
    </div>
  );
  if (!expanded || !card)
    return (
      <div className={compact ? 'mx-4 mt-2' : 'mx-auto max-w-md'}>
        {controls}
        {expanded &&
          (focus.status === 'loading' ? (
            <p role="status" className="py-3 text-sm text-zinc-500">
              正在读取今日焦点…
            </p>
          ) : (
            <button
              type="button"
              className="py-3 text-sm text-indigo-600 dark:text-indigo-300"
              onClick={() => locate(0)}
            >
              {focus.status === 'failed'
                ? '今日焦点读取失败，打开今日日清重试'
                : '查看今日日清'}
            </button>
          ))}
      </div>
    );
  return (
    <section
      data-testid="daily-focus"
      aria-label="今日工作安排"
      className={`min-w-0 text-[13px] leading-5 break-words text-zinc-800 dark:text-zinc-100 ${compact ? 'mx-4 mt-2 max-h-[40%] shrink-0 overflow-auto' : 'mx-auto max-w-md'}`}
    >
      {controls}
      {!compact && !action && (
        <div className="mb-3 flex items-center gap-2 font-semibold">
          <Sparkles
            size={17}
            className="text-indigo-600 dark:text-indigo-300"
          />
          Titan 助手
        </div>
      )}
      {!small && (
        <p className={compact ? 'my-1.5 text-xs' : 'mb-3'}>
          {card.partial ? '当前已读取' : '今天有'} <b>{card.count} 项待办</b>、
          <b>{card.meetings} 场会议</b>。
          {card.late > 0 && (
            <span className="text-red-700 dark:text-red-300">
              其中 {card.late} 项已逾期。
            </span>
          )}
          {card.partial && (
            <span className="ml-1 text-xs text-zinc-500 dark:text-zinc-400">
              仅按已同步内容排序
            </span>
          )}
        </p>
      )}
      <div className="rounded-xl border border-zinc-200 bg-white px-3 dark:border-zinc-700 dark:bg-[#232627]">
        <div className="flex items-center justify-between gap-2 py-2.5">
          {compact && !action ? (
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
                title={p.title + ' · ' + p.reason}
                className={`flex w-full items-start gap-2 border-t border-zinc-100 text-left hover:bg-indigo-50 focus-visible:outline-2 dark:border-zinc-700 dark:hover:bg-indigo-400/10 ${compact ? 'py-1.5' : 'py-3'}`}
              >
                <span className="size-5 shrink-0 rounded-md bg-indigo-50 text-center text-xs leading-5 font-semibold text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-200">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={
                      compact
                        ? 'block truncate font-medium'
                        : 'line-clamp-2 font-semibold'
                    }
                  >
                    {p.title}
                  </span>
                  <span
                    className={
                      compact
                        ? 'sr-only'
                        : 'mt-1 line-clamp-1 text-xs leading-5 text-zinc-600 dark:text-zinc-300'
                    }
                  >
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
          <span className="truncate" title={card.next}>
            下一场 · {card.next}
          </span>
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
