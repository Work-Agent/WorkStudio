import { useEffect, useState } from 'react';
import { ClipboardCheck, ChevronRight } from 'lucide-react';
import { command, workStudio } from '../../shared/api/bridge.ts';

const domain = 'dingtalk-oa';
export const todosRef = 'dingtalk-oa://ledger/todos';
const groups = [
  ['approval', '钉钉审批'],
  ['finance', '财务报销'],
  ['attendance', '考勤事项'],
  ['other', '其他待办'],
] as const;
type Category = (typeof groups)[number][0];
type Summary =
  | {
      state: 'ready' | 'partial';
      counts: Record<Category | 'today' | 'overdue', number>;
    }
  | { state: 'loading' | 'disconnected' | 'unavailable' };

function useSummary() {
  const [summary, setSummary] = useState<Summary>({ state: 'loading' });
  useEffect(() => {
    const bridge = workStudio();
    if (!bridge) return;
    // 切换账号、隐藏窗口或卸载后，不接收上一轮查询的结果。
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscribed = false;
    function clear(state: 'loading' | 'disconnected' = 'loading') {
      clearTimeout(timer);
      revision++;
      setSummary({ state });
    }
    async function refresh() {
      if (!subscribed || document.hidden) return;
      clearTimeout(timer);
      const request = ++revision;
      try {
        const result = await command<Summary>(
          domain,
          domain,
          'todoSummary',
          {},
        );
        if (request === revision) setSummary(result);
      } catch {
        if (request === revision) setSummary({ state: 'unavailable' });
      }
      if (request === revision) timer = setTimeout(() => void refresh(), 60000);
    }
    const off = bridge.onUpdate((update) => {
      if (
        update.type !== 'event' ||
        update.domain !== domain ||
        update.resource !== 'events'
      )
        return;
      if (
        update.event === 'accountChanging' ||
        update.event === 'nativeSwitching'
      )
        clear();
      if (update.event === 'nativeReset') clear('disconnected');
      if (
        update.event === 'accountChanged' ||
        update.event === 'nativeConnected'
      ) {
        clear();
        void refresh();
      }
    });
    function visibility() {
      if (document.hidden) clear();
      else void refresh();
    }
    document.addEventListener('visibilitychange', visibility);
    let disposed = false;
    void bridge
      .subscribe(domain, 'events')
      .then(() => {
        if (disposed) return;
        subscribed = true;
        void refresh();
      })
      .catch(() => {
        if (!disposed) setSummary({ state: 'unavailable' });
      });
    return () => {
      disposed = true;
      revision++;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      off();
      bridge.unsubscribe(domain, 'events');
    };
  }, []);
  return summary;
}

export function DingTodos({
  open,
  related,
}: {
  open: (ref: string, title: string) => void;
  related?: () => void;
}) {
  const summary = useSummary();
  const counts = 'counts' in summary ? summary.counts : undefined;
  const disconnected = summary.state === 'disconnected';
  const total = counts && groups.reduce((sum, [key]) => sum + counts[key], 0);
  const status = disconnected
    ? '连接钉钉'
    : summary.state === 'loading'
      ? '正在核对…'
      : summary.state === 'unavailable'
        ? '统计暂不可用'
        : summary.state === 'partial'
          ? '仅显示已核实的待办'
          : '';
  return (
    <div className="home-ding" aria-label="钉钉待办">
      <div className="home-row">
        <button
          className="ding-open"
          onClick={() =>
            disconnected
              ? open('dingtalk-oa://overview', '流程总览')
              : open(todosRef, '钉钉原生待办')
          }
        >
          <i className="purple">
            <ClipboardCheck size={19} />
          </i>
          <span>
            钉钉待办 {total}
            {status && <small>{status}</small>}
          </span>
        </button>
        {!!counts?.overdue && (
          <button
            className="ding-late"
            onClick={() => open(todosRef + '/overdue', '已逾期')}
          >
            已逾期 {counts.overdue}
          </button>
        )}
        {!!counts?.today && (
          <button onClick={() => open(todosRef + '/today', '今日截止')}>
            今日截止 {counts.today}
          </button>
        )}
        {related && (
          <button className="ding-related" onClick={related}>
            与我相关的审批
            <ChevronRight size={14} />
          </button>
        )}
      </div>
      {counts && !!total && (
        <div className="ding-groups">
          {groups.map(
            ([key, label]) =>
              counts[key] > 0 && (
                <button
                  key={key}
                  onClick={() => open(todosRef + '/' + key, label)}
                >
                  {label} <b>{counts[key]}</b>
                </button>
              ),
          )}
        </div>
      )}
    </div>
  );
}
