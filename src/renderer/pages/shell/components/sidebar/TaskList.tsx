import { MessageSquare, Pencil, Tag } from 'lucide-react';
import type { SessionMeta } from '../../../../../shared/types.ts';

const rowActionClass =
  'absolute top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-zinc-500 opacity-0 hover:bg-zinc-200 hover:text-zinc-900 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[#4F6BED] group-hover:opacity-100 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-100';

export function TaskList({
  tasks,
  activePath,
  openTask,
  renameTask,
  editTags,
  activity,
}: {
  tasks: SessionMeta[];
  activePath: string | null;
  activity?: string;
  openTask: (path: string) => void;
  renameTask: (path: string, name: string) => void;
  editTags?: (task: SessionMeta) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {tasks.map((task) => {
        const label = task.name || task.preview || '未命名任务';
        return (
          <li key={task.path} className="group relative">
            <button
              type="button"
              data-testid="workspace-task"
              title={label}
              aria-label={label}
              aria-current={task.path === activePath ? 'true' : undefined}
              onClick={() => openTask(task.path)}
              className={`flex min-h-8 w-full items-center gap-2 rounded-md py-1 pl-2 text-left text-[13px] text-zinc-700 hover:bg-zinc-200/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] aria-[current=true]:bg-[#4F6BED]/12 aria-[current=true]:font-medium aria-[current=true]:text-[#3652ca] dark:text-zinc-300 dark:hover:bg-zinc-800 dark:aria-[current=true]:text-[#a9b7ff] ${editTags ? 'pr-14' : 'pr-9'}`}
            >
              <MessageSquare className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0">
                <span className="block truncate">{label}</span>
                {editTags && !!task.tags?.length && (
                  <span className="mt-0.5 flex flex-wrap gap-1">
                    {task.tags.map((tag) => (
                      <span
                        key={tag}
                        title={tag}
                        className="max-w-full truncate rounded bg-zinc-200/70 px-1 text-[10px] font-normal text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300"
                      >
                        {tag}
                      </span>
                    ))}
                  </span>
                )}
              </span>
              {task.path === activePath && activity && (
                <span
                  className={
                    'ml-auto shrink-0 text-[11px] ' +
                    (activity === '运行中'
                      ? ''
                      : 'text-orange-600 dark:text-orange-300')
                  }
                >
                  {activity}
                </span>
              )}
            </button>
            {editTags && (
              <button
                type="button"
                title="编辑任务标签"
                aria-label={`编辑 ${label} 的标签`}
                onClick={() => editTags(task)}
                className={`${rowActionClass} right-7`}
              >
                <Tag className="size-3.5" aria-hidden />
              </button>
            )}
            <button
              type="button"
              title="重命名任务"
              aria-label={`重命名 ${label}`}
              onClick={() => renameTask(task.path, label)}
              className={`${rowActionClass} right-1`}
            >
              <Pencil className="size-3.5" aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
