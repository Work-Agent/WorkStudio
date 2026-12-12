import { useEffect, useRef, useState } from 'react';
import {
  CircleUserRound,
  Download,
  LayoutGrid,
  Moon,
  Sun,
  LoaderCircle,
  LogIn,
  Package,
  RotateCw,
  Settings,
} from 'lucide-react';
import { command, useResource } from '../../../../shared/api/bridge.ts';
import {
  notifyError,
  useNotificationsStore,
} from '../../../../shared/domains/notices.ts';
import { useSimbalinkAccount } from '../../../../shared/domains/simbalink.ts';
import { isPluginManagementPage } from '../../../../../shared/pages.ts';
import { PRODUCT_NAME } from '../../../../../shared/product.ts';
import type { ViewEntry } from '../../../../../shared/types.ts';
import { useViewCommands, useViews } from '../../domains/views.ts';

const buttonClass =
  'flex min-h-12 w-full flex-col items-center justify-center gap-0.5 rounded-md px-0.5 py-1 text-[11px] leading-4 text-zinc-600 hover:bg-zinc-200 dark:text-zinc-300 dark:hover:bg-zinc-800 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#4F6BED] disabled:opacity-50';
const navigationButtonClass = `${buttonClass} aria-[current=page]:bg-[#4F6BED]/12 aria-[current=page]:text-[#3652ca] dark:aria-[current=page]:text-[#a9b7ff]`;

function isWorkbenchView(view: ViewEntry): boolean {
  return (
    !view.url.startsWith('work://studio/settings') &&
    !isPluginManagementPage(view.url) &&
    !view.id.startsWith('authorization-')
  );
}

type AppUpdate = {
  phase: string;
  latest: string | null;
  received: number;
  total: number;
  silent: boolean;
  message: string | null;
};

export function GlobalNav() {
  const { account, ready } = useSimbalinkAccount();
  const appearance = useResource<{ theme: 'light' | 'dark' } | null>(
    'shell',
    'appearance',
    null,
  );
  const dark = appearance?.theme === 'dark';
  const [updating, setUpdating] = useState(false);
  const update = useResource<AppUpdate | null>('settings', 'updates', null);
  const updatePending =
    update?.phase === 'available' ||
    update?.phase === 'downloading' ||
    update?.phase === 'ready' ||
    update?.phase === 'installing';
  const downloading = update?.phase === 'downloading';
  const installing = update?.phase === 'installing';
  const updateBusy = updating || downloading || installing;
  const downloadProgress =
    downloading && update.total > 0
      ? `${Math.min(100, Math.floor((update.received / update.total) * 100))}%`
      : '';
  const updateLabel = installing
    ? '安装中'
    : downloading
      ? downloadProgress || '下载中'
      : updating
        ? '检查中'
        : update?.phase === 'ready'
          ? '安装'
          : update?.phase === 'available'
            ? '立即更新'
            : '更新';
  const updateTitle = updatePending
    ? `${update?.latest ? `v${update.latest} ` : ''}${installing ? '正在重启安装' : update?.phase === 'ready' ? update.message || (update.silent ? '重启并安装' : '打开安装包') : downloading ? `正在下载更新 ${downloadProgress}`.trim() : '有新版本'}`
    : update?.phase === 'current'
      ? '当前已是最新版本'
      : `检查并安装 ${PRODUCT_NAME} 更新`;
  const signedIn =
    account?.configured === true &&
    account.connectionState !== 'expired' &&
    account.connectionState !== 'authorizing';
  const accountLabel = signedIn ? '账号' : '登录';
  const views = useViews();
  const runViewCommand = useViewCommands();
  const active = views.find((view) => view.active);
  const workbenchActive = !active || isWorkbenchView(active);
  const pluginsActive = active ? isPluginManagementPage(active.url) : false;
  const pluginUpdates = useResource('plugin', 'updateCount', 0);
  const pluginsLabel =
    pluginUpdates > 0 ? `插件，${pluginUpdates} 个可更新` : '插件';
  const accountActive =
    active?.url === 'work://studio/settings/account' ||
    (account?.connectionState === 'authorizing' &&
      active?.id.startsWith('authorization-'));
  const lastWorkbenchView = useRef<string | null>(null);

  useEffect(() => {
    if (active && workbenchActive) lastWorkbenchView.current = active.id;
  }, [active?.id, workbenchActive]);

  const openPage = (pageId?: string): void => {
    void command('settings', 'pages', 'open', pageId ? { pageId } : {}).catch(
      (error: unknown) =>
        notifyError(
          error instanceof Error ? error.message : String(error),
          'settings',
        ),
    );
  };

  const updateApp = async (): Promise<void> => {
    setUpdating(true);
    try {
      const result = await command<AppUpdate>('settings', 'updates', 'update');
      if (result.phase === 'ready' && result.message) {
        useNotificationsStore.getState().push({
          id: crypto.randomUUID(),
          message: result.message,
          level: 'info',
          source: 'updates',
        });
      }
    } catch (error) {
      notifyError(
        error instanceof Error ? error.message : String(error),
        'updates',
      );
    } finally {
      setUpdating(false);
    }
  };

  const openWorkbench = (): void => {
    if (active && workbenchActive) return;
    const workbenchViews = views.filter(isWorkbenchView);
    const target =
      workbenchViews.find((view) => view.id === lastWorkbenchView.current) ??
      workbenchViews[0];
    if (target) runViewCommand('views.activate', { id: target.id });
    else openPage('welcome');
  };

  return (
    <nav
      aria-label="全局导航"
      data-testid="global-nav"
      className="shell-global-nav flex flex-col gap-2 border-r border-zinc-200 bg-[#f1f3f8] px-1.5 py-3 dark:border-zinc-800 dark:bg-[#202124]"
    >
      <button
        type="button"
        data-testid="global-workbench"
        className={navigationButtonClass}
        aria-current={workbenchActive ? 'page' : undefined}
        onClick={openWorkbench}
      >
        <LayoutGrid className="size-[18px]" aria-hidden />
        工作台
      </button>
      <button
        type="button"
        data-testid="global-plugins"
        aria-label={pluginsLabel}
        title={pluginsLabel}
        className={navigationButtonClass}
        aria-current={pluginsActive ? 'page' : undefined}
        onClick={() => openPage('plugins')}
      >
        <span className="relative" aria-hidden>
          <Package className="size-[18px]" />
          {pluginUpdates > 0 && (
            <span
              data-testid="plugin-update-count"
              className="absolute -top-1.5 left-3 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[#3652ca] px-0.5 text-[10px] font-semibold leading-none text-white tabular-nums dark:bg-[#a9b7ff] dark:text-zinc-950"
            >
              {pluginUpdates > 99 ? '99+' : pluginUpdates}
            </span>
          )}
        </span>
        插件
      </button>
      <div className="mt-auto flex flex-col gap-1 border-t border-zinc-200 pt-1.5 dark:border-zinc-800">
        <button
          type="button"
          data-testid="global-updates"
          data-update-pending={updatePending}
          aria-label={updateTitle}
          aria-busy={updateBusy}
          title={updateTitle}
          disabled={updateBusy || update?.phase === 'checking'}
          className={`${buttonClass} aria-busy:disabled:opacity-100 data-[update-pending=true]:bg-[#4F6BED]/12 data-[update-pending=true]:font-semibold data-[update-pending=true]:text-[#3652ca] dark:data-[update-pending=true]:text-[#a9b7ff]`}
          onClick={() => void updateApp()}
        >
          <span className="relative" aria-hidden>
            {installing ? (
              <RotateCw className="size-4 motion-safe:animate-spin" />
            ) : updating || downloading ? (
              <LoaderCircle className="size-4 motion-safe:animate-spin" />
            ) : (
              <Download className="size-[18px]" />
            )}
            {updatePending && !updateBusy && (
              <span className="absolute -top-0.5 -right-1.5 size-2 rounded-full bg-[#4F6BED] dark:bg-[#a9b7ff]" />
            )}
          </span>
          <span aria-live="polite" className="whitespace-nowrap">
            {updateLabel}
          </span>
        </button>
        <button
          type="button"
          data-testid="global-theme"
          className={buttonClass}
          title={dark ? '切换到浅色' : '切换到深色'}
          disabled={!appearance}
          onClick={() =>
            void command('shell', 'appearance', 'set', {
              source: dark ? 'light' : 'dark',
            }).catch((error: Error) => notifyError(error.message, 'settings'))
          }
        >
          {dark ? (
            <Sun className="size-[18px]" aria-hidden />
          ) : (
            <Moon className="size-[18px]" aria-hidden />
          )}
          外观
        </button>
        <button
          type="button"
          data-testid="global-settings"
          className={navigationButtonClass}
          aria-current={
            !workbenchActive &&
            !accountActive &&
            !pluginsActive &&
            active?.url.startsWith('work://studio/settings')
              ? 'page'
              : undefined
          }
          onClick={() => openPage()}
        >
          <Settings className="size-[18px]" aria-hidden />
          设置
        </button>
        <button
          type="button"
          data-testid="global-account"
          data-signed-in={signedIn}
          className={`${navigationButtonClass} data-[signed-in=false]:text-[#3652ca] dark:data-[signed-in=false]:text-[#a9b7ff]`}
          aria-current={accountActive ? 'page' : undefined}
          disabled={!ready}
          title={
            signedIn
              ? account.accountDisplayName ||
                account.authLabel ||
                'Simbalink 账号'
              : '登录 Simbalink'
          }
          onClick={() => openPage('account')}
        >
          {signedIn ? (
            account.accountDisplayName ? (
              <span
                aria-hidden
                className="grid size-7 place-items-center rounded-full bg-[#dce5ff] font-semibold text-[#354fc5] text-[13px]"
              >
                {Array.from(account.accountDisplayName)[0]}
              </span>
            ) : (
              <CircleUserRound className="size-[18px]" aria-hidden />
            )
          ) : (
            <LogIn className="size-[18px]" aria-hidden />
          )}
          {accountLabel}
        </button>
      </div>
    </nav>
  );
}
