import { useEffect, useRef } from 'react';
import { PanelLeftClose, PanelLeftOpen, Search, SquarePen } from 'lucide-react';
import { FOCUS_WORKSPACE_SEARCH } from '../../../../../shared/channels.ts';
import { electronAPI } from '../../../../shared/api/runtime.ts';
import { PRODUCT_NAME } from '../../../../../shared/product.ts';
import { useLayout } from '../../domains/layout.ts';
import { useScene } from '../../domains/scene.ts';
import { useSidebarStore, type SearchMode } from '../../domains/sidebar.ts';
import { useOpenTask } from '../../domains/tasks.ts';
import { WorkspaceSelect } from './WorkspaceSelect.tsx';

const modes: { id: SearchMode; label: string; placeholder: string }[] = [
  { id: 'content', label: '内容', placeholder: '搜索文件正文' },
  { id: 'files', label: '文件名', placeholder: '搜索文件名' },
  { id: 'tasks', label: '任务', placeholder: '搜索任务标题' },
];

const iconButton =
  'flex h-7 shrink-0 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:text-zinc-400 dark:hover:bg-zinc-800';

export function TitleBar() {
  const { scene, patch } = useScene();
  const workspaceVisible = useLayout()?.sidebar.width !== 0;
  const openTask = useOpenTask();
  const {
    view,
    searchMode,
    searchQuery,
    setView,
    setSearchMode,
    setSearchQuery,
  } = useSidebarStore();
  const searchInput = useRef<HTMLInputElement>(null);
  const collapsed = scene.sidebarCollapsed === true;
  const toggleLabel = collapsed ? '展开侧边栏' : '收起侧边栏';
  const mode = modes.find((option) => option.id === searchMode) ?? modes[0]!;
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;

  useEffect(() => {
    const focusSearch = (): void => {
      searchInput.current?.focus();
      searchInput.current?.click();
    };
    window.addEventListener(FOCUS_WORKSPACE_SEARCH, focusSearch);
    return () =>
      window.removeEventListener(FOCUS_WORKSPACE_SEARCH, focusSearch);
  }, []);

  const openSearch = (): void => {
    if (collapsed) patch({ sidebarCollapsed: false });
    if (view !== 'search') setView('search');
  };

  const brand = (
    <span className="ml-2 shrink-0 text-[12px] font-semibold text-zinc-600 dark:text-zinc-400">
      {PRODUCT_NAME}
    </span>
  );

  return (
    <div
      className={`titlebar items-center gap-2 border-b border-zinc-200 bg-zinc-100 select-none dark:border-zinc-800 dark:bg-[#1a1c1d] ${workspaceVisible ? 'grid grid-cols-[minmax(0,1fr)_minmax(13rem,26rem)_minmax(0,1fr)]' : 'flex'}`}
    >
      {workspaceVisible ? (
        <>
          <div className="flex min-w-0 items-center gap-1">
            {brand}
            <div className="flex max-w-44 min-w-0 items-center">
              <WorkspaceSelect />
            </div>
            <button
              type="button"
              data-testid="sidebar-toggle"
              aria-expanded={!collapsed}
              aria-label={toggleLabel}
              title={toggleLabel}
              className={`${iconButton} w-7`}
              onClick={() => patch({ sidebarCollapsed: !collapsed })}
            >
              <ToggleIcon className="size-3.5" aria-hidden />
            </button>
          </div>
          <form
            role="search"
            aria-label="工作区搜索"
            className="no-drag flex h-8 min-w-0 items-center gap-1.5 rounded-md border border-zinc-300/80 bg-white px-2 focus-within:border-[#4F6BED] dark:border-zinc-700 dark:bg-[#202124]"
            onSubmit={(event) => {
              event.preventDefault();
              openSearch();
              document
                .querySelector<HTMLElement>('[data-workspace-search-result]')
                ?.click();
            }}
          >
            <Search
              className="size-3.5 shrink-0 text-zinc-500 dark:text-zinc-400"
              aria-hidden
            />
            <input
              ref={searchInput}
              type="search"
              data-testid="workspace-search-input"
              name="query"
              aria-label={mode.placeholder}
              placeholder={mode.placeholder}
              value={searchQuery}
              autoComplete="off"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-[12px] placeholder:text-zinc-500 dark:placeholder:text-zinc-400"
              onFocus={openSearch}
              onClick={openSearch}
              onChange={(event) => {
                setSearchQuery(event.currentTarget.value);
                openSearch();
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Escape' && view === 'search') {
                  event.preventDefault();
                  setView('main');
                }
              }}
            />
            <div
              role="group"
              aria-label="搜索类型"
              className="flex shrink-0 items-center gap-0.5"
            >
              {modes.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  data-testid={`search-mode-${option.id}`}
                  data-active={option.id === searchMode}
                  aria-pressed={option.id === searchMode}
                  title={option.placeholder}
                  onClick={() => {
                    setSearchMode(option.id);
                    openSearch();
                    searchInput.current?.focus();
                  }}
                  className="h-6 rounded-sm px-1 text-[11px] whitespace-nowrap text-zinc-600 hover:bg-zinc-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] aria-pressed:bg-[#4F6BED]/12 aria-pressed:text-[#3652ca] dark:text-zinc-400 dark:hover:bg-zinc-800 dark:aria-pressed:text-[#c4ceff]"
                >
                  {option.label}
                </button>
              ))}
            </div>
            <kbd
              aria-hidden
              className="hidden shrink-0 rounded border border-zinc-200 px-1 text-[10px] whitespace-nowrap text-zinc-500 lg:inline dark:border-zinc-700 dark:text-zinc-400"
            >
              {electronAPI.platform === 'darwin' ? '⌘ K' : 'Ctrl K'}
            </kbd>
          </form>
          <button
            type="button"
            data-testid="workspace-new-task"
            aria-label="新建任务"
            title="新建任务"
            onClick={() => openTask()}
            className={`${iconButton} justify-self-end gap-1.5 bg-[#4F6BED]/10 px-2 text-[12px] font-semibold whitespace-nowrap text-[#3652ca] hover:bg-[#4F6BED]/20 dark:text-[#a9b7ff]`}
          >
            <SquarePen className="size-3.5" aria-hidden />
            <span className="hidden sm:inline">新建任务</span>
          </button>
        </>
      ) : (
        brand
      )}
    </div>
  );
}
