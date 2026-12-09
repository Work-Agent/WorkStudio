/**
 * 工作区导航：任务、业务入口与资料。
 */
import type { SessionMeta } from '../../../../../shared/types.ts';
import { command, useResourceReady } from '../../../../shared/api/bridge.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { useResourceForest } from '../../../../shared/domains/resources.ts';
import { useScene } from '../../domains/scene.ts';
import { useSidebarStore } from '../../domains/sidebar.ts';
import { useActiveWorkspaceId } from '../../domains/windows.ts';
import { OpenViewsRail } from './OpenViewsRail.tsx';
import { ResourceTree } from './ResourceTree.tsx';
import { SearchPanel } from './SearchPanel.tsx';
import { SidebarNav } from './SidebarNav.tsx';
import { TaskList } from './TaskList.tsx';

type WorkspaceTasks = {
  items?: SessionMeta[];
  current?: { sessionFile: string | null } | null;
};

export function Sidebar() {
  const view = useSidebarStore((s) => s.view);
  const { scene, patch } = useScene();
  const collapsed = scene.sidebarCollapsed ?? false;
  const workspaceId = useActiveWorkspaceId();
  const { value, ready } = useResourceReady<WorkspaceTasks>(
    'agent',
    workspaceId ? `${workspaceId}/sessions` : null,
    {},
  );
  const tasks = value.items ?? [];
  const activePath = value.current?.sessionFile ?? null;
  const groups = useResourceForest();
  const visible = groups.filter(
    (group) => group.section === 'resources' && group.definitionId !== 'sites',
  );
  const selectTask = async (path?: string): Promise<void> => {
    if (!workspaceId) return;
    try {
      await command(
        'agent',
        `${workspaceId}/sessions`,
        path ? 'open' : 'new',
        path ? { id: path } : {},
      );
      patch({ aiOpen: true });
    } catch (error) {
      notifyError(
        error instanceof Error ? error.message : String(error),
        'assistant',
      );
    }
  };
  const openTask = (path: string): void => {
    void selectTask(path);
  };

  return (
    <aside
      aria-label="工作区导航"
      className="flex h-full w-full min-w-0 flex-col bg-zinc-50 dark:bg-[#1a1c1d]"
      data-testid="sidebar"
    >
      <SidebarNav newTask={() => void selectTask()} />
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-1.5 py-1">
        {collapsed ? (
          <OpenViewsRail />
        ) : view === 'search' ? (
          <SearchPanel
            tasks={tasks}
            activePath={activePath}
            openTask={openTask}
          />
        ) : (
          <>
            <section
              aria-labelledby="workspace-recent-tasks"
              className="mb-2 border-b border-zinc-200 px-0.5 pt-1 pb-2 dark:border-zinc-800"
            >
              <h2
                id="workspace-recent-tasks"
                className="px-2 py-1 text-[11px] font-medium text-zinc-500 dark:text-zinc-400"
              >
                最近任务
              </h2>
              <TaskList
                tasks={tasks.slice(0, 5)}
                activePath={activePath}
                openTask={openTask}
              />
              {ready && tasks.length === 0 && (
                <p className="px-2 py-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                  暂无任务
                </p>
              )}
            </section>
            <ResourceTree groups={visible} />
          </>
        )}
      </div>
    </aside>
  );
}
