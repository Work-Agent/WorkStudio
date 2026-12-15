/**
 * 工作区导航：任务、业务入口与资料。
 */
import { House, Pin } from 'lucide-react';
import { command } from '../../../../shared/api/bridge.ts';
import { useViews, useViewCommands } from '../../domains/views.ts';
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
  current?: { sessionFile: string | null; isStreaming?: boolean } | null;
  pendingPermission?: unknown;
  pendingAsk?: unknown;
  task?: { status: string };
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
  const views = useViews();
  const activate = useViewCommands();
  const home = views.find((view) => view.url === 'work://studio/welcome');
  const favoriteClass =
    'flex w-full items-center gap-2 rounded-lg px-2.5 h-9 text-[13px] hover:bg-zinc-200/70 dark:hover:bg-zinc-800 aria-[current=page]:bg-[#4F6BED]/12 aria-[current=page]:text-[#405dde] dark:aria-[current=page]:text-[#a9b7ff] focus-visible:ring-2';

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
      className="flex h-full w-full min-w-0 flex-col bg-[#f8f9fc] dark:bg-[#20232b]"
      data-testid="sidebar"
    >
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2.5 py-2">
        {collapsed ? (
          <OpenViewsRail />
        ) : (
          <>
            {view === 'search' && (
              <SearchPanel
                key={workspaceId}
                resources={groups}
                tasks={tasks}
                activePath={activePath}
                openTask={openTask}
                renameTask={rename}
                editTags={editTags}
              />
            )}
            <div hidden={view === 'search'}>
              <section
                aria-label="常用"
                className="mb-2 border-b border-zinc-200 pb-3 dark:border-zinc-800"
              >
                <h2 className="sr-only">常用</h2>
                <button
                  className={favoriteClass}
                  type="button"
                  data-testid="workspace-home"
                  aria-current={home?.active ? 'page' : undefined}
                  onClick={() =>
                    home
                      ? activate('views.activate', { id: home.id })
                      : void command('settings', 'pages', 'open', {
                          pageId: 'welcome',
                        }).catch((error: Error) =>
                          notifyError(error.message, 'welcome'),
                        )
                  }
                >
                  <House className="size-4" />
                  我的工作
                </button>
                {views
                  .filter((v) => v.pinned && v !== home)
                  .map((v) => (
                    <button
                      type="button"
                      key={v.id}
                      title={v.title}
                      className={favoriteClass}
                      aria-current={v.active ? 'page' : undefined}
                      onClick={() => activate('views.activate', { id: v.id })}
                    >
                      <Pin className="size-4 shrink-0" />
                      <span className="truncate">{v.title}</span>
                    </button>
                  ))}
              </section>
              <RecentTasks
                key={workspaceId}
                tasks={tasks}
                activePath={activePath}
                openTask={openTask}
                renameTask={rename}
                ready={ready}
                activity={
                  currentTasks?.pendingPermission
                    ? '待确认'
                    : currentTasks?.pendingAsk
                      ? '待答'
                      : currentTasks?.task?.status === 'running' ||
                          currentTasks?.current?.isStreaming
                        ? '运行中'
                        : undefined
                }
              />
              <ResourceTree groups={visible} />
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
