import { MessageSquare } from 'lucide-react';
import type { SessionMeta } from '../../../../../shared/types.ts';

export function TaskList({
  tasks,
  activePath,
  openTask,
}: {
  tasks: SessionMeta[];
  activePath: string | null;
  openTask: (path: string) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {tasks.map((task) => {
        const label = task.name || task.preview || '未命名任务';
        return (
          <li key={task.path}>
            <button
              type="button"
              data-testid="workspace-task"
              title={label}
              aria-current={task.path === activePath ? 'true' : undefined}
              onClick={() => openTask(task.path)}
              className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] text-zinc-700 hover:bg-zinc-200/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] aria-[current=true]:bg-[#4F6BED]/12 aria-[current=true]:font-medium aria-[current=true]:text-[#3652ca] dark:text-zinc-300 dark:hover:bg-zinc-800 dark:aria-[current=true]:text-[#a9b7ff]"
            >
              <MessageSquare className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{label}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
