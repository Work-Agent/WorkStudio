/**
 * S2 左栏 Sidebar —— 资料、已保存网页与搜索。
 */
import { Search } from 'lucide-react';
import { useResourceForest } from '../../../../shared/domains/resources.ts';
import { useScene } from '../../domains/scene.ts';
import { useSidebarStore } from '../../domains/sidebar.ts';
import { OpenViewsRail } from './OpenViewsRail.tsx';
import { ResourceTree } from './ResourceTree.tsx';
import { SearchPanel } from './SearchPanel.tsx';
import { SidebarNav } from './SidebarNav.tsx';
import { SnapshotsPanel } from './SnapshotsPanel.tsx';

export function Sidebar() {
  const view = useSidebarStore((s) => s.view);
  const { scene, patch } = useScene();
  const collapsed = scene.sidebarCollapsed ?? false;
  const expand = (): void => patch({ sidebarCollapsed: false });
  const groups = useResourceForest();
  const visible = groups.filter(
    (group) => group.section === 'resources' && group.definitionId !== 'sites',
  );

  return (
    <div className="flex h-full w-full" data-testid="sidebar">
      <div className="flex-1 flex flex-col bg-zinc-50 dark:bg-[#1A1C1D] min-w-0">
        <SidebarNav />
        <div className="flex-1 overflow-y-auto px-1 py-1 space-y-1">
          {view === 'search' ? (
            collapsed ? (
              <div className="flex flex-col items-center pt-1">
                <button
                  type="button"
                  title="展开搜索"
                  onClick={expand}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-[#2a2d2e] dark:hover:text-zinc-100"
                >
                  <Search className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <SearchPanel />
            )
          ) : collapsed ? (
            <OpenViewsRail />
          ) : (
            <>
              <ResourceTree groups={visible} />
              <SnapshotsPanel />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
