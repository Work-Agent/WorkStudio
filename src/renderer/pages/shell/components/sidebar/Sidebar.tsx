/**
 * 工作区导航：任务、业务入口与资料。
 */
import type { SessionMeta } from '../../../../../shared/types.ts';
import { useResourceReady } from '../../../../shared/api/bridge.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { useResourceForest } from '../../../../shared/domains/resources.ts';
import { editTaskTags, renameTask } from '../../../../shared/domains/tasks.ts';
import { useScene } from '../../domains/scene.ts';
import { useSidebarStore } from '../../domains/sidebar.ts';
import { useActiveWorkspaceId } from '../../domains/windows.ts';
import { OpenViewsRail } from './OpenViewsRail.tsx';
import { useOpenTask } from '../../domains/tasks.ts';
import { RecentTasks } from './RecentTasks.tsx';
import { ResourceTree } from './ResourceTree.tsx';
import { SearchPanel } from './SearchPanel.tsx';

type WorkspaceTasks = {
  workspaceId?: string;
  items?: SessionMeta[];
  current?: { sessionFile: string | null } | null;
};

export function Sidebar() {
  const view = useSidebarStore((s) => s.view);
  const { scene } = useScene();
  const collapsed = scene.sidebarCollapsed ?? false;
  const workspaceId = useActiveWorkspaceId();
  const { value, ready } = useResourceReady<WorkspaceTasks>(
    'agent',
    workspaceId ? `${workspaceId}/sessions` : null,
    {},
    true, // 冷启动时工作区导航可能先于会话资源就绪。
  );
  const currentTasks = value.workspaceId === workspaceId ? value : null;
  const tasks = currentTasks?.items ?? [];
  const activePath = currentTasks?.current?.sessionFile ?? null;
  const groups = useResourceForest();
  const visible = groups.filter(
    (group) => group.section === 'resources' && group.definitionId !== 'sites',
  );
  const openTask = useOpenTask();
  const rename = (path: string, name: string): void => {
    if (!workspaceId) return;
    void renameTask(workspaceId, path, name).catch((error: unknown) => {
      notifyError(
        error instanceof Error ? error.message : '任务重命名失败',
        'assistant',
      );
    });
  };
  const editTags = (task: SessionMeta): void => {
    if (!workspaceId) return;
    void editTaskTags(workspaceId, task.path, task.tags ?? []).catch(
      (error: unknown) => {
        notifyError(
          error instanceof Error ? error.message : '任务标签保存失败',
          'assistant',
        );
      },
    );
  };

  return (
    <aside
      aria-label="工作区导航"
      className="flex h-full w-full min-w-0 flex-col bg-zinc-50 dark:bg-[#1a1c1d]"
      data-testid="sidebar"
    >
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-1.5 py-1">
        {collapsed ? (
          <OpenViewsRail />
        ) : (
          <>
            {view === 'search' && (
              <SearchPanel
                key={workspaceId}
                tasks={tasks}
                activePath={activePath}
                openTask={openTask}
                renameTask={rename}
                editTags={editTags}
              />
            )}
            <div hidden={view === 'search'}>
              <RecentTasks
                key={workspaceId}
                tasks={tasks}
                activePath={activePath}
                openTask={openTask}
                renameTask={rename}
                ready={ready}
              />
              <ResourceTree groups={visible} />
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
