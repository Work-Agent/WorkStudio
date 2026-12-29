/**
 * ResourceTree —— 资源侧栏森林。
 *
 * 每个 ResourceGroup 是一棵树；整个侧栏是森林。
 * 分组、目录可折叠，文件/条目点击走 workspace/<wsId>/resources 的 open action。
 */
import { useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  X,
} from 'lucide-react';
import type {
  ResourceGroup,
  ResourceNode,
} from '../../../../../shared/resources.ts';
import { command } from '../../../../shared/api/bridge.ts';
import { popupMenu } from '../../../../shared/api/runtime.ts';
import { askConfirm, askInput } from '../../../../shared/api/dialog.ts';
import { openResourceNode } from '../../../../shared/domains/resources.ts';
import {
  localFileMenuItems,
  runLocalFileAction,
} from '../../../../shared/domains/fileActions.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { useActiveWorkspaceId } from '../../domains/windows.ts';
import { useScene } from '../../domains/scene.ts';
import { groupIconOf } from './groupIcon.ts';
import { SnapshotsPanel } from './SnapshotsPanel.tsx';
import { formatTime } from './time.ts';

/** 原生菜单来源；节点/分组由打开菜单时记下。 */
const MENU_SOURCE = 'resource-tree';

interface MenuTarget {
  node?: ResourceNode;
  group?: ResourceGroup;
}

function menuItemsOf(target: MenuTarget): Array<{
  id: string;
  label: string;
}> {
  const { node, group } = target;
  if (!node) {
    const items: Array<{ id: string; label: string }> = [];
    if (group?.definitionId === 'sites') {
      items.push({ id: 'removeSite', label: '删除站点' });
    }
    items.push({ id: 'refresh', label: '刷新列表' });
    return items;
  }
  const ref = typeof node.meta?.['ref'] === 'string' ? node.meta['ref'] : '';
  const items: Array<{ id: string; label: string }> = [
    { id: 'open', label: '打开' },
  ];
  // 引用是「把这份材料带进对话」：目录没有内容可读，不列。
  if (node.type === 'file' && ref.startsWith('file://')) {
    items.push({ id: 'cite', label: 'AI引用' });
  }
  if (ref.startsWith('file://')) {
    items.push(
      ...localFileMenuItems(ref, { directory: node.type === 'dir' }),
      { id: 'rename', label: '重命名' },
      { id: 'remove', label: '删除' },
    );
  }
  return items;
}

function openNode(node: ResourceNode): void {
  if (node.state?.disabled === true) return;
  void openResourceNode(node).catch((error: unknown) =>
    notifyError(error instanceof Error ? error.message : String(error), 'open'),
  );
}

function closeNode(node: ResourceNode, wsId: string | null): void {
  const viewId = node.meta?.['viewId'];
  if (typeof viewId === 'string' && wsId) {
    void command('shell', `${wsId}/views`, 'close', {
      id: viewId,
      reason: 'user',
    }).catch(() => undefined);
  }
}

function Favicon({ url }: { url: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) {
    return <FileText className="w-4 h-4 text-zinc-400 dark:text-zinc-500" />;
  }
  return (
    <img
      src={url}
      alt=""
      onError={() => setBroken(true)}
      className="w-4 h-4 rounded-sm object-contain"
    />
  );
}

function NodeIcon({
  node,
  group,
  expanded,
}: {
  node: ResourceNode;
  group: ResourceGroup;
  expanded: boolean;
}) {
  if (node.icon) return <Favicon url={node.icon} />;
  if (node.type === 'dir') {
    return expanded ? (
      <FolderOpen className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />
    ) : (
      <Folder className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />
    );
  }
  if (String(node.meta?.['source'] ?? '') === 'web') {
    return <Globe className="w-4 h-4 text-zinc-400 dark:text-zinc-500" />;
  }
  if (group.definitionId === 'settings') {
    return <FileText className="w-4 h-4 text-zinc-400 dark:text-zinc-500" />;
  }
  return <FileText className="w-4 h-4 text-zinc-400 dark:text-zinc-500" />;
}

function NodeRow({
  node,
  group,
  depth,
  wsId,
  expanded,
  onToggle,
  onMenu,
}: {
  node: ResourceNode;
  group: ResourceGroup;
  depth: number;
  wsId: string | null;
  expanded: (key: string, fallback: boolean) => boolean;
  onToggle: (key: string, next: boolean) => void;
  onMenu: (event: React.MouseEvent, target: MenuTarget) => void;
}) {
  const branch = node.type === 'dir' && Boolean(node.children?.length);
  const isOpen = branch ? expanded(`n:${node.key}`, false) : false;
  const active = node.state?.active === true;
  const opened = node.state?.open === true;
  const indent = 8 + depth * 12;

  return (
    <div role="treeitem" aria-expanded={branch ? isOpen : undefined}>
      <div
        data-testid={
          node.type === 'dir' ? 'sidebar-tree-dir' : 'sidebar-tree-item'
        }
        onClick={() =>
          branch ? onToggle(`n:${node.key}`, !isOpen) : openNode(node)
        }
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu(event, { node, group });
        }}
        className={`group relative flex items-center pr-1.5 min-h-[32px] rounded-md cursor-pointer transition-colors ${
          active
            ? 'bg-zinc-200/70 dark:bg-[#2a2d2e]'
            : 'hover:bg-zinc-200/60 dark:hover:bg-[#2a2d2e]'
        }`}
        style={{ paddingLeft: indent }}
        title={node.subtitle ? `${node.title}\n${node.subtitle}` : node.title}
      >
        {active && (
          <span className="absolute left-0 top-1 bottom-1 w-0.5 bg-[#4F6BED] rounded-r" />
        )}
        <span className="shrink-0 w-4 flex items-center justify-center">
          {branch && (
            <ChevronRight
              className={`w-3.5 h-3.5 text-zinc-400 dark:text-zinc-500 transition-transform ${
                isOpen ? 'rotate-90' : ''
              }`}
            />
          )}
        </span>
        <span className="shrink-0 w-5 flex items-center justify-center">
          <NodeIcon node={node} group={group} expanded={isOpen} />
        </span>
        <span className="ml-1.5 flex-1 min-w-0 truncate text-[13px] text-zinc-700 dark:text-zinc-200">
          {node.title}
        </span>
        {node.badge && (
          <span className="ml-1 shrink-0 rounded bg-zinc-100 px-1 text-[10px] text-zinc-500 dark:bg-[#23272a] dark:text-zinc-400">
            {node.badge}
          </span>
        )}
        {node.type === 'item' && opened && (
          <button
            type="button"
            title="关闭"
            onClick={(event) => {
              event.stopPropagation();
              closeNode(node, wsId);
            }}
            className="ml-1 shrink-0 w-5 h-5 rounded flex items-center justify-center text-zinc-400 opacity-0 group-hover:opacity-100 hover:text-zinc-700 dark:hover:text-zinc-200"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {branch && isOpen && (
        <div role="group">
          {node.children?.map((child) => (
            <NodeRow
              key={child.key}
              node={child}
              group={group}
              depth={depth + 1}
              wsId={wsId}
              expanded={expanded}
              onToggle={onToggle}
              onMenu={onMenu}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function GroupIcon({ group }: { group: ResourceGroup }) {
  const { Icon, iconUrl } = groupIconOf(group);
  const [broken, setBroken] = useState(false);
  if (iconUrl && !broken) {
    return (
      <img
        src={iconUrl}
        alt=""
        onError={() => setBroken(true)}
        className="w-4 h-4 rounded-sm object-contain"
      />
    );
  }
  return <Icon className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />;
}

function GroupBlock({
  group,
  wsId,
  expanded,
  onToggle,
  onMenu,
}: {
  group: ResourceGroup;
  wsId: string | null;
  expanded: (key: string, fallback: boolean) => boolean;
  onToggle: (key: string, next: boolean) => void;
  onMenu: (event: React.MouseEvent, target: MenuTarget) => void;
}) {
  const key = `g:${group.id}`;
  const isOpen = expanded(key, group.definitionId !== 'docs');
  return (
    <div role="treeitem" aria-expanded={isOpen} data-group={group.id}>
      <div
        data-testid="sidebar-tree-group"
        data-group={group.id}
        onClick={() => onToggle(key, !isOpen)}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu(event, { group });
        }}
        className="group relative flex items-center min-h-[32px] rounded-md cursor-pointer px-1.5 transition-colors hover:bg-zinc-200/60 dark:hover:bg-[#2a2d2e]"
      >
        <span className="shrink-0 w-4 flex items-center justify-center">
          <ChevronRight
            className={`w-3.5 h-3.5 text-zinc-400 dark:text-zinc-500 transition-transform ${
              isOpen ? 'rotate-90' : ''
            }`}
          />
        </span>
        <span className="shrink-0 w-5 flex items-center justify-center">
          <GroupIcon group={group} />
        </span>
        <span className="ml-1.5 flex-1 min-w-0 truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
          {group.label}
        </span>
        <span className="ml-1 shrink-0 text-[11px] text-zinc-400 dark:text-zinc-500">
          {group.definitionId === 'email' && group.count
            ? '最近 ' + group.countLabel
            : group.countLabel}
        </span>
        {group.updatedAt > 0 && (
          <span className="ml-1.5 shrink-0 text-[11px] text-zinc-400 dark:text-zinc-500">
            {formatTime(group.updatedAt)}
          </span>
        )}
      </div>
      {isOpen && (
        <div role="group">
          {group.state === 'error' ? (
            <div
              className="px-2 py-2 text-[11px] text-red-500"
              title={group.diagnostics?.join('\n')}
            >
              列表加载失败
            </div>
          ) : group.roots.length === 0 ? (
            <div className="px-2 py-1.5 text-[11px] text-zinc-400 dark:text-zinc-500">
              {group.empty?.text ?? `暂无${group.label}`}
            </div>
          ) : (
            group.roots.map((node) => (
              <NodeRow
                key={node.key}
                node={node}
                group={group}
                depth={1}
                wsId={wsId}
                expanded={expanded}
                onToggle={onToggle}
                onMenu={onMenu}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}

export function ResourceTree({
  groups,
  collapsed = false,
}: {
  groups: ResourceGroup[];
  collapsed?: boolean;
}) {
  const wsId = useActiveWorkspaceId();
  const { patch } = useScene();
  const [state, setState] = useState<Record<string, boolean>>({});
  const menuTarget = useRef<MenuTarget | null>(null);

  const runMenu = async (actionId: string): Promise<void> => {
    const target = menuTarget.current;
    menuTarget.current = null;
    if (!target || !wsId) return;
    const resource = `${wsId}/resources`;
    const ref =
      typeof target.node?.meta?.['ref'] === 'string'
        ? (target.node.meta['ref'] as string)
        : '';
    try {
      if (actionId === 'open' && target.node) {
        await openResourceNode(target.node);
        return;
      }
      if (actionId === 'cite') {
        // 引用落进主进程队列，助手取走即成为待发附件；面板收起时一并展开。
        // 图标跟着节点走：树上是插件自带的 icon.svg，chip 上就是它。
        const icon = target.node?.icon;
        await command('agent', `${wsId}/sessions`, 'cite', {
          ref,
          ...(typeof icon === 'string' ? { icon } : {}),
        });
        patch({ aiOpen: true });
        return;
      }
      if (
        actionId === 'openFolder' ||
        actionId === 'reveal' ||
        actionId === 'openWithApp' ||
        actionId === 'copyPath' ||
        actionId === 'saveAs'
      ) {
        await runLocalFileAction(actionId, ref);
        return;
      }
      if (actionId === 'rename' && target.node) {
        const name = await askInput(wsId, {
          title: '重命名',
          prefill: target.node.title,
        });
        if (name && name !== target.node.title) {
          await command('workspace', resource, 'rename', { ref, name });
        }
        return;
      }
      if (actionId === 'remove' && target.node) {
        const confirmed = await askConfirm(wsId, {
          title: '删除',
          message: `确定删除「${target.node.title}」？`,
        });
        if (confirmed) {
          await command('workspace', resource, 'remove', { ref });
        }
        return;
      }
      if (actionId === 'refresh') {
        await command('workspace', resource, 'refresh', {});
        return;
      }
      if (actionId === 'removeSite' && target.group) {
        const domain = target.group.label;
        const confirmed = await askConfirm(wsId, {
          title: '删除站点',
          message: `删除 ${domain} 的全部快照？`,
        });
        if (confirmed) {
          await command('web', 'web', 'removeSite', { domain });
        }
      }
    } catch (error) {
      notifyError(
        error instanceof Error ? error.message : String(error),
        'resources',
      );
    }
  };

  const runRef = useRef(runMenu);
  useEffect(() => {
    runRef.current = runMenu;
  });
  useEffect(() => {
    return popupMenu.onSelect((event) => {
      if (event.source !== MENU_SOURCE) return;
      void runRef.current(event.actionId);
    });
  }, []);

  const openMenu = (event: React.MouseEvent, target: MenuTarget): void => {
    menuTarget.current = target;
    void popupMenu.show({ source: MENU_SOURCE, items: menuItemsOf(target) });
  };
  const expanded = (key: string, fallback: boolean): boolean =>
    state[key] ?? fallback;
  const onToggle = (key: string, next: boolean): void => {
    setState((current) => ({ ...current, [key]: next }));
  };
  if (collapsed) {
    return (
      <div className="flex flex-col items-center gap-1">
        {groups.map((group) => (
          <div
            key={group.id}
            data-testid="sidebar-tree-group"
            data-group={group.id}
            title={group.label}
            className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-200 dark:text-zinc-300 dark:hover:bg-[#2a2d2e]"
          >
            <GroupIcon group={group} />
          </div>
        ))}
      </div>
    );
  }
  const renderGroup = (group: ResourceGroup) => (
    <GroupBlock
      key={group.id}
      group={group}
      wsId={wsId}
      expanded={expanded}
      onToggle={onToggle}
      onMenu={openMenu}
    />
  );
  return (
    <>
      {groups.some((group) => group.definitionId !== 'docs') && (
        <h2 className="px-2 py-1.5 text-xs font-medium text-zinc-500 dark:text-zinc-400">
          业务应用
        </h2>
      )}
      <div role="tree" aria-label="业务入口" className="space-y-0.5">
        {groups
          .filter((group) => group.definitionId !== 'docs')
          .map(renderGroup)}
      </div>
      <details open className="group/materials">
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2 text-[13px] font-semibold hover:bg-zinc-200/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] dark:hover:bg-zinc-800 [&::-webkit-details-marker]:hidden">
          <Folder
            className="size-4 text-zinc-500 dark:text-zinc-400"
            aria-hidden
          />
          <span className="flex-1">工作资料</span>
          <ChevronRight
            className="size-3.5 text-zinc-500 group-open/materials:rotate-90 dark:text-zinc-400"
            aria-hidden
          />
        </summary>
        <div className="ml-2 border-l border-zinc-200 pl-1.5 dark:border-zinc-800">
          <div role="tree" aria-label="本地文档">
            {groups
              .filter((group) => group.definitionId === 'docs')
              .map(renderGroup)}
          </div>
          <SnapshotsPanel />
        </div>
      </details>
    </>
  );
}
