/** 场景投影：写入 shell/<wsId>/layout 的 scene 字段；没有持久值时用默认布局。 */
import {
  DEFAULT_LEFT_PX,
  DEFAULT_RIGHT_PX,
} from '../../../../shared/layout.ts';
import { useCallback } from 'react';
import { command, useResource } from '../../../shared/api/bridge.ts';
import { useActiveWorkspaceId } from './windows.ts';

export interface SceneState {
  sidebarCollapsed?: boolean;
  splitMode?: import('../../../../shared/layout.ts').SplitMode;
  aiOpen?: boolean;
  aiFloating?: boolean;
  paneWidths?: { left: number; right: number };
}

interface LayoutRecord {
  windowId: string;
  scene?: SceneState;
}

const EMPTY: SceneState = {
  sidebarCollapsed: false,
  splitMode: 'business',
  aiOpen: true,
  aiFloating: false,
  paneWidths: { left: DEFAULT_LEFT_PX, right: DEFAULT_RIGHT_PX },
};

export function useScene(): {
  scene: SceneState;
  patch(patch: SceneState): void;
} {
  const wsId = useActiveWorkspaceId();
  const record = useResource<LayoutRecord | null>(
    'shell',
    wsId ? `${wsId}/layout` : null,
    null,
  );
  const scene = record?.scene;
  const patch = useCallback(
    (next: SceneState) => {
      if (!wsId) return;
      void command('shell', `${wsId}/layout`, 'scene', {
        patch: next,
      }).catch(() => undefined);
    },
    [wsId],
  );
  return {
    scene: { ...EMPTY, ...scene },
    patch,
  };
}

export function useSceneValue<T>(
  value: (scene: SceneState) => T | undefined,
  fallback: T,
): T {
  return value(useScene().scene) ?? fallback;
}
