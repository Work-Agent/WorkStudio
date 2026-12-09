/**
 * S1 应用壳层 TitleBar —— architecture.md §2.2。
 *
 *   - 左区：① 工作区选择器 + ② 侧栏开关（同一布局分组，次序可互换）
 *   - 中区：资源地址栏（浏览器地址栏语义：url + spinner + 按类型动作）
 *   - 右区：设置与助手开关
 */
import {
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Sparkles,
} from 'lucide-react';
import { command } from '../../../../shared/api/bridge.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { useScene } from '../../domains/scene.ts';
import { ResourceToolbar } from './ResourceToolbar.tsx';
import { WorkspaceSelect } from './WorkspaceSelect.tsx';

export function TitleBar() {
  const { scene, patch } = useScene();
  const sidebarCollapsed = scene.sidebarCollapsed ?? false;
  const aiOpen = scene.aiOpen ?? true;

  const toolbarButton = (active: boolean): string =>
    `flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-[12px] font-medium whitespace-nowrap transition-colors ${
      active
        ? 'text-[#4F6BED] dark:text-[#6c86f0] hover:bg-zinc-200 dark:hover:bg-[#2f3233]'
        : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-[#2f3233] hover:text-zinc-900 dark:hover:text-zinc-100'
    }`;

  const openSettings = async (): Promise<void> => {
    try {
      await command('settings', 'pages', 'open', {});
    } catch (error) {
      notifyError(
        error instanceof Error ? error.message : String(error),
        'settings',
      );
    }
  };

  return (
    <div className="titlebar shrink-0 flex items-center gap-1.5 border-b border-l border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-[#1A1C1D] select-none">
      {/* ── 左区：① 工作区选择器 + ② 侧栏开关（弹出层 = 原生菜单） ── */}
      <div className="flex items-center gap-0.5 shrink-0">
        <WorkspaceSelect />
        <button
          onClick={() => patch({ sidebarCollapsed: !sidebarCollapsed })}
          data-testid="sidebar-toggle"
          title={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
          className="h-8 w-8 rounded-md flex items-center justify-center text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-[#2f3233] hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen className="w-4 h-4" />
          ) : (
            <PanelLeftClose className="w-4 h-4" />
          )}
        </button>
      </div>

      {/* 拖拽区 + 中央地址栏 */}
      <div className="flex-1 min-w-0 flex justify-center px-2">
        <ResourceToolbar />
      </div>

      <div
        className="flex shrink-0 items-center"
        role="group"
        aria-label="应用操作"
      >
        <button
          type="button"
          onClick={() => void openSettings()}
          data-testid="titlebar-settings"
          title="设置"
          className={toolbarButton(false)}
        >
          <Settings className="h-4 w-4" aria-hidden />
          设置
        </button>
      </div>
      <div className="shrink-0 border-l border-zinc-200 pl-1 dark:border-zinc-700">
        <button
          type="button"
          onClick={() => patch({ aiOpen: !aiOpen })}
          title={aiOpen ? '收起 AI 对话' : '展开 AI 对话'}
          aria-expanded={aiOpen}
          className={toolbarButton(aiOpen)}
        >
          <Sparkles className="h-4 w-4" aria-hidden />
          {aiOpen ? '收起助手' : '打开助手'}
        </button>
      </div>
    </div>
  );
}
