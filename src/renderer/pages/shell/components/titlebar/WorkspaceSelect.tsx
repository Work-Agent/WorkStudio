import { ChevronDown, FolderOpen, ListChecks } from 'lucide-react';
import {
  command,
  useResource,
  useWorkspaceId,
} from '../../../../shared/api/bridge.ts';
import { useWorkspaces } from '../../../../shared/domains/workspaces.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import type { WorkspaceActivity } from '../../../../../shared/session-task.ts';

function showMenu(button: HTMLButtonElement, type: 'workspaces' | 'activity') {
  const { left, right, bottom } = button.getBoundingClientRect();
  void command(
    'shell',
    window.workStudio.workspaceId + '/viewMenu',
    'workspaceMenu',
    {
      type,
      x: type === 'workspaces' ? left - 130 : right - 365,
      y: bottom + 4,
    },
  ).catch((error: Error) => notifyError(error.message, 'workspace'));
}

const buttonStyle =
  'flex h-8 min-w-0 items-center gap-1 rounded-md px-1 text-zinc-600 hover:bg-zinc-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:text-zinc-300 dark:hover:bg-[#2f3233]';

export function WorkspaceSelect() {
  const id = useWorkspaceId();
  const { list } = useWorkspaces();
  const name = list.find((item) => item.id === id)?.name ?? '选择工作区';
  return (
    <button
      data-testid="workspace-select"
      type="button"
      onClick={(e) => showMenu(e.currentTarget, 'workspaces')}
      aria-haspopup="dialog"
      aria-label={'切换工作区，当前为' + name}
      className={buttonStyle}
      title={'切换工作区 · ' + name}
    >
      <FolderOpen className="size-3.5 shrink-0 text-[#4F6BED]" />
      <span
        data-testid="workspace-name"
        className="max-w-32 truncate text-[12px] font-medium"
      >
        {name}
      </span>
      <ChevronDown className="size-3 shrink-0" />
    </button>
  );
}

export function ActivityButton() {
  const tasks = useResource<WorkspaceActivity[]>('agent', 'activity', []);
  const running = tasks.filter(
    (t) => t.status === 'running' || t.status === 'stopping',
  ).length;
  const waiting = tasks.filter((t) =>
    ['permission', 'ask', 'unconfirmed'].includes(t.status),
  ).length;
  const failed = tasks.filter((t) => t.status === 'failed').length;
  return (
    <button
      type="button"
      data-testid="workspace-activity"
      title="全部工作区的 AI 任务"
      aria-haspopup="dialog"
      onClick={(e) => showMenu(e.currentTarget, 'activity')}
      className={
        buttonStyle + ' gap-2 px-2 text-xs whitespace-nowrap tabular-nums'
      }
    >
      {!running && !waiting && !failed && (
        <>
          <ListChecks size={15} />
          AI 任务
        </>
      )}
      {!!running && (
        <span className="text-[#405dde] dark:text-[#a9b7ff]">
          ● {running} 运行中
        </span>
      )}
      {!!waiting && (
        <span className="text-amber-700 dark:text-amber-400" aria-live="polite">
          ● {waiting}{' '}
          {tasks.filter((t) => t.status === 'permission').length === waiting
            ? '待确认'
            : '待处理'}
        </span>
      )}
      {!!failed && (
        <span className="text-red-600 dark:text-red-400">● {failed} 失败</span>
      )}
    </button>
  );
}
