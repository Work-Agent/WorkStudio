/**
 * SearchPanel —— 在工作区查找文件、内容和任务。
 *
 * 外面只有一个搜索按钮：检索模式属于搜索这件事本身，不该占两个导航位。
 * 返回键回到资源树（`main`）；
 */
import { useState } from 'react';
import {
  ChevronLeft,
  FileSearch,
  MessageSquare,
  TextSearch,
} from 'lucide-react';
import type { SessionMeta } from '../../../../../shared/types.ts';
import { useSidebarStore, type SearchMode } from '../../domains/sidebar.ts';
import { FindList } from './FindList.tsx';
import { GrepList } from './GrepList.tsx';
import { TaskList } from './TaskList.tsx';

const MODES: Array<{
  id: SearchMode;
  label: string;
  title: string;
  icon: typeof FileSearch;
  testId: string;
}> = [
  {
    id: 'files',
    label: '文件',
    title: '按文件名查找',
    icon: FileSearch,
    testId: 'search-mode-files',
  },
  {
    id: 'content',
    label: '内容',
    title: '按内容搜索',
    icon: TextSearch,
    testId: 'search-mode-content',
  },
  {
    id: 'tasks',
    label: '任务',
    title: '搜索任务标题',
    icon: MessageSquare,
    testId: 'search-mode-tasks',
  },
];

export function SearchPanel({
  tasks,
  activePath,
  openTask,
}: {
  tasks: SessionMeta[];
  activePath: string | null;
  openTask: (path: string) => void;
}) {
  const mode = useSidebarStore((s) => s.searchMode);
  const setMode = useSidebarStore((s) => s.setSearchMode);
  const setView = useSidebarStore((s) => s.setView);
  const [taskQuery, setTaskQuery] = useState('');
  const query = taskQuery.trim().toLowerCase();
  const taskMatches = tasks.filter((task) =>
    (task.name || task.preview || '未命名任务').toLowerCase().includes(query),
  );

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
        <div className="ml-auto inline-flex min-w-0 items-center gap-0.5 rounded-md bg-zinc-100 p-0.5 dark:bg-[#23272a]">
          {MODES.map((item) => {
            const active = item.id === mode;
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={item.testId}
                data-active={active ? 'true' : 'false'}
                title={item.title}
                onClick={() => setMode(item.id)}
                className={`flex h-6 min-w-0 cursor-pointer items-center justify-center gap-1 rounded px-1 text-[11px] whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-white text-zinc-900 shadow-sm dark:bg-[#2f3336] dark:text-zinc-100'
                    : 'text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200'
                }`}
              >
                <Icon className="size-3 shrink-0" aria-hidden />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="min-h-0 flex-1">
        {mode === 'files' && <FindList />}
        {mode === 'content' && <GrepList />}
        {mode === 'tasks' && (
          <div className="space-y-2 px-1">
            <input
              type="search"
              aria-label="搜索任务"
              placeholder="按任务标题查找"
              value={taskQuery}
              onChange={(event) => setTaskQuery(event.target.value)}
              className="h-8 w-full rounded-md border border-zinc-200 bg-white px-2 text-[12px] focus-visible:ring-2 focus-visible:ring-[#4F6BED] dark:border-zinc-700 dark:bg-[#202124]"
            />
            <TaskList
              tasks={taskMatches}
              activePath={activePath}
              openTask={openTask}
            />
            {taskMatches.length === 0 && (
              <p className="px-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                {query ? '没有匹配的任务' : '暂无任务'}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
