/** 左侧只渲染顶栏搜索的结果和筛选项。 */
import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, Tag } from 'lucide-react';
import type { SessionMeta } from '../../../../../shared/types.ts';
import { useSidebarStore } from '../../domains/sidebar.ts';
import { FindList } from './FindList.tsx';
import { GrepList } from './GrepList.tsx';
import { taskDateGroups } from '../../domains/tasks.ts';
import { TaskList } from './TaskList.tsx';

export function SearchPanel({
  tasks,
  activePath,
  openTask,
  renameTask,
  editTags,
}: {
  tasks: SessionMeta[];
  activePath: string | null;
  openTask: (path: string) => void;
  renameTask: (path: string, name: string) => void;
  editTags: (task: SessionMeta) => void;
}) {
  const mode = useSidebarStore((s) => s.searchMode);
  const taskQuery = useSidebarStore((s) => s.searchQuery);
  const setView = useSidebarStore((s) => s.setView);
  const [taskTag, setTaskTag] = useState('');
  const tags = useMemo(() => {
    const unique = new Map<string, string>();
    for (const task of tasks) {
      for (const label of task.tags ?? []) {
        const key = label.toLowerCase();
        if (!unique.has(key)) unique.set(key, label);
      }
    }
    return [...unique].sort(([, a], [, b]) => a.localeCompare(b));
  }, [tasks]);
  const selectedTag = tags.some(([key]) => key === taskTag) ? taskTag : '';
  useEffect(() => {
    if (taskTag && !selectedTag) setTaskTag('');
  }, [taskTag, selectedTag]);
  const query = taskQuery.trim().toLowerCase();
  const groups =
    mode === 'tasks'
      ? taskDateGroups(
          tasks.filter(
            (task) =>
              (task.name || task.preview || '未命名任务')
                .toLowerCase()
                .includes(query) &&
              (!selectedTag ||
                task.tags?.some((tag) => tag.toLowerCase() === selectedTag)),
          ),
        )
      : [];

  return (
    <div data-testid="sidebar-search" className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-1 px-1 pb-1">
        <button
          type="button"
          data-testid="sidebar-back"
          title="返回工作区"
          onClick={() => setView('main')}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-[#2a2d2e] dark:hover:text-zinc-100"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1">
        {mode === 'files' && <FindList />}
        {mode === 'content' && <GrepList />}
        {mode === 'tasks' && (
          <div className="space-y-2 px-1">
            {tags.length > 0 && (
              <div className="flex items-center gap-2 px-1 text-zinc-500 dark:text-zinc-400">
                <Tag className="size-3.5 shrink-0" aria-hidden />
                <select
                  aria-label="按标签筛选"
                  value={selectedTag}
                  onChange={(event) => setTaskTag(event.target.value)}
                  className="h-7 min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-1.5 text-[11px] text-zinc-700 focus-visible:ring-2 focus-visible:ring-[#4F6BED] dark:border-zinc-700 dark:bg-[#202124] dark:text-zinc-200"
                >
                  <option value="">全部标签</option>
                  {tags.map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {groups.map((group) => (
              <section key={group.label} aria-label={group.label}>
                <h3 className="px-2 py-1 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                  {group.label}
                </h3>
                <TaskList
                  tasks={group.tasks}
                  activePath={activePath}
                  openTask={openTask}
                  renameTask={renameTask}
                  editTags={editTags}
                />
              </section>
            ))}
            {groups.length === 0 && (
              <p className="px-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                {query || selectedTag ? '没有匹配的任务' : '暂无任务'}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
