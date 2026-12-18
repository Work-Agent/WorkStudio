import { useEffect, useLayoutEffect, useRef } from 'react';
import { WorkspaceMenu } from './WorkspaceMenu.tsx';
import { Check, FileText, Package, Pin, PinOff, X } from 'lucide-react';
import { parsePluginUrl, type ViewMenuAnchor } from '../../../shared/pages.ts';
import {
  command,
  useResource,
  useWorkspaceId,
} from '../../shared/api/bridge.ts';
import { PluginIcon } from '../../shared/PluginIcon.tsx';
import {
  usePlugins,
  viewLabel,
} from '../shell/components/resource/viewGroups.tsx';
import { useViewCommands, useViewsReady } from '../shell/domains/views.ts';

export function ViewMenu() {
  const ws = useWorkspaceId();
  const resource = ws ? `${ws}/viewMenu` : null;
  const { anchor } = useResource<{ anchor: ViewMenuAnchor | null }>(
    'shell',
    resource,
    { anchor: null },
  );
  if (resource && anchor && !('pluginId' in anchor))
    return <WorkspaceMenu anchor={anchor} resource={resource} />;
  return resource && anchor && 'pluginId' in anchor ? (
    <PageList anchor={anchor} resource={resource} />
  ) : null;
}

function PageList({
  anchor,
  resource,
}: {
  anchor: Extract<ViewMenuAnchor, { pluginId: string }>;
  resource: string;
}) {
  const { views, ready } = useViewsReady();
  const plugin = usePlugins().find((entry) => entry.id === anchor.pluginId);
  const members = views.filter(
    (v) =>
      v.type === 'extension' && parsePluginUrl(v.url)?.id === anchor.pluginId,
  );
  const run = useViewCommands();
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = () => void command('shell', resource, 'dismiss');
  const count = members.length;
  const title = plugin?.name ?? anchor.pluginId;

  useEffect(() => {
    const hide = () => void command('shell', resource, 'dismiss');
    window.addEventListener('blur', hide);
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('blur', hide);
      window.removeEventListener('resize', hide);
    };
  }, [resource]);

  useLayoutEffect(() => {
    const el = panel.current;
    if (!el || !ready) return;
    if (count < 2) {
      void command('shell', resource, 'dismiss');
      return;
    }
    el.style.left =
      Math.max(6, Math.min(anchor.x, innerWidth - el.offsetWidth - 8)) + 'px';
    el.style.top =
      Math.max(6, Math.min(anchor.y, innerHeight - el.offsetHeight - 8)) + 'px';
    if (!el.contains(document.activeElement)) {
      const current =
        el.querySelector<HTMLElement>('[aria-current="page"]') ??
        el.querySelector<HTMLElement>('[data-entry]');
      current?.focus({ preventScroll: true });
      current?.scrollIntoView({ block: 'nearest' });
    }
  }, [anchor, ready, count, resource]);

  return (
    <div
      className="fixed inset-0"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          dismiss();
          return;
        }
        const el = panel.current;
        if (!el) return;
        if (e.key === 'Tab') {
          const buttons = el.querySelectorAll('button');
          const first = buttons[0],
            last = buttons[buttons.length - 1];
          if (e.shiftKey && e.target === first) {
            e.preventDefault();
            last?.focus();
          }
          if (!e.shiftKey && e.target === last) {
            e.preventDefault();
            first?.focus();
          }
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const rows = Array.from(
          el.querySelectorAll<HTMLButtonElement>('[data-entry]'),
        );
        const i = rows.findIndex((b) =>
          b.parentElement?.contains(e.target as Node),
        );
        const next =
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? count - 1
              : (i + (e.key === 'ArrowDown' ? 1 : -1) + count) % count;
        rows[next]?.focus();
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-label={title}
        data-testid="view-group-menu"
        className="absolute flex max-h-[min(460px,calc(100vh-16px))] w-[286px] max-w-[calc(100vw-16px)] flex-col rounded-xl border border-zinc-200 bg-white p-1.5 text-[13px] text-zinc-800 shadow-[0_8px_28px_#14274b1a,0_2px_6px_#14274b09] dark:border-zinc-700 dark:bg-[#242628] dark:text-zinc-100"
      >
        <div className="mb-1.5 flex shrink-0 items-center gap-2 border-b border-zinc-200 px-2.5 py-2.5 dark:border-zinc-700">
          {plugin ? (
            <PluginIcon
              entry={plugin}
              className="size-4 shrink-0 object-contain text-[#4f6bed]"
            />
          ) : (
            <Package className="size-4" />
          )}
          <strong className="truncate font-semibold">{title}</strong>
          <span className="ml-auto shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
            已打开 {count} 页
          </span>
        </div>
        <div className="min-h-0 overflow-y-auto">
          {members.map((v) => {
            const { label, tooltip } = viewLabel(v);
            const PinIcon = v.pinned ? PinOff : Pin;
            return (
              <div
                key={v.id}
                className={`group flex items-center rounded-lg pr-1 ${v.active ? 'bg-[#edf2ff] text-[#3658df] dark:bg-[#36416d] dark:text-[#b5c2ff]' : 'hover:bg-zinc-100 dark:hover:bg-zinc-700'}`}
              >
                <button
                  type="button"
                  data-entry={v.id}
                  title={tooltip}
                  aria-current={v.active ? 'page' : undefined}
                  className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left focus-visible:outline-offset-[-2px]"
                  onClick={() => {
                    dismiss();
                    run('views.activate', { id: v.id });
                  }}
                >
                  {v.pinned ? (
                    <Pin className="size-4 shrink-0" />
                  ) : (
                    <FileText className="size-4 shrink-0 opacity-70" />
                  )}
                  <span className="truncate">{label}</span>
                  {v.dirty && (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-amber-500"
                      title="未保存"
                    />
                  )}
                  {v.active && <Check className="ml-auto size-4 shrink-0" />}
                </button>
                <button
                  type="button"
                  title={v.pinned ? '取消固定' : '固定标签页'}
                  aria-label={(v.pinned ? '取消固定' : '固定') + label}
                  className="rounded p-1 opacity-0 hover:bg-black/5 focus-visible:opacity-100 group-hover:opacity-100 dark:hover:bg-white/10"
                  onClick={() => run('views.togglePin', { id: v.id })}
                >
                  <PinIcon className="size-3.5" />
                </button>
                <button
                  type="button"
                  title="关闭"
                  aria-label={'关闭' + label}
                  className="rounded p-1 text-zinc-400 hover:bg-black/5 hover:text-red-500 dark:hover:bg-white/10"
                  onClick={() => run('views.close', { id: v.id })}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
