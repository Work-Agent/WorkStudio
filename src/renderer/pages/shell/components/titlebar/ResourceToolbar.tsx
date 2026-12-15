/**
 * TitleBar 中区资源地址栏 + 地址工具条（声明式动作，浏览器地址栏语义）—— architecture.md §2.2。
 *
 *   - 地址 = 激活视图的 `url`（本地文档 = 工作区路径 / 应用内资源 = plugin:// scheme / 网页 = 原 URL）
 *   - spinner 只在激活视图未就绪时出现在此（TabsBar 内不出 spinner）
 *   - 动作渲染进胶囊右端的地址工具条（可多个按钮）：
 *     插件 manifest `titlebarActions` 声明（按 actions.ts 语义目录渲染）
 *     + 网页类内建动作（后退 / 前进 / 可交互元素）+ 通用重新加载
 *
 * 数据源是主进程视图投影（`shell.views`），所以切换 tab、导航、重载都会同步反映到地址栏。
 */
import {
  ArrowLeft,
  ArrowRight,
  LoaderCircle,
  RefreshCw,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { typeIcon } from '../resource/typeIcon.ts';
import { useViewCommands } from '../../domains/views.ts';
import type { ViewEntry } from '../../../../../shared/types.ts';
import {
  localDocumentRef,
  settingsTitle,
} from '../../../../../shared/pages.ts';
import { displayPath } from '../../../../shared/api/pathDisplay.ts';
import { useResource } from '../../../../shared/api/bridge.ts';
import { FALLBACK_ACTION, TITLEBAR_ACTIONS } from './actions.ts';
import { rendererIcon } from './icons.ts';

/** 动作描述符：按类型注册（渲染图标 + 行为）。 */
interface ToolbarAction {
  id: string;
  title: string;
  icon: LucideIcon;
  run: () => void;
  /** 激活态（动作有开关语义时，高亮当前开态）。 */
  active?: boolean;
  /** 禁用态（如无脏改动的保存）。 */
  disabled?: boolean;
}

export function ResourceToolbar({
  active,
  compact = false,
}: {
  active: ViewEntry | null;
  compact?: boolean;
}) {
  const runViewCommand = useViewCommands();
  const settingsPages = useResource<{ id: string; label: string }[]>(
    'settings',
    'pages',
    [],
  );
  settingsPagesCache = settingsPages;
  if (!active) return null;

  const loading =
    active.state !== 'ready' && active.state !== 'contentDelivered';
  const url = displayAddress(active);
  const actions: ToolbarAction[] = [];

  // 插件声明的声明式动作（manifest titlebarActions → 语义目录渲染）
  const states = active.actionStates ?? {};
  for (const actionId of active.titlebarActions ?? []) {
    const spec = TITLEBAR_ACTIONS[actionId] ?? FALLBACK_ACTION;
    const state = states[actionId];
    actions.push({
      id: actionId,
      title: spec.title(state, active),
      icon: spec.icon(state),
      active: spec.active?.(state) ?? false,
      disabled: spec.disabled?.(state, active) ?? false,
      run: () =>
        runViewCommand('views.action', { id: active.id, action: actionId }),
    });
  }

  // 插件注册的地址栏动作（URA view action）
  for (const action of active.actions ?? []) {
    actions.push({
      id: action.id,
      title: action.label,
      icon: rendererIcon(action.icon) ?? Zap,
      active: action.active,
      run: () =>
        runViewCommand('views.runAction', {
          id: active.id,
          action: action.id,
        }),
    });
  }

  // 网页：后退 / 前进（浏览器导航语义）
  if (active.type === 'browser') {
    actions.push({
      id: 'go-back',
      title: '后退',
      icon: ArrowLeft,
      run: () => runViewCommand('views.goBack', { id: active.id }),
    });
    actions.push({
      id: 'go-forward',
      title: '前进',
      icon: ArrowRight,
      run: () => runViewCommand('views.goForward', { id: active.id }),
    });
  }

  actions.push({
    id: 'reload',
    title: '重新加载',
    icon: RefreshCw,
    run: () => runViewCommand('views.reload', { id: active.id }),
  });

  const KindIcon = rendererIcon(active.renderer?.icon) ?? typeIcon(active.type);

  return (
    <div
      data-testid={compact ? 'resource-tab-actions' : 'resource-url-bar'}
      className={
        compact
          ? 'flex h-full max-w-1/2 shrink-0 items-center gap-1 overflow-x-auto border-l border-zinc-200 px-1 dark:border-zinc-800'
          : 'no-drag flex h-8 w-full max-w-[680px] items-center gap-1.5 rounded-full border border-zinc-300/80 bg-white pr-1.5 pl-3 shadow-sm shadow-black/[0.04] dark:border-zinc-700/60 dark:bg-[#202124] dark:shadow-none'
      }
      title={compact ? undefined : url}
    >
      {!compact && (
        <>
          {active.renderer?.iconUrl ? (
            <img
              src={active.renderer.iconUrl}
              alt=""
              className="w-3.5 h-3.5 shrink-0 rounded-sm object-contain"
              onError={(event) => {
                event.currentTarget.style.display = 'none';
              }}
            />
          ) : (
            <KindIcon className="w-3.5 h-3.5 shrink-0 text-zinc-400 dark:text-zinc-500" />
          )}
          <span
            className="flex-1 min-w-0 text-[12px] font-mono text-zinc-700 dark:text-zinc-300 truncate select-text"
            title={url}
          >
            {url}
          </span>
        </>
      )}
      {loading && (
        <span title="加载中…">
          <LoaderCircle className="w-3.5 h-3.5 animate-spin text-[#4F6BED] shrink-0" />
        </span>
      )}
      {actions.map((action) => (
        <button
          key={action.id}
          onClick={() => action.run()}
          disabled={action.disabled}
          className={`h-6 w-6 shrink-0 rounded-full flex items-center justify-center transition-colors disabled:opacity-35 disabled:cursor-default ${
            action.active
              ? 'text-[#4F6BED] dark:text-[#6c86f0]'
              : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-[#2f3233] hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
          title={action.title}
          data-testid={`url-action-${action.id}`}
        >
          <action.icon className="w-3.5 h-3.5" />
        </button>
      ))}
    </div>
  );
}

export function documentPath(view: ViewEntry): string | undefined {
  const ref = localDocumentRef(view.url);
  return ref ? displayPath(ref) : undefined;
}

/** 地址栏只展示逻辑地址或相对工作区路径，不暴露本机绝对路径。 */
function displayAddress(view: ViewEntry): string {
  const raw = view.url ?? '';
  const parsed = parseUrl(raw);
  if (parsed?.protocol === 'work:' && parsed.hostname === 'studio') {
    const [page = '', card = ''] = parsed.pathname.split('/').filter(Boolean);
    if (page === 'settings') {
      const label = settingsLabel(card || cardOf(view.tabKey));
      return label ? settingsTitle(label) : view.title || settingsTitle();
    }
    return view.title || SYSTEM_FALLBACK[page] || raw;
  }
  if (parsed?.protocol === 'plugin:') {
    const id = parsed.hostname;
    const kind = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    const label = view.renderer?.label || id;
    if (kind === 'settings') return view.title || `${label} · 设置`;
    const ref = parsed.searchParams.get('ref');
    return ref ? displayPath(ref) : view.title || label;
  }
  if (/^https?:/i.test(raw)) return raw;
  const candidate = view.title?.startsWith('file://') ? view.title : raw;
  return displayPath(candidate);
}

/** 系统页没有标题时的兜底名（标题由视图宿主提供，通常是权威来源）。 */
const SYSTEM_FALLBACK: Record<string, string> = {
  shell: '工作台',
  capture: '捕获层',
};

/** 设置卡片名（`settings/pages` 投影；未命中返回空串）。 */
let settingsPagesCache: { id: string; label: string }[] = [];
function settingsLabel(id: string): string {
  return settingsPagesCache.find((page) => page.id === id)?.label ?? '';
}

function cardOf(tabKey: string): string {
  const prefix = '/settings/page/';
  return tabKey.startsWith(prefix) ? tabKey.slice(prefix.length) : '';
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
