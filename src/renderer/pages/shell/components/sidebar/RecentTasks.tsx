import { useState } from 'react';
import { useSidebarStore } from '../../domains/sidebar.ts';
import { ChevronRight } from 'lucide-react';
import type { SessionMeta } from '../../../../../shared/types.ts';
import { taskDateGroups } from '../../domains/tasks.ts';
import { TaskList } from './TaskList.tsx';

const recentLimit = 3;

export function RecentTasks({
  tasks,
  activePath,
  openTask,
  renameTask,
  ready,
  activity,
}: {
  tasks: SessionMeta[];
  activePath: string | null;
  openTask: (path: string) => void;
  renameTask: (path: string, name: string) => void;
  ready: boolean;
  activity?: string;
}) {
  const [expanded, setExpanded] = useState<Partial<Record<string, boolean>>>(
    {},
  );
  const [showAll, setShowAll] = useState<string[]>([]);
  const sidebar = useSidebarStore();
  const grouped = tasks.length > recentLimit;
  const list = (items: SessionMeta[]) => (
    <TaskList
      tasks={items}
      activePath={activePath}
      openTask={openTask}
      renameTask={renameTask}
      activity={activity}
    />
  );

  return (
    <section
      aria-label="AI 任务"
      className="mb-2 border-b border-zinc-200 px-0.5 pt-1 pb-2 dark:border-zinc-800"
    >
      <h2
        id="workspace-recent-tasks"
        className="flex items-center justify-between px-2 py-1 text-[12px] font-medium text-zinc-500 dark:text-zinc-400"
      >
        AI 任务
        <button
          type="button"
          className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-zinc-200 focus-visible:ring-2 dark:hover:bg-zinc-800"
          onClick={() => {
            sidebar.setSearchMode('tasks');
            sidebar.setSearchQuery('');
            sidebar.setView('search');
          }}
        >
          全部 <ChevronRight className="size-3.5" aria-hidden />
        </button>
      </h2>
      {grouped
        ? taskDateGroups(tasks).map(({ label, tasks: items }, index) => {
            const open = expanded[label] ?? index === 0;
            const visible = showAll.includes(label)
              ? items
              : items.slice(0, recentLimit);
            const groupId = `workspace-tasks-${index}`;
            return (
              <div key={label}>
                <button
                  type="button"
                  aria-expanded={open}
                  aria-controls={groupId}
                  onClick={() =>
                    setExpanded((previous) => ({ ...previous, [label]: !open }))
                  }
                  className="flex min-h-7 w-full items-center gap-1 rounded px-1.5 text-left text-[11px] text-zinc-600 hover:bg-zinc-200/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  <ChevronRight
                    className={`size-3 ${open ? 'rotate-90' : ''}`}
                    aria-hidden
                  />
                  <span className="flex-1">{label}</span>
                  <span className="tabular-nums text-zinc-500 dark:text-zinc-400">
                    {items.length}
                  </span>
                </button>
                <div id={groupId} hidden={!open} className="pl-2">
                  {open && list(visible)}
                  {open && visible.length < items.length && (
                    <button
                      type="button"
                      className="min-h-7 rounded px-2 text-[11px] text-zinc-600 hover:bg-zinc-200/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:text-zinc-300 dark:hover:bg-zinc-800"
                      onClick={() => setShowAll((groups) => [...groups, label])}
                    >
                      显示其余 {items.length - visible.length} 条
                    </button>
                  )}
                </div>
              </div>
            );
          })
        : list(tasks)}
      {ready && tasks.length === 0 && (
        <p className="flex items-center justify-between px-2 py-1 text-[12px] text-zinc-500 dark:text-zinc-400">
          暂无任务
        </p>
      )}
    </section>
  );
}
