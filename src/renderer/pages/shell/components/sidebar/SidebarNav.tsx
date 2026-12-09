import { PanelLeftClose, PanelLeftOpen, Search, SquarePen } from 'lucide-react';
import { useScene } from '../../domains/scene.ts';
import { useSidebarStore } from '../../domains/sidebar.ts';
import { WorkspaceSelect } from '../titlebar/WorkspaceSelect.tsx';

const iconButton =
  'flex shrink-0 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:text-zinc-400 dark:hover:bg-zinc-800';

export function SidebarNav({ newTask }: { newTask: () => void }) {
  const { scene, patch } = useScene();
  const collapsed = scene.sidebarCollapsed === true;
  const view = useSidebarStore((state) => state.view);
  const setView = useSidebarStore((state) => state.setView);
  const searching = view === 'search';
  const toggleSearch = (): void => {
    if (collapsed) patch({ sidebarCollapsed: false });
    setView(searching ? 'main' : 'search');
  };

  return (
    <nav aria-label="工作区操作" data-testid="sidebar-nav" className="shrink-0">
      <div
        className={`flex h-(--wb-resource-toolbar-h) items-center border-b border-zinc-200 dark:border-zinc-800 ${collapsed ? 'justify-center' : 'gap-1 px-1.5'}`}
      >
        <WorkspaceSelect compact={collapsed} />
        <button
          type="button"
          data-testid="sidebar-toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
          title={collapsed ? '展开侧边栏' : '收起侧边栏'}
          onClick={() => patch({ sidebarCollapsed: !collapsed })}
          className={`${iconButton} h-8 ${collapsed ? 'w-6' : 'w-7'}`}
        >
          {collapsed ? (
            <PanelLeftOpen className="size-3.5" aria-hidden />
          ) : (
            <PanelLeftClose className="size-3.5" aria-hidden />
          )}
        </button>
      </div>
      <div
        className={`flex h-(--wb-tabbar-h) items-center gap-0.5 border-b border-zinc-200 dark:border-zinc-800 ${collapsed ? 'justify-center' : 'justify-between px-1.5'}`}
      >
        <button
          type="button"
          data-testid="workspace-new-task"
          aria-label="新建任务"
          title="新建任务"
          onClick={newTask}
          className={`${iconButton} h-7 gap-1.5 bg-[#4F6BED]/10 text-[#3652ca] hover:bg-[#4F6BED]/20 dark:text-[#a9b7ff] ${collapsed ? 'w-6' : 'px-2 text-[12px] font-semibold whitespace-nowrap'}`}
        >
          <SquarePen className="size-3.5" aria-hidden />
          {!collapsed && '新建任务'}
        </button>
        <button
          type="button"
          data-testid="sidebar-nav-search"
          data-active={searching}
          aria-pressed={searching}
          aria-label="搜索"
          title="搜索"
          onClick={toggleSearch}
          className={`${iconButton} h-7 gap-1 aria-pressed:bg-[#4F6BED]/10 ${collapsed ? 'w-6' : 'px-1.5 text-[12px]'}`}
        >
          <Search className="size-3.5" aria-hidden />
          {!collapsed && '搜索'}
        </button>
      </div>
    </nav>
  );
}
