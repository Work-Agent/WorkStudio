/** 欢迎页：没有其他标签时作为工作区入口保留。 */
import { createRoot } from 'react-dom/client';
import { Cpu, FolderOpen, KeyRound, Settings } from 'lucide-react';
import { PRODUCT_NAME } from '../../../shared/product.ts';
import { command } from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import {
  runSimbalinkAction,
  useSimbalinkAccount,
} from '../../shared/domains/simbalink.ts';
import { ToastHost } from '../../shared/domains/toast-host.tsx';
import {
  useWindowWorkspaceId,
  useWorkspaces,
} from '../../shared/domains/workspaces.ts';
import '../../shared/styles/index.css';

const logoUrl = new URL('../../../../build/icon.svg', import.meta.url).href;

/** 入口按钮失败要说出来：静默失败等于按钮坏了。 */
function run(task: () => Promise<unknown>): void {
  void task().catch((error: unknown) =>
    notifyError(
      error instanceof Error ? error.message : String(error),
      'welcome',
    ),
  );
}

function Welcome() {
  const { list, current: registryCurrent, open } = useWorkspaces();
  const { account, ready } = useSimbalinkAccount();
  const authorizing = account?.connectionState === 'authorizing';
  const expired = account?.connectionState === 'expired';
  // 本窗口名下的工作区：最近激活的那个可能属于另一个窗口。
  const windowWorkspaceId = useWindowWorkspaceId();
  const current =
    list.find((workspace) => workspace.id === windowWorkspaceId) ??
    registryCurrent;
  const pickWorkspace = async (): Promise<void> => {
    const path = await command<string | null>(
      'shell',
      'native',
      'pickDirectory',
      {},
    );
    if (path) await open(path);
  };
  return (
    <div
      data-testid="welcome-page"
      className="h-screen overflow-y-auto bg-zinc-100 text-zinc-900 dark:bg-[#1a1c1d] dark:text-zinc-100"
    >
      <div className="mx-auto flex min-h-full max-w-[920px] flex-col justify-center px-8 py-12">
        <div className="mb-8 flex items-center gap-3">
          <img
            src={logoUrl}
            alt=""
            width={40}
            height={40}
            className="size-10 shrink-0 rounded-xl bg-white ring-1 ring-black/10"
          />
          <div>
            <h1 className="text-[20px] font-semibold">{PRODUCT_NAME}</h1>
            <p className="text-[12px] text-zinc-500 dark:text-zinc-400">
              {current?.name ?? '选择一个工作区开始'}
            </p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            data-testid="welcome-open-workspace"
            onClick={() => run(pickWorkspace)}
            className="rounded-xl border border-zinc-200 bg-white p-4 text-left transition-colors hover:border-[#4F6BED]/60 dark:border-[#2c3039] dark:bg-[#141618]"
          >
            <FolderOpen className="mb-3 h-5 w-5 text-[#4F6BED]" />
            <div className="text-[13px] font-medium">打开工作区…</div>
            <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
              选择本地目录作为当前工作区
            </div>
          </button>
          {ready && (!account?.configured || expired || authorizing) && (
            <button
              type="button"
              data-testid="welcome-login-simbalink"
              onClick={() => void runSimbalinkAction('openLogin')}
              className="rounded-xl border border-zinc-200 bg-white p-4 text-left transition-colors hover:border-[#4F6BED]/60 dark:border-[#2c3039] dark:bg-[#141618]"
            >
              <KeyRound className="mb-3 h-5 w-5 text-[#4F6BED]" />
              <div className="text-[13px] font-medium">
                {authorizing
                  ? '返回扫码登录'
                  : expired
                    ? '重新登录 Simbalink'
                    : '登录 Simbalink'}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                使用钉钉扫码连接公司模型
              </div>
            </button>
          )}
          <button
            type="button"
            data-testid="welcome-open-models"
            onClick={() =>
              run(() =>
                command('settings', 'pages', 'open', { pageId: 'models' }),
              )
            }
            className="rounded-xl border border-zinc-200 bg-white p-4 text-left transition-colors hover:border-[#4F6BED]/60 dark:border-[#2c3039] dark:bg-[#141618]"
          >
            <Cpu className="mb-3 h-5 w-5 text-zinc-500" aria-hidden />
            <div className="text-[13px] font-medium">自定义模型配置</div>
            <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
              添加自定义模型或配置 API Key
            </div>
          </button>
          <button
            type="button"
            data-testid="welcome-open-settings"
            onClick={() =>
              run(() =>
                command('settings', 'pages', 'open', {
                  pageId: 'appearance',
                }),
              )
            }
            className="rounded-xl border border-zinc-200 bg-white p-4 text-left transition-colors hover:border-[#4F6BED]/60 dark:border-[#2c3039] dark:bg-[#141618]"
          >
            <Settings className="mb-3 h-5 w-5 text-zinc-500" />
            <div className="text-[13px] font-medium">打开设置</div>
            <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
              外观、模型、插件与工作区
            </div>
          </button>
        </div>

        {list.length > 0 && (
          <div className="mt-8">
            <h2 className="mb-2 text-[12px] font-semibold text-zinc-600 dark:text-zinc-300">
              最近工作区
            </h2>
            <div className="space-y-1">
              {list.slice(0, 8).map((workspace) => (
                <button
                  key={workspace.id}
                  type="button"
                  onClick={() => void open(workspace.path)}
                  className="flex w-full items-center gap-3 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-left hover:border-[#4F6BED]/60 dark:border-[#2c3039] dark:bg-[#141618]"
                >
                  <FolderOpen className="h-4 w-4 shrink-0 text-zinc-400" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] font-medium">
                      {workspace.name}
                    </span>
                    <span className="block truncate font-mono text-[10px] text-zinc-400">
                      {workspace.path}
                    </span>
                  </span>
                  {workspace.id === current?.id && (
                    <span className="text-[10px] text-[#4F6BED]">当前</span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <>
    <Welcome />
    <ToastHost />
  </>,
);
