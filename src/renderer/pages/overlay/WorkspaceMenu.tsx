import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Monitor,
  PanelsTopLeft,
  Settings,
  ShieldCheck,
  SquareArrowOutUpRight,
  X,
} from 'lucide-react';
import type { ViewMenuAnchor } from '../../../shared/pages.ts';
import type { WorkspaceActivity } from '../../../shared/session-task.ts';
import {
  command,
  useResource,
  useWorkspaceId,
} from '../../shared/api/bridge.ts';
import { useWorkspaces } from '../../shared/domains/workspaces.ts';

const statuses = {
  permission: ['待确认', 'text-amber-700 dark:text-amber-400'],
  ask: ['待答', 'text-amber-700 dark:text-amber-400'],
  failed: ['失败', 'text-red-600 dark:text-red-400'],
  unconfirmed: ['待核对', 'text-amber-700 dark:text-amber-400'],
  running: ['运行中', 'text-blue-600 dark:text-indigo-300'],
  stopping: ['停止中', 'text-zinc-500'],
  done: ['已结束', 'text-emerald-700 dark:text-emerald-400'],
  stopped: ['已停止', 'text-zinc-500'],
};
function Status({ task }: { task?: WorkspaceActivity }) {
  if (!task) return null;
  const [label, color] = statuses[task.status];
  return (
    <span className={'flex shrink-0 items-center gap-1.5 text-xs ' + color}>
      <span className="size-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}
const action =
  'flex w-full gap-2.5 items-center text-left px-2.5 py-2 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400';

export function WorkspaceMenu({
  anchor,
  resource,
}: {
  anchor: Extract<ViewMenuAnchor, { type: 'workspaces' | 'activity' }>;
  resource: string;
}) {
  const { list } = useWorkspaces();
  const id = useWorkspaceId();
  const current = list.find((w) => w.id === id);
  const tasks = useResource<WorkspaceActivity[]>('agent', 'activity', []);
  const { windows } = useResource<{
    windows: { id: string; visible: boolean }[];
  }>('shell', 'windows', { windows: [] });
  const priority = Object.keys(statuses);
  const rows = tasks.toSorted(
    (a, b) =>
      priority.indexOf(a.status) - priority.indexOf(b.status) ||
      b.taskId - a.taskId,
  );
  const [environment, setEnvironment] = useState(false);
  const [error, setError] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const activity = anchor.type === 'activity';
  const dismiss = () => command('shell', resource, 'dismiss');
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await dismiss();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const open = (path: string, newWindow = false) =>
    command('workspace', 'registry', 'open', { path, newWindow });
  const pick = (newWindow: boolean) =>
    run(async () => {
      const path = await command<string | null>(
        'shell',
        'native',
        'pickDirectory',
        {},
      );
      if (path) await open(path, newWindow);
    });
  useEffect(() => {
    const hide = () => void command('shell', resource, 'dismiss');
    const width = innerWidth,
      height = innerHeight;
    const resized = () => {
      if (innerWidth !== width || innerHeight !== height) hide();
    };
    window.addEventListener('resize', resized);
    window.addEventListener('blur', hide);
    return () => {
      window.removeEventListener('resize', resized);
      window.removeEventListener('blur', hide);
    };
  }, [resource]);
  useEffect(() => {
    panel.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [environment]);
  const width = activity ? 375 : 322;
  const title = activity
    ? '全部工作区的 AI 任务'
    : environment
      ? '浏览器环境 · ' + current?.name
      : '切换工作区';
  return (
    <div
      className="fixed inset-0"
      onPointerDown={(e) => {
        if (e.currentTarget === e.target) void dismiss();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          void dismiss();
          return;
        }
        if (!['Tab', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
        const buttons = Array.from(
          panel.current?.querySelectorAll<HTMLButtonElement>(
            'button:not(:disabled)',
          ) ?? [],
        );
        const step = e.shiftKey || e.key === 'ArrowUp' ? -1 : 1;
        e.preventDefault();
        buttons[
          (buttons.indexOf(e.target as HTMLButtonElement) +
            step +
            buttons.length) %
            buttons.length
        ]?.focus();
      }}
    >
      <div
        role="dialog"
        aria-label={title}
        data-testid="workspace-menu"
        ref={panel}
        className="absolute max-h-[calc(100vh-64px)] overflow-auto rounded-xl border border-zinc-200 bg-white p-1.5 text-[13px] text-zinc-800 shadow-[0_12px_36px_#20305430,0_3px_8px_#1c30500b] dark:border-zinc-700 dark:bg-[#242628] dark:text-zinc-100"
        style={{
          width,
          left: Math.max(8, Math.min(anchor.x, innerWidth - width - 8)),
          top: anchor.y,
        }}
      >
        <div className="flex items-center justify-between px-2.5 py-2 text-xs font-medium text-zinc-500 dark:text-zinc-400">
          <span className="truncate">{title}</span>
          {activity || environment ? (
            <button
              type="button"
              className="p-1"
              aria-label="关闭"
              onClick={() => void dismiss()}
            >
              <X size={14} />
            </button>
          ) : (
            <span>在新窗口打开</span>
          )}
        </div>
        {activity ? (
          <>
            {!rows.length && (
              <p className="px-3 py-5 text-zinc-500">
                本次启动后还没有执行 AI 任务
              </p>
            )}
            {rows.map((task) => (
              <button
                className={action + ' py-3'}
                key={task.workspaceId + ':' + task.taskId}
                onClick={() =>
                  void run(() =>
                    command('agent', 'activity', 'select', {
                      workspaceId: task.workspaceId,
                      taskId: task.taskId,
                    }),
                  )
                }
              >
                <span className="min-w-0 flex-1">
                  <strong className="block truncate font-medium">
                    {task.title}
                  </strong>
                  <span className="mt-1 block truncate text-xs text-zinc-500 dark:text-zinc-400">
                    {list.find((w) => w.id === task.workspaceId)?.name}
                  </span>
                </span>
                <Status task={task} />
                <ChevronRight size={14} />
              </button>
            ))}
          </>
        ) : environment ? (
          [false, true].map((isolated) => (
            <button
              key={String(isolated)}
              className={action}
              onClick={() =>
                void run(() =>
                  command('workspace', 'registry', 'setBrowser', { isolated }),
                )
              }
            >
              {isolated ? <ShieldCheck size={17} /> : <Monitor size={17} />}
              <span className="flex-1">
                {isolated ? '独立浏览器环境' : '共享浏览器环境'}
                <span className="mt-1 block text-xs text-zinc-500 dark:text-zinc-400">
                  {isolated
                    ? '仅此工作区使用这份网站登录状态'
                    : '与其他共享工作区共用网站登录状态'}
                </span>
              </span>
              {Boolean(current?.isolatedBrowser) === isolated && (
                <Check size={15} />
              )}
            </button>
          ))
        ) : (
          <>
            {list.map((ws) => {
              const active = ws.id === id,
                visible = windows.some((w) => w.id === ws.id && w.visible);
              const label =
                (visible ? '前往窗口' : '在新窗口打开') + ' · ' + ws.name;
              return (
                <div
                  key={ws.id}
                  className={
                    'group flex items-center rounded-lg pr-1 ' +
                    (active
                      ? 'bg-[#edf1ff] text-[#3652ca] dark:bg-[#36416d] dark:text-[#b5c2ff]'
                      : 'hover:bg-zinc-100 dark:hover:bg-zinc-700')
                  }
                >
                  <button
                    className={action + ' h-11 min-w-0 flex-1'}
                    aria-current={active ? 'page' : undefined}
                    title={ws.path}
                    data-testid={'workspace-open-' + ws.id}
                    onClick={() =>
                      active ? void dismiss() : void run(() => open(ws.path))
                    }
                  >
                    {active ? (
                      <FolderOpen size={16} />
                    ) : (
                      <Folder className="shrink-0 text-zinc-500" size={16} />
                    )}
                    <span className="flex-1 truncate">{ws.name}</span>
                    <Status task={rows.find((t) => t.workspaceId === ws.id)} />
                  </button>
                  {active ? (
                    <Check className="mx-2" size={15} />
                  ) : (
                    <button
                      type="button"
                      title={label}
                      aria-label={label}
                      data-testid={'workspace-window-' + ws.id}
                      className="rounded-md p-2 text-zinc-500 hover:bg-indigo-100 hover:text-indigo-700 focus-visible:ring-2 dark:text-zinc-300 dark:hover:bg-indigo-900"
                      onClick={() => void run(() => open(ws.path, !visible))}
                    >
                      {visible ? (
                        <PanelsTopLeft size={16} />
                      ) : (
                        <ArrowUpRight size={16} />
                      )}
                    </button>
                  )}
                </div>
              );
            })}
            <div className="my-1 border-t border-zinc-200 dark:border-zinc-700" />
            <button className={action} onClick={() => void pick(false)}>
              <FolderPlus size={16} />
              选择目录…
            </button>
            <button className={action} onClick={() => void pick(true)}>
              <SquareArrowOutUpRight size={16} />
              在新窗口打开目录…
            </button>
            <button className={action} onClick={() => setEnvironment(true)}>
              <ShieldCheck size={16} />
              浏览器环境
              <span className="ml-auto text-xs text-zinc-500 dark:text-zinc-400">
                {current?.isolatedBrowser ? '独立' : '共享'}
              </span>
              <ChevronRight size={14} />
            </button>
            <button
              className={action}
              onClick={() =>
                void run(() =>
                  command('shell', 'native', 'openPath', {
                    path: current?.path,
                  }),
                )
              }
            >
              <FolderOpen size={16} />
              在系统文件管理器中打开
            </button>
            <button
              className={action}
              onClick={() =>
                void run(() =>
                  command('settings', 'pages', 'open', {
                    pageId: 'workspaces',
                  }),
                )
              }
            >
              <Settings size={16} />
              工作区管理…
            </button>
          </>
        )}
        {error && (
          <div
            role="alert"
            className="p-2 text-xs text-red-600 dark:text-red-400"
          >
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
