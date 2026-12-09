/**
 * SidebarNav —— Sidebar 顶部视图切换（资料 / 搜索）。
 *
 * 设置入口在 TitleBar；搜索与快照都在侧栏面板内完成，不额外开标签。
 * 形态随 sidebarCollapsed：
 *   展开 = 带文字的导航，可随栏宽换行；
 *   收起（56px 图标列）= 「视图」按钮 + 原生菜单下拉。
 */
import { useEffect } from 'react';
import { ChevronDown } from 'lucide-react';
import type { PopupMenuItem } from '../../../../../shared/types.ts';
import { popupMenu } from '../../../../shared/api/runtime.ts';
import { useScene } from '../../domains/scene.ts';
import { useSidebarStore } from '../../domains/sidebar.ts';

type NavId = 'main' | 'search';

const ITEMS = [
  { id: 'main', label: '资料', testId: 'sidebar-nav-resources' },
  { id: 'search', label: '搜索', testId: 'sidebar-nav-search' },
] as const;

/** popup 菜单 source 标识（路由回本组件处理器）。 */
const MENU_SOURCE = 'sidebar-nav';

const isNavId = (value: string): value is NavId =>
  value === 'main' || value === 'search';

function navClass(active: boolean): string {
  return `flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-md text-[12px] font-medium transition-colors ${
    active
      ? 'text-[#4F6BED] dark:text-[#6c86f0] bg-[#4F6BED]/10'
      : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-[#2a2d2e] hover:text-zinc-900 dark:hover:text-zinc-100'
  }`;
}

export function SidebarNav() {
  const view = useSidebarStore((s) => s.view);
  const setView = useSidebarStore((s) => s.setView);
  const { scene } = useScene();
  const collapsed = scene.sidebarCollapsed ?? false;
  const active = ITEMS.find((item) => item.id === view) ?? ITEMS[0];

  // 收起态：原生菜单选中回执（source 路由）
  useEffect(() => {
    return popupMenu.onSelect((e) => {
      if (e.source !== MENU_SOURCE) return;
      if (isNavId(e.actionId)) setView(e.actionId);
    });
  }, [setView]);

  const openMenu = (): void => {
    const items: PopupMenuItem[] = ITEMS.map((item) => ({
      id: item.id,
      label: `${active.id === item.id ? '✓ ' : ''}${item.label}`,
    }));
    void popupMenu.show({ source: MENU_SOURCE, items });
  };

  return (
    <nav
      aria-label="侧栏视图"
      data-testid="sidebar-nav"
      className={`flex min-h-9 shrink-0 items-center border-b border-zinc-200 px-1 py-0.5 dark:border-zinc-800 ${
        collapsed ? 'justify-center' : 'flex-wrap gap-0.5'
      }`}
    >
      {collapsed ? (
        <button
          type="button"
          data-testid="sidebar-nav-menu"
          data-active="true"
          title={`视图：${active.label}（点击切换）`}
          aria-label={`切换侧栏视图，当前为${active.label}`}
          aria-haspopup="menu"
          onClick={openMenu}
          className={`${navClass(true)} gap-0.5 px-1 hover:bg-[#4F6BED]/15`}
        >
          视图
          <ChevronDown className="h-3 w-3 opacity-70" aria-hidden />
        </button>
      ) : (
        ITEMS.map((item) => {
          const isActive = item.id === view;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={item.testId}
              data-active={isActive ? 'true' : 'false'}
              aria-pressed={isActive}
              title={item.label}
              onClick={() => setView(item.id)}
              className={`${navClass(isActive)} px-1.5 ${item.id === 'search' ? 'ml-auto' : ''}`}
            >
              {item.label}
            </button>
          );
        })
      )}
    </nav>
  );
}
