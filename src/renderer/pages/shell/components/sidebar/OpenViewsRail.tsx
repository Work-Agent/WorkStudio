import { useViewCommands, useViews } from '../../domains/views.ts';
import { useViewGroups } from '../resource/viewGroups.tsx';

export function OpenViewsRail() {
  const groups = useViewGroups(useViews(), 'rail');
  const runViewCommand = useViewCommands();
  return (
    <div
      data-testid="open-view-rail"
      className="flex flex-col items-center gap-1 pt-1"
    >
      {groups.map(({ id, group, tooltip, icon, active }) => (
        <button
          key={id}
          type="button"
          data-testid="open-view-rail-item"
          data-plugin-group={group?.pluginId}
          title={tooltip}
          aria-label={tooltip}
          aria-current={active ? 'page' : undefined}
          aria-haspopup={group ? 'dialog' : undefined}
          onClick={(e) =>
            group
              ? group.show(e.currentTarget)
              : runViewCommand('views.activate', { id })
          }
          className={`relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg hover:bg-zinc-200/70 dark:hover:bg-[#2a2d2e] ${active ? 'bg-[#4F6BED]/10 text-[#405dde] dark:text-[#a9b7ff]' : 'text-zinc-500 dark:text-zinc-400'}`}
        >
          <span className="size-4">{icon}</span>
          {group && (
            <span className="absolute -right-1.5 -top-1 min-w-4 rounded-full bg-[#4f6bed] px-1 text-[10px] font-semibold leading-4 text-white ring-2 ring-[#f8f9fc] dark:ring-zinc-900">
              {group.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
