/** 左侧只渲染顶栏搜索的结果和筛选项。 */
import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, Tag } from 'lucide-react';
import type { SessionMeta } from '../../../../../shared/types.ts';
import { useSidebarStore } from '../../domains/sidebar.ts';
import { FindList } from './FindList.tsx';
import { GrepList } from './GrepList.tsx';
import { taskDateGroups } from '../../domains/tasks.ts';
import type {
  ResourceGroup,
  ResourceNode,
} from '../../../../../shared/resources.ts';
import { openResourceNode } from '../../../../shared/domains/resources.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { TaskList } from './TaskList.tsx';

function CombinedResults({
  resources,
  tasks,
  query,
  openTask,
}: {
  resources: ResourceGroup[];
  tasks: SessionMeta[];
  query: string;
  openTask: (path: string) => void;
}) {
  if (!query)
    return (
      <p className="px-2 py-3 text-xs text-zinc-500 dark:text-zinc-400">
        搜索工作区中的文件名、任务、已加载邮件和业务入口
      </p>
    );
  const results = tasks
    .filter((task) =>
      [task.name, task.reply, ...(task.tags ?? [])].some((s) =>
        s?.toLowerCase().includes(query),
      ),
    )
    .slice(0, 10)
    .map((task) => ({
      id: task.path,
      title: task.name,
      label: 'AI 任务',
      open: () => openTask(task.path),
    }));
  for (const group of resources) {
    if (group.section !== 'resources' || group.state !== 'ready') continue;
    const start = results.length;
    function visit(nodes: ResourceNode[]) {
      for (const item of nodes) {
        if (results.length - start >= 15) return;
        if (item.state?.disabled) continue;
        if (item.type === 'dir') {
          if (item.children) visit(item.children);
          continue;
        }
        if (
          ![item.title, item.subtitle].some((t) =>
            t?.toLowerCase().includes(query),
          )
        )
          continue;
        results.push({
          id: group.id + item.key,
          title: item.title,
          label: group.label,
          open: () =>
            void openResourceNode(item).catch((error: Error) =>
              notifyError(error.message, 'resources'),
            ),
        });
      }
    }
    visit(group.roots);
  }
  return results.length ? (
    <>
      {results.map((row) => (
        <button
          type="button"
          key={row.id}
          title={row.title}
          data-workspace-search-result
          className="block w-full truncate rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-200 focus-visible:ring-2 dark:hover:bg-zinc-800"
          onClick={row.open}
        >
          {row.title}
          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
            {row.label}
          </span>
        </button>
      ))}
    </>
  ) : (
    <p className="p-2 text-xs text-zinc-500">没有匹配的结果</p>
  );
}

export function SearchPanel({
  resources,
  tasks,
  activePath,
  openTask,
  renameTask,
  editTags,
}: {
  resources: ResourceGroup[];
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
        {mode === 'all' && (
          <CombinedResults
            resources={resources}
            tasks={tasks}
            query={query}
            openTask={openTask}
          />
        )}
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
