import { useCallback } from 'react';
import type { ViewEntry } from '../../../../shared/types.ts';
import { command, useResourceReady } from '../../../shared/api/bridge.ts';
import { useWindowWorkspaceId } from '../../../shared/domains/workspaces.ts';

interface ViewSnapshot {
  loading?: boolean;
  id: string;
  type: string;
  title: string;
  url?: string;
  active: boolean;
  pinned: boolean;
  dirty: boolean;
}

function viewEntry(view: ViewSnapshot): ViewEntry {
  return {
    id: view.id,
    tabKey: view.id,
    type: view.type === 'web' ? 'browser' : 'extension',
    extensionId: view.id,
    title: view.title,
    url: view.url ?? '',
    state: view.loading ? 'loading' : 'ready',
    active: view.active,
    pinned: view.pinned,
    dirty: view.dirty,
    missing: false,
    conflict: false,
  };
}

export function useViews(): ViewEntry[] {
  return useViewsReady().views;
}

/** 带「快照是否已到达」的视图列表：启动恢复欢迎页时不能把订阅中当成空。 */
export function useViewsReady(): { views: ViewEntry[]; ready: boolean } {
  const wsId = useWindowWorkspaceId();
  const { value, ready } = useResourceReady<ViewSnapshot[]>(
    'shell',
    wsId ? `${wsId}/views` : null,
    [],
  );
  return { views: value.map(viewEntry), ready };
}

export function useViewCommands(): (
  commandName: string,
  params?: unknown,
) => void {
  const wsId = useWindowWorkspaceId();
  return useCallback(
    (commandName: string, params: unknown = {}): void => {
      if (!wsId) return;
      const input =
        (params as { input?: unknown } | undefined)?.input ?? params;
      const value = (input ?? {}) as Record<string, unknown>;
      const id = String(
        value['id'] ?? value['viewId'] ?? value['fromId'] ?? '',
      );
      const send = (
        action: string,
        data: Record<string, unknown> = {},
      ): void => {
        void command('shell', `${wsId}/views`, action, data).catch(
          () => undefined,
        );
      };
      switch (commandName) {
        case 'views.activate':
          return send('activate', { id });
        case 'views.close':
          return send('close', { id, reason: 'user' });
        case 'views.togglePin':
          return send('pin', { id });
        case 'views.move':
          return send('move', {
            fromId: id,
            toId: String(value['toId'] ?? ''),
          });
        case 'views.reload':
          void command('shell', `${wsId}/view/${id}`, 'reload').catch(
            () => undefined,
          );
          return;
        case 'views.closeOthers':
          return send('closeOthers', { id, reason: 'user' });
        case 'views.closeToLeft':
          return send('closeLeft', { id, reason: 'user' });
        case 'views.closeToRight':
          return send('closeRight', { id, reason: 'user' });
        case 'views.closeAll':
          return send('closeAll', { reason: 'user' });
        case 'views.goBack':
          return send('goBack', { id });
        case 'views.goForward':
          return send('goForward', { id });
        case 'views.navigate':
          void command('shell', `${wsId}/view/${id}`, 'navigate', {
            url: String(value['url'] ?? ''),
          }).catch(() => undefined);
          return;
        case 'views.action':
        case 'views.runAction':
          return send('runAction', { id });
        default:
          return;
      }
    },
    [wsId],
  );
}
