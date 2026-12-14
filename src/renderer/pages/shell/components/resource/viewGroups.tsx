import type { PluginRegistrySnapshot } from '@work-studio/sdk';
import { House, Package, Settings, Sparkles } from 'lucide-react';
import {
  groupViews,
  localDocumentRef,
  parsePluginUrl,
} from '../../../../../shared/pages.ts';
import type { ViewEntry } from '../../../../../shared/types.ts';
import {
  command,
  useResource,
  useWorkspaceId,
} from '../../../../shared/api/bridge.ts';
import { displayPath } from '../../../../shared/api/pathDisplay.ts';
import { PluginIcon } from '../../../../shared/PluginIcon.tsx';
import { useLayout } from '../../domains/layout.ts';
import { typeIcon } from './typeIcon.ts';

export function viewLabel(view: ViewEntry) {
  const ref = localDocumentRef(view.url);
  const path = ref ? displayPath(ref) : undefined;
  return {
    label: path?.split('/').at(-1) || view.title,
    tooltip: path || view.title,
  };
}

export function usePlugins() {
  return useResource<Pick<PluginRegistrySnapshot, 'installed'>>(
    'plugin',
    'registry',
    { installed: [] },
  ).installed;
}

/** 两个入口只合并显示，命令仍然以真实视图为目标。 */
export function useViewGroups(views: ViewEntry[], placement: 'rail' | 'tabs') {
  const plugins = usePlugins();
  const ws = useWorkspaceId();
  const layout = useLayout();
  return groupViews(views).map((members) => {
    const first = members[0]!;
    const active = members.find((v) => v.active);
    const view = active ?? first;
    const id =
      view.type === 'extension' ? parsePluginUrl(view.url)?.id : undefined;
    const plugin = id ? plugins.find((entry) => entry.id === id) : undefined;
    const grouped = id && members.length > 1;
    const name = plugin?.name ?? id;
    const rail = placement === 'rail';
    const identity = viewLabel(view);
    const label =
      grouped && name && !localDocumentRef(view.url) ? name : identity.label;
    const Icon =
      view.url === 'work://studio/welcome'
        ? rail
          ? Sparkles
          : House
        : view.url.startsWith('work://studio/settings')
          ? Settings
          : id
            ? Package
            : typeIcon(view.type);
    return {
      id: first.id,
      label,
      tooltip: grouped
        ? `${name} · 已打开 ${members.length} 页\n${identity.tooltip}`
        : identity.tooltip,
      icon: plugin ? (
        <PluginIcon entry={plugin} className="size-full object-contain" />
      ) : (
        <Icon className="size-full" />
      ),
      active: !!active,
      dirty: members.some((v) => v.dirty),
      conflict: members.some((v) => v.conflict),
      pinned: members.some((v) => v.pinned),
      missing: !grouped && view.missing,
      error: !grouped && view.state === 'error',
      ...(grouped
        ? {
            group: {
              pluginId: id,
              count: members.length,
              show: (element: HTMLElement) => {
                if (!ws || !layout) return;
                const rect = element.getBoundingClientRect();
                void command('shell', `${ws}/viewMenu`, 'show', {
                  pluginId: id,
                  x: (rail ? rect.right + 16 : rect.left) - layout.overlay.x,
                  y: (rail ? rect.top - 4 : rect.bottom + 5) - layout.overlay.y,
                });
              },
            },
          }
        : {}),
    };
  });
}
