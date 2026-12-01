/**
 * 收起侧栏的文件 rail：只展示已经打开的文件 / 视图。
 *
 * 完整资源森林只在展开状态渲染；收起后回到“打开项”图标列。
 * 订阅走 `useViews`（与标签栏同一处地址定义），不在此处另拼资源地址。
 */
import { Globe, Settings, Sparkles } from 'lucide-react';
import type { ViewEntry } from '../../../../../shared/types.ts';
import { useViewCommands, useViews } from '../../domains/views.ts';
import { typeIcon } from '../resource/typeIcon.ts';

const BUTTON =
  'flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border border-transparent text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-[#2a2d2e] dark:hover:text-zinc-100';

function iconOf(view: ViewEntry) {
  if (view.url.startsWith('work://studio/settings')) return Settings;
  if (view.url.startsWith('work://studio/welcome')) return Sparkles;
  if (view.type === 'browser') return Globe;
  return typeIcon(view.type);
}

export function OpenViewsRail() {
  const views = useViews();
  const runViewCommand = useViewCommands();

  return (
    <div
      data-testid="open-view-rail"
      className="flex flex-col items-center gap-1 pt-1"
    >
      {views.map((view) => {
        const Icon = iconOf(view);
        return (
          <button
            key={view.id}
            type="button"
            data-testid="open-view-rail-item"
            title={view.title}
            onClick={() => runViewCommand('views.activate', { id: view.id })}
            className={`${BUTTON} ${
              view.active
                ? 'border-[#4F6BED]/40 bg-[#4F6BED]/10 text-[#4F6BED] dark:text-[#8ea3f5]'
                : ''
            }`}
          >
            <Icon className="h-4 w-4" />
          </button>
        );
      })}
    </div>
  );
}
