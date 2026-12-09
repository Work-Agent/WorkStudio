/**
 * 工作区导航栏的工作区选择器。
 *
 * 弹出面板 = 原生 Menu.popup（中栏扩展视图恒绘制于 DOM 之上——DOM 弹层必被遮挡）；
 * 按钮本体保留 DOM（工作区名 + 图标常态展示），仅弹出层走原生。
 * 工作区清单来自主进程 `agent.workspaces`（ws/<wsId>/workspace.json 投影）。
 */
import { useEffect } from 'react';
import { ChevronDown, FolderOpen } from 'lucide-react';
import type { PopupMenuItem } from '../../../../../shared/types.ts';
import { command } from '../../../../shared/api/bridge.ts';
import { electronAPI, popupMenu } from '../../../../shared/api/runtime.ts';
import {
  useWorkspaces,
  useWindowWorkspaceId,
} from '../../../../shared/domains/workspaces.ts';

/** popup 菜单 source 标识（路由回本组件处理器）。 */
const MENU_SOURCE = 'workspace';

export function WorkspaceSelect({ compact = false }: { compact?: boolean }) {
  const { list, current: registryCurrent, open } = useWorkspaces();
  // 标题栏显示本窗口绑定的工作区：选一个工作区是切到（或新建）它的窗口，
  // 不是把当前窗口改绑——用 registry.current 会让所有窗口都显示最近激活的那个。
  const windowWorkspaceId = useWindowWorkspaceId();
  const current =
    list.find((ws) => ws.id === windowWorkspaceId) ?? registryCurrent;
  const workspacePath = current?.path ?? '';
  const workspaceName = current?.name ?? '选择工作区';

  const pickWorkspace = async (): Promise<void> => {
    const dir = await command<string | null>(
      'shell',
      'native',
      'pickDirectory',
      {},
    );
    if (dir) await open(dir);
  };

  const openMenu = (): void => {
    const items: PopupMenuItem[] = [];
    const currentPath = workspacePath;
    for (const ws of list.slice(0, 8)) {
      items.push({
        id: `ws:${ws.path}`,
        label: `${ws.id === current?.id ? '✓ ' : ''}${ws.name}`,
        disabled: ws.id === current?.id,
      });
    }
    if (items.length === 0) {
      items.push({ id: 'current', label: '尚未注册工作区', disabled: true });
    }
    items.push({ id: 'pick', label: '选择目录…' });
    if (currentPath) {
      items.push({ id: 'reveal', label: '在系统文件管理器中打开' });
      items.push({ id: 'manage', label: '工作区管理…' });
    }
    void popupMenu.show({ source: MENU_SOURCE, items });
  };

  // 选中回执（source 路由）
  useEffect(() => {
    return popupMenu.onSelect((e) => {
      if (e.source !== MENU_SOURCE) return;
      if (e.actionId === 'pick') void pickWorkspace();
      else if (e.actionId === 'reveal') {
        if (workspacePath) void electronAPI.openPath(workspacePath);
      } else if (e.actionId === 'manage') {
        void command('settings', 'pages', 'open', { pageId: 'workspaces' });
      } else if (e.actionId.startsWith('ws:')) {
        void open(e.actionId.slice(3));
      }
    });
  }, [open]);

  return (
    <button
      data-testid="workspace-select"
      type="button"
      onClick={openMenu}
      aria-haspopup="menu"
      aria-label={`切换工作区，当前为${workspaceName}`}
      className={`flex h-8 min-w-0 items-center gap-1 rounded-md text-zinc-600 transition-colors hover:bg-zinc-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:text-zinc-300 dark:hover:bg-[#2f3233] ${compact ? 'w-6 justify-center' : 'flex-1 px-1'}`}
      title={`切换工作区 · ${workspaceName}`}
    >
      <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[#4F6BED]" aria-hidden />
      {!compact && (
        <>
          <span className="shrink-0 whitespace-nowrap text-[12px] font-medium">
            切换工作区
          </span>
          {workspacePath && (
            <span
              data-testid="workspace-name"
              className="max-w-32 truncate text-[12px] text-zinc-500 dark:text-zinc-400"
            >
              {workspaceName}
            </span>
          )}
          <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400" aria-hidden />
        </>
      )}
    </button>
  );
}
