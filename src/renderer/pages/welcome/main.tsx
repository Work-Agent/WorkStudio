import { useEffect, useState, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import {
  CalendarCheck,
  ChevronRight,
  ClipboardCheck,
  Cpu,
  FileText,
  FileSpreadsheet,
  FolderOpen,
  KeyRound,
  Presentation,
  Settings,
  Sparkles,
} from 'lucide-react';
import type { ResourceNode, ResourceGroup } from '../../../shared/resources.ts';
import type { SessionMeta } from '../../../shared/types.ts';
import { command, useResourceReady } from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import {
  runSimbalinkAction,
  useSimbalinkAccount,
} from '../../shared/domains/simbalink.ts';
import { ToastHost } from '../../shared/domains/toast-host.tsx';
import {
  useWindowWorkspaceId,
  useWorkspaces,
} from '../../shared/domains/workspaces.ts';
import {
  openResourceNode,
  useResourceForest,
} from '../../shared/domains/resources.ts';
import { useOpenTask } from '../shell/domains/tasks.ts';
import { formatTime } from '../shell/components/sidebar/time.ts';
import '../../shared/styles/index.css';
import {
  dailyRef,
  useDingTalkSession,
  useTodaySummary,
} from '../../shared/domains/daily.ts';
import { useLayout } from '../shell/domains/layout.ts';
import { startRendererProfile } from '../../shared/diagnostics/profile.ts';
import { DingTodos, todosRef } from './DingTodos.tsx';
import './home.css';

const logoUrl = new URL('../../../../build/icon.svg', import.meta.url).href;

function run(task: Promise<unknown>) {
  void task.catch((error: unknown) =>
    notifyError(
      error instanceof Error ? error.message : String(error),
      'welcome',
    ),
  );
}
function timestamp(node: ResourceNode) {
  const time = node.meta?.updatedAt;
  return typeof time === 'number'
    ? time
    : typeof time === 'string'
      ? Date.parse(time) || 0
      : 0;
}

function recentNodes(groups: ResourceGroup[], id: string, limit: number) {
  const nodes: ResourceNode[] = [];
  function collect(node: ResourceNode) {
    if (node.state?.disabled) return;
    if (node.type === 'dir') node.children?.forEach(collect);
    else if (id !== 'email' || node.meta?.unread === true) nodes.push(node);
  }
  for (const group of groups)
    if (group.definitionId === id && group.state === 'ready')
      group.roots.forEach(collect);
  return nodes.sort((a, b) => timestamp(b) - timestamp(a)).slice(0, limit);
}

function Greeting() {
  const { account, ready } = useSimbalinkAccount();
  const [date, setDate] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setDate(new Date());
    const timer = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);
  const hour = date.getHours();
  const greeting =
    hour < 6
      ? '凌晨好'
      : hour < 12
        ? '上午好'
        : hour < 14
          ? '中午好'
          : hour < 18
            ? '下午好'
            : '晚上好';
  const name =
    ready &&
    account?.configured &&
    account.connectionState !== 'expired' &&
    account.connectionState !== 'authorizing'
      ? account.accountDisplayName?.trim()
      : '';
  return (
    <div className="hero">
      <svg
        className="mountains"
        aria-hidden
        viewBox="0 0 660 156"
        preserveAspectRatio="none"
      >
        <circle cx="522" cy="87" r="58" fill="#a5bcff" opacity=".18" />
        <circle
          cx="522"
          cy="87"
          r="49"
          fill="var(--biz-surface)"
          opacity=".8"
        />
        <path
          fill="#d8e4fc"
          d="M0 154L180 117 197 115 236 95 255 101 297 71 333 90 366 66 372 67 377 60 405 80 420 93 449 79 504 112 595 57 660 85V156H0Z"
        />
        <path
          fill="#b7cdf8"
          d="M0 156L201 126 222 124 265 96 287 113 322 88 336 91 367 73 404 95 431 83 449 66 478 88 495 92 526 107 555 79 563 83 592 61 607 64 660 39V156Z"
        />
        <path
          fill="#91aff0"
          d="M0 156L230 134 251 126 283 132 323 108 363 122 422 96 450 84 478 101 501 102 529 119 559 97 576 96 609 78 637 95 660 99V156Z"
        />
        <path
          fill="#708fdd"
          d="M0 156L293 149 337 142 382 128 397 130 447 107 503 128 549 109 574 104 609 91 632 68 660 79V156Z"
        />
        <path
          fill="#506fc6"
          d="M401 156L510 138 533 138 585 118 606 126 660 105V156Z"
        />
        <path
          d="M244 101 C330 38 430 68 502 41"
          stroke="#6482d9"
          fill="none"
          strokeDasharray="3 5"
          strokeWidth="1.2"
        />
        <image href={logoUrl} x="490" y="14" width="54" height="54" />
      </svg>
      <div className="home-salute" data-testid="home-greeting">
        {greeting}
        {name && '，' + name}
      </div>
      <h1>
        今日工作{' '}
        <span>
          {date.toLocaleDateString('zh-CN', {
            month: 'long',
            day: 'numeric',
            weekday: 'long',
          })}
        </span>
      </h1>
    </div>
  );
}

function Welcome() {
  const workspaceId = useWindowWorkspaceId();
  const { list, open } = useWorkspaces();
  const { account, ready } = useSimbalinkAccount();
  const groups = useResourceForest();
  const { value, ready: tasksReady } = useResourceReady<{
    workspaceId?: string;
    items?: SessionMeta[];
  }>('agent', workspaceId ? workspaceId + '/sessions' : null, {});
  const tasks = value.workspaceId === workspaceId ? (value.items ?? []) : [];
  const replies = tasks.filter((item) => item.reply);
  const [showAll, setShowAll] = useState(false);
  const openTask = useOpenTask();
  const docs = useMemo(
    () => recentNodes(groups, 'docs', showAll ? 10 : 2),
    [groups, showAll],
  );
  const emails = useMemo(() => recentNodes(groups, 'email', 2), [groups]);
  const ding = groups.find(
    (group) =>
      group.definitionId === 'dingtalk-oa-today' && group.state === 'ready',
  );
  const daily = ding?.roots.find((n) => n.meta?.ref === dailyRef);
  const session = useDingTalkSession();
  const layout = useLayout();
  const focus = useTodaySummary(
    session,
    !!daily && layout?.assistantVisible === false,
  );
  const related = ding?.roots.find(
    (n) => n.meta?.ref === 'dingtalk-oa://related',
  );
  const todos = ding?.roots.find(
    (n) =>
      n.meta?.ref === todosRef &&
      n.meta.todoSummary === true &&
      !n.state?.disabled,
  );
  const inbox = [todos, daily, related].filter(
    (n): n is ResourceNode => !!n && !n.state?.disabled,
  );
  const authorizing = account?.connectionState === 'authorizing';
  const expired = account?.connectionState === 'expired';
  const login = ready && (!account?.configured || expired || authorizing);
  const pickWorkspace = async () => {
    const path = await command<string | null>(
      'shell',
      'native',
      'pickDirectory',
      {},
    );
    if (path) await open(path);
  };
  const page = (pageId: string) =>
    run(command('settings', 'pages', 'open', { pageId }));
  return (
    <main data-testid="welcome-page" className="titan-home">
      <div className="home-inner">
        <Greeting />
        {daily && focus && (
          <section data-testid="home-daily-focus" aria-label="今日焦点">
            <h2>
              今日焦点
              <button
                className="flex items-center gap-1 text-sm font-normal text-[var(--blue)]"
                type="button"
                onClick={() => run(openResourceNode(daily))}
              >
                今日日清 <ChevronRight size={14} />
              </button>
            </h2>
            {typeof focus === 'string' ? (
              <p role="status" className="mt-2 text-sm text-[var(--muted)]">
                {focus === 'loading'
                  ? '正在读取…'
                  : '暂时无法读取，请在今日日清核对同步状态。'}
              </p>
            ) : (
              <>
                <p className="mt-1 text-sm text-[var(--muted)]">
                  {focus.partial ? '仅按已同步内容排序 · ' : ''}
                  {focus.count} 项待办
                  {focus.late > 0 && (
                    <span className="text-red-600 dark:text-red-400">
                      {' '}
                      · {focus.late} 项逾期
                    </span>
                  )}{' '}
                  · {focus.meetings} 场会议
                </p>
                <ol>
                  {focus.picks.map((item, index) => (
                    <li
                      key={index}
                      className="flex items-center gap-3 border-b border-[var(--line)] py-2"
                    >
                      <span className="rounded-md bg-[var(--pale)] px-2 font-medium text-[var(--blue)]">
                        {index + 1}
                      </span>
                      <span className="min-w-0">
                        <b className="block truncate font-medium">
                          {item.title}
                        </b>
                        <small className="block truncate text-[var(--muted)]">
                          {item.reason}
                        </small>
                      </span>
                    </li>
                  ))}
                </ol>
                {focus.next && (
                  <div className="mt-2 flex items-center gap-2 text-sm text-[var(--muted)]">
                    <CalendarCheck size={15} className="shrink-0" />
                    <span className="truncate" title={focus.next}>
                      下一场 · {focus.next}
                    </span>
                  </div>
                )}
              </>
            )}
          </section>
        )}
        {login && (
          <button
            className="home-row login"
            data-testid="welcome-login-simbalink"
            onClick={() => void runSimbalinkAction('openLogin')}
          >
            <KeyRound size={17} />
            <span>
              {authorizing
                ? '返回扫码登录'
                : expired
                  ? '重新登录 Simbalink'
                  : '登录 Simbalink'}
              <small>使用钉钉扫码连接公司模型</small>
            </span>
            <ChevronRight size={15} />
          </button>
        )}
        {(inbox.length > 0 || !emails.length) && (
          <section>
            {inbox.map((node) => {
              if (node === todos)
                return (
                  <DingTodos
                    session={session}
                    key={workspaceId + node.key + session}
                    open={(ref, title) =>
                      run(
                        openResourceNode({
                          key: ref,
                          type: 'item',
                          title,
                          meta: { ref },
                        }),
                      )
                    }
                  />
                );
              const Icon = node === daily ? CalendarCheck : ClipboardCheck;
              return (
                <button
                  className="home-row"
                  key={node.key}
                  onClick={() => run(openResourceNode(node))}
                >
                  <i
                    className={
                      node === daily ? 'teal' : node === related ? 'purple' : ''
                    }
                  >
                    <Icon size={19} />
                  </i>
                  <span>
                    {node === related ? '与我相关的审批' : node.title}
                    {node.subtitle && <small>{node.subtitle}</small>}
                  </span>
                  {node === related && node.badge ? (
                    <em>待审批 {node.badge}</em>
                  ) : node.meta?.unread === true ? (
                    <em>未读</em>
                  ) : null}
                  {timestamp(node) > 0 && (
                    <time>{formatTime(timestamp(node))}</time>
                  )}
                  <ChevronRight size={15} />
                </button>
              );
            })}
            {!inbox.length && !emails.length && (
              <button className="home-row" onClick={() => page('plugins')}>
                <i>
                  <CalendarCheck size={18} />
                </i>
                <span>
                  查看业务应用<small>在插件管理中配置钉钉和邮件</small>
                </span>
                <ChevronRight size={15} />
              </button>
            )}
          </section>
        )}
        {emails.length > 0 && (
          <section>
            <h2>最近未读</h2>
            {emails.map((node) => (
              <button
                className="home-row unread"
                key={node.key}
                onClick={() => run(openResourceNode(node))}
              >
                <i aria-hidden />
                <span>{node.title}</span>
                {node.subtitle && <small>{node.subtitle}</small>}
                {timestamp(node) > 0 && (
                  <time>{formatTime(timestamp(node))}</time>
                )}
              </button>
            ))}
          </section>
        )}
        <section>
          <h2>
            最近修改
            {(groups.find((g) => g.definitionId === 'docs')?.count ?? 0) >
              2 && (
              <button
                onClick={() => setShowAll(!showAll)}
                aria-expanded={showAll}
              >
                {showAll ? '收起' : '更多文档'}
                <ChevronRight size={14} />
              </button>
            )}
          </h2>
          <div className="home-docs">
            {docs.map((node) => {
              const spreadsheet = /\.(xlsx?|csv)$/i.test(node.title);
              const slides = /\.pptx?$/i.test(node.title);
              const Icon = spreadsheet
                ? FileSpreadsheet
                : slides
                  ? Presentation
                  : FileText;
              return (
                <button
                  className="home-row"
                  key={node.key}
                  title={String(node.meta?.relativePath ?? node.title)}
                  onClick={() => run(openResourceNode(node))}
                >
                  <i className={spreadsheet ? 'teal' : slides ? 'orange' : ''}>
                    <Icon size={21} />
                  </i>
                  <span>
                    {node.title}
                    <small>
                      {timestamp(node) > 0
                        ? '修改于 ' + formatTime(timestamp(node))
                        : '本地文档'}
                    </small>
                  </span>
                </button>
              );
            })}
          </div>
          {!docs.length && <p>当前工作区暂无可继续的本地文档。</p>}
        </section>
        <section>
          <h2>AI 工作成果</h2>
          {replies.slice(0, 4).map((task) => (
            <button
              key={task.path}
              className="home-row"
              onClick={() => openTask(task.path)}
              title={task.reply}
            >
              <i>
                <Sparkles size={17} />
              </i>
              <span>
                {task.name}
                <small>{task.reply}</small>
              </span>
              <time>{formatTime(task.updatedAt ?? task.createdAt)}</time>
              <ChevronRight size={15} />
            </button>
          ))}
          {!replies.length && (
            <p>
              {tasksReady
                ? '助手回复将在这里显示，点击可回到原任务。'
                : '正在读取任务…'}
            </p>
          )}
        </section>
        <section>
          <h2>工作区与设置</h2>
          <div className="home-tools">
            <button
              data-testid="welcome-open-workspace"
              onClick={() => run(pickWorkspace())}
            >
              <FolderOpen size={16} />
              打开工作区…
            </button>
            <button
              data-testid="welcome-open-models"
              onClick={() => page('models')}
            >
              <Cpu size={16} />
              自定义模型配置
            </button>
            <button
              data-testid="welcome-open-settings"
              onClick={() => page('appearance')}
            >
              <Settings size={16} />
              打开设置
            </button>
          </div>
          {list.length > 0 && (
            <details>
              <summary>最近工作区</summary>
              {list.slice(0, 8).map((ws) => (
                <button
                  key={ws.id}
                  className="home-row"
                  onClick={() => run(open(ws.path))}
                >
                  <FolderOpen size={16} />
                  <span>
                    {ws.name}
                    <small>{ws.path}</small>
                  </span>
                  {ws.id === workspaceId && <small>当前</small>}
                </button>
              ))}
            </details>
          )}
        </section>
      </div>
    </main>
  );
}

startRendererProfile('welcome');
createRoot(document.getElementById('root')!).render(
  <>
    <Welcome />
    <ToastHost />
  </>,
);
