/**
 * S3 资源面板（DOM 部分）—— docs/architecture.md §2.4 / §2.5。
 *
 * DOM 只承载 chrome：标签栏与空态；全部视图内容一律由原生视图（WebContentsView）承载。
 * 矩形全部取主进程 layout（`tabbar` / `resourceContent`）；本组件不渲染内容、不丈量容器、
 * 不做分栏——文档与网页内容由主进程的原生视图承载（`layout.resourceContent`）。
 */
import { useEffect, useRef } from 'react';
import { FileText, Sparkles, Maximize2, Columns2 } from 'lucide-react';
import { localDocumentRef } from '../../../../../shared/pages.ts';
import { useActiveWorkspaceId } from '../../domains/windows.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { command } from '../../../../shared/api/bridge.ts';
import { useViewCommands, useViewsReady } from '../../domains/views.ts';
import { useLayout } from '../../domains/layout.ts';
import { useScene } from '../../domains/scene.ts';
import { ResourceToolbar } from '../titlebar/ResourceToolbar.tsx';
import { useViewGroups } from './viewGroups.tsx';
import { useWebActivity } from './WebActivity.tsx';
import { TabsBar } from './TabsBar.tsx';

export function ResourcePane() {
  const { views, ready } = useViewsReady();
  const groups = useViewGroups(views, 'tabs');
  const runViewCommand = useViewCommands();
  const { scene, patch } = useScene();
  const layout = useLayout();
  const showAddress = Boolean(layout?.resourceToolbar.height);
  const restoring = useRef(false);

  // 工作区入口：快照到达且没有任何内容视图时恢复唯一欢迎页。
  // 必须等首份快照，否则会把「订阅尚未返回」误判为空，抢掉启动时已打开的视图。
  useEffect(() => {
    if (!ready || views.length > 0 || restoring.current) return;
    restoring.current = true;
    void command('settings', 'pages', 'open', { pageId: 'welcome' })
      .catch(() => undefined)
      .finally(() => {
        restoring.current = false;
      });
  }, [ready, views.length]);

  const active = views.find((v) => v.active) ?? null;

  const workspaceId = useActiveWorkspaceId();
  const webActivity = useWebActivity(
    active?.type === 'browser' ? active.id : undefined,
  );
  const ref = active && localDocumentRef(active.url);
  const cite = async () => {
    if (!ref || !workspaceId) return;
    try {
      await command('agent', workspaceId + '/sessions', 'cite', { ref });
      patch({ aiOpen: true });
    } catch (error) {
      notifyError(
        error instanceof Error ? error.message : String(error),
        'resources',
      );
    }
  };
  const openAssistant = layout?.sidebar.width !== 0 &&
    scene.aiOpen === false && (
      <button
        type="button"
        data-testid="assistant-open"
        aria-expanded={false}
        title="打开助手"
        onClick={() => patch({ aiOpen: true })}
        className="flex shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] text-[#3652ca] hover:bg-[#4F6BED]/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:text-[#a9b7ff]"
      >
        <Sparkles className="size-3.5" aria-hidden />
        打开助手
      </button>
    );

  return (
    <>
      {/* ── 统一标签栏 ── */}
      <div className="shell-tabbar">
        <TabsBar
          testId="doc-tabs"
          onAdd={() =>
            void command('settings', 'pages', 'open', { pageId: 'welcome' })
          }
          items={groups}
          actions={
            !showAddress && (
              <>
                {ref && (
                  <button
                    type="button"
                    onClick={() => void cite()}
                    className="flex shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-[#405dde] hover:bg-blue-50 focus-visible:ring-2 dark:text-[#a9b7ff] dark:hover:bg-zinc-800"
                    title="将当前文档加入助手输入框"
                  >
                    <Sparkles className="size-3.5" aria-hidden />
                    AI 引用
                  </button>
                )}
                {active?.url !== 'work://studio/welcome' && (
                  <ResourceToolbar active={active} compact />
                )}
                {layout?.sidebar.width !== 0 && (
                  <button
                    type="button"
                    className="flex w-8 shrink-0 items-center justify-center rounded text-zinc-500 hover:bg-zinc-200 focus-visible:ring-2 dark:text-zinc-400 dark:hover:bg-zinc-800"
                    title={scene.aiOpen ? '专注查看' : '还原布局'}
                    aria-label={scene.aiOpen ? '专注查看' : '还原布局'}
                    onClick={() => patch({ aiOpen: !scene.aiOpen })}
                  >
                    {scene.aiOpen ? (
                      <Maximize2 className="size-4" />
                    ) : (
                      <Columns2 className="size-4" />
                    )}
                  </button>
                )}
              </>
            )
          }
          active={groups.find((g) => g.active)?.id ?? ''}
          onSelect={(id) => runViewCommand('views.activate', { id })}
          onClose={(id) => runViewCommand('views.close', { id })}
          onTogglePin={(id) => runViewCommand('views.togglePin', { id })}
          onMove={(fromId, toId) =>
            runViewCommand('views.move', { fromId, toId })
          }
          onRetry={(id) => runViewCommand('views.reload', { id })}
          bulkClose={{
            closeOthers: (id) => runViewCommand('views.closeOthers', { id }),
            closeLeft: (id) => runViewCommand('views.closeToLeft', { id }),
            closeRight: (id) => runViewCommand('views.closeToRight', { id }),
            closeAll: () => runViewCommand('views.closeAll'),
          }}
        />
      </div>

      {showAddress && (
        <div className="shell-resource-toolbar flex items-center gap-2 border-b border-zinc-200 bg-zinc-100 px-2 dark:border-zinc-800 dark:bg-[#1a1c1d]">
          <div className="min-w-0 flex-1">
            <ResourceToolbar active={active} />
          </div>
          {webActivity}
          {openAssistant}
        </div>
      )}
      {/* ── 内容区：仅空态占位；视图内容全部由 WebContentsView 覆盖 ── */}
      <div className="shell-resource-content overflow-hidden">
        {active?.state === 'loading' && (
          <div
            role="status"
            className="flex h-full items-center justify-center text-xs text-zinc-500 dark:text-zinc-400"
          >
            正在打开…
          </div>
        )}
        {views.length === 0 && (
          <div className="pointer-events-none h-full flex flex-col items-center justify-center text-zinc-400 dark:text-zinc-600 text-[12px] gap-2 px-6 text-center">
            <FileText className="w-6 h-6 opacity-50" />
            <span>从左侧打开文档后，将在此处编辑</span>
          </div>
        )}
      </div>
    </>
  );
}
