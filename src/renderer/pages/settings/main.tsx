/**
 * 单页设置：所有设置项合并成可收起的 card；默认全部收起。
 * 卡片内容直接是 React + next domain，不再内嵌页面。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { command } from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import { ToastHost } from '../../shared/domains/toast-host.tsx';
import {
  runSimbalinkAction,
  SIMBALINK_PROVIDER,
  useSimbalinkAccount,
} from '../../shared/domains/simbalink.ts';
import { createRoot } from 'react-dom/client';
import {
  BookOpen,
  ChevronRight,
  CircleUserRound,
  Cpu,
  Download,
  FolderOpen,
  Globe,
  HardDrive,
  MessagesSquare,
  Package,
  Palette,
  Puzzle,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';
import type { DomainUpdate } from '@work-studio/sdk';
import { settingsTitle } from '../../../shared/pages.ts';
import { ZOOM_STEPS } from '../../../shared/appearance.ts';
import { PRODUCT_NAME } from '../../../shared/product.ts';
import type { ProviderInfoView } from '../../../shared/types.ts';
import { PluginRegistryView } from './PluginRegistryView.tsx';
import { startRendererProfile } from '../../shared/diagnostics/profile.ts';
import '../../shared/styles/index.css';

interface SettingsPage {
  id: string;
  label: string;
  desc: string;
  icon: string;
  internal?: boolean;
  keywords?: string;
}

interface WorkspaceMeta {
  id: string;
  path: string;
  name: string;
  exists: boolean;
}

interface AppearanceSnapshot {
  theme: 'light' | 'dark' | 'system';
  zoom: number;
  effectiveTheme: 'light' | 'dark';
}

interface SkillView {
  name: string;
  description: string;
  pluginName: string;
  pluginId?: string;
  scope: string;
  enabled?: boolean;
}

interface ModelConfig {
  id: string;
  name?: string;
  origin?: 'provider' | 'custom';
  reasoning?: boolean;
  input?: Array<'text' | 'image'>;
  contextWindow?: number;
  maxTokens?: number;
}

interface SessionItem {
  path: string;
  /** JSONL 头部的会话 id（Trace 窗口按它定位会话）。 */
  id?: string;
  name: string;
  preview?: string;
  createdAt: number;
}

interface ModelView {
  provider: string;
  modelId: string;
  label: string;
  available?: boolean;
}

type ProviderView = ProviderInfoView;

interface ModelsView {
  providers: ProviderView[];
  catalog: ModelView[];
  config?: {
    providers: Record<
      string,
      { baseUrl?: string; name?: string; models?: ModelConfig[] }
    >;
  };
}

interface AgentSnapshot {
  sessionFile: string | null;
  provider?: string;
  modelId?: string;
  modelName?: string;
  isStreaming?: boolean;
}

interface ResourcePage {
  id: string;
  ref: string;
  surface: string;
}

interface ResourceState {
  workspaceId: string | null;
  ready: boolean;
  pages: ResourcePage[];
}

interface ResourceInfo {
  transports?: unknown[];
  codecs?: unknown[];
  presenters?: unknown[];
  diagnostics?: unknown[];
}

type UpdateSource = 'github' | 'cos';

type UpdateMode = 'auto' | 'manual';

type ProxySetting =
  | { type: 'direct' }
  | { type: 'system' }
  | { type: 'manual'; url: string };

/** 网络素材检索：与主进程 WebSearchPreferences 对齐（渲染层不 import 主进程）。 */
interface WebSearchView {
  imageUrl: string;
  pageUrl: string;
  maxCandidates: number;
  thumbWidth: number;
  minWidth: number;
  sessionBudget: number;
  allowedDomains: string[];
}

const DEFAULT_WEB_SEARCH: WebSearchView = {
  imageUrl: 'https://image.baidu.com/search/index?tn=baiduimage&word={q}',
  pageUrl: 'https://www.baidu.com/s?wd={q}',
  maxCandidates: 8,
  thumbWidth: 320,
  minWidth: 600,
  sessionBudget: 40,
  allowedDomains: [],
};

interface PreferencesView {
  theme: 'light' | 'dark';
  proxy: ProxySetting;
  updateSource: UpdateSource;
  updateMode: UpdateMode;
  webSearch?: WebSearchView;
  /** 会话展示思考过程与工具调用；默认关闭。 */
  showActivity?: boolean;
  /** 网页写入类操作前是否弹出确认卡；默认开启，关闭即全部允许。 */
  webActionConfirm?: boolean;
  /** 任务完成 / 失败时是否提醒，以及提醒方式（默认全部开启）。 */
  taskNotifyDone?: boolean;
  taskNotifyFailed?: boolean;
  taskNotifySound?: boolean;
  taskNotifySystem?: boolean;
}

interface UpdateView {
  phase: string;
  silent: boolean;
  current: string;
  latest: string | null;
  received: number;
  total: number;
  file: string | null;
  message: string | null;
}

const ICONS: Record<string, LucideIcon> = {
  palette: Palette,
  sliders: SlidersHorizontal,
  globe: Globe,
  package: Package,
  download: Download,
  'hard-drive': HardDrive,
  cpu: Cpu,
  puzzle: Puzzle,
  book: BookOpen,
  messages: MessagesSquare,
  folder: FolderOpen,
  'folder-tree': FolderOpen,
  'shield-check': ShieldCheck,
  account: CircleUserRound,
};

function useResource<T>(domain: string, resource: string, initial: T): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => {
    const bridge = window.workStudio;
    if (!bridge) return;
    const apply = (current: T, data: unknown): T => {
      if (data === undefined) return current;
      if (data === null) return (initial === null ? null : current) as T;
      if (Array.isArray(data)) return data as T;
      if (
        typeof data === 'object' &&
        typeof current === 'object' &&
        current !== null
      ) {
        return { ...current, ...(data as Record<string, unknown>) } as T;
      }
      return data as T;
    };
    const off = bridge.onUpdate((update: DomainUpdate) => {
      if (update.domain !== domain || update.resource !== resource) return;
      if (update.type === 'snapshot') {
        setValue((current) => apply(current, update.data));
      } else if (update.type === 'patch') {
        setValue((current) => apply(current, update.data));
      }
    });
    void bridge
      .subscribe(domain, resource)
      .then((data) => setValue((current) => apply(current, data)));
    return () => {
      off();
      bridge.unsubscribe(domain, resource);
    };
  }, [domain, resource]);
  return value;
}

async function run<T>(
  domain: string,
  resource: string,
  action: string,
  input?: unknown,
): Promise<T> {
  const result = await window.workStudio.command<T>(
    domain,
    resource,
    action,
    input,
  );
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

function Row({
  label,
  value,
  monospace,
}: {
  label: string;
  value: string;
  monospace?: boolean;
}) {
  return (
    <div className="flex gap-3 px-1 py-1.5 text-[12px]">
      <span className="w-28 shrink-0 text-zinc-500 dark:text-zinc-400">
        {label}
      </span>
      <span
        className={`min-w-0 flex-1 break-all text-zinc-700 dark:text-zinc-200 ${
          monospace ? 'font-mono' : ''
        }`}
      >
        {value || '—'}
      </span>
    </div>
  );
}

function Panel({ children }: { children: ReactNode }) {
  return <div className="space-y-3 p-4">{children}</div>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-zinc-200 p-3 dark:border-[#2c3039]">
      <h3 className="mb-2 text-[12px] font-semibold text-zinc-800 dark:text-zinc-100">
        {title}
      </h3>
      {children}
    </div>
  );
}

function Button({
  children,
  onClick,
  active,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`rounded-md border px-2.5 py-1 text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        active
          ? 'border-[#4F6BED] bg-[#4F6BED]/10 text-[#4F6BED] dark:text-[#8ea3f5]'
          : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-[#303436] dark:text-zinc-300 dark:hover:bg-[#23272a]'
      }`}
    >
      {children}
    </button>
  );
}

/** 行内重命名输入：Enter 确认 / Esc 取消。Electron 不支持 window.prompt，重命名一律走这里。 */
function RenameInput({
  initial,
  onConfirm,
  onCancel,
}: {
  initial: string;
  onConfirm: (name: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const submit = (): void => {
    const name = value.trim();
    if (!name || name === initial) {
      onCancel();
      return;
    }
    onConfirm(name);
  };
  return (
    <div className="flex items-center gap-2">
      <input
        autoFocus
        className="w-56 rounded-md border border-[#4F6BED] bg-transparent px-2 py-1 text-[12px] outline-none"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onFocus={(event) => event.target.select()}
        onKeyDown={(event) => {
          if (event.key === 'Enter') submit();
          if (event.key === 'Escape') onCancel();
        }}
      />
      <Button onClick={submit}>确定</Button>
      <Button onClick={onCancel}>取消</Button>
    </div>
  );
}

function AppearanceCard() {
  const state = useResource<{
    theme: 'light' | 'dark';
    source: 'light' | 'dark' | 'system';
    zoom: number;
  }>('shell', 'appearance', {
    theme: 'light',
    source: 'system',
    zoom: 1,
  });
  const appearance: AppearanceSnapshot = {
    theme: state.source,
    zoom: Math.round(state.zoom * 100),
    effectiveTheme: state.theme,
  };
  const update = (patch: { source?: string; zoom?: number }): void => {
    void run('shell', 'appearance', 'set', patch);
  };
  const themes = [
    { id: 'light', label: '浅色' },
    { id: 'dark', label: '深色' },
    { id: 'system', label: '跟随系统' },
  ] as const;
  const zoomOptions = useMemo(() => {
    const list = new Set<number>(ZOOM_STEPS);
    list.add(appearance.zoom);
    return [...list].sort((left, right) => left - right);
  }, [appearance.zoom]);
  return (
    <Panel>
      <Section title="主题">
        <div className="flex gap-2">
          {themes.map((item) => (
            <Button
              key={item.id}
              active={appearance.theme === item.id}
              onClick={() => update({ source: item.id })}
            >
              {item.label}
            </Button>
          ))}
        </div>
        <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
          当前有效主题：{appearance.effectiveTheme === 'dark' ? '深色' : '浅色'}
        </p>
      </Section>
      <Section title="界面缩放">
        <div className="flex items-center gap-3">
          <select
            value={appearance.zoom}
            onChange={(event) =>
              update({ zoom: Number(event.target.value) / 100 })
            }
            className="rounded border border-zinc-200 bg-white px-2 py-1 text-[12px] dark:border-[#303436] dark:bg-[#1c1e1f]"
          >
            {zoomOptions.map((zoom) => (
              <option key={zoom} value={zoom}>
                {zoom}%
              </option>
            ))}
          </select>
          <Button onClick={() => update({ zoom: 1 })}>恢复 100%</Button>
          <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
            对文档 / 网页等内容视图生效，壳层保持原尺寸；Ctrl+滚轮可缩放，Ctrl+0
            恢复
          </span>
        </div>
      </Section>
    </Panel>
  );
}

function EnterpriseReports() {
  const report = useResource('agent', 'reports', {
    available: false,
    status: '',
  });
  const [busy, setBusy] = useState(false);
  const diagnose = async () => {
    if (
      !window.confirm(
        '立即同步累计数据、插件版本与已脱敏的诊断记录，并标记本次主动报告？',
      )
    )
      return;
    setBusy(true);
    try {
      await command('agent', 'reports', 'diagnose');
    } catch (error) {
      notifyError(
        error instanceof Error ? error.message : '操作失败',
        'account',
      );
    } finally {
      setBusy(false);
    }
  };
  if (!report.available) return null;
  return (
    <Section title="企业使用统计与诊断">
      <Row label="同步状态" value={report.status} />
      <div className="mt-2">
        <Button disabled={busy} onClick={() => void diagnose()}>
          提交诊断报告
        </Button>
      </div>
    </Section>
  );
}
function AccountCard() {
  const { account, ready } = useSimbalinkAccount();
  const authorizing = account?.connectionState === 'authorizing';
  const expired = account?.connectionState === 'expired';
  const configured = account?.configured === true;
  const signedIn = configured && !expired && !authorizing;
  const [busy, setBusy] = useState(false);
  const status = !ready
    ? '正在读取'
    : authorizing
      ? '等待扫码登录'
      : expired
        ? '登录已失效'
        : signedIn
          ? '已登录'
          : '未登录';
  const logout = (): void => {
    setBusy(true);
    void run('agent', `provider/${SIMBALINK_PROVIDER}`, 'logout', {})
      .catch((error: unknown) =>
        notifyError(
          error instanceof Error ? error.message : String(error),
          'account',
        ),
      )
      .finally(() => setBusy(false));
  };

  return (
    <Panel>
      <div data-testid="settings-account" data-signed-in={signedIn}>
        <Section title="Simbalink">
          <Row label="登录状态" value={status} />
          {signedIn && (
            <Row
              label="账号"
              value={
                account?.accountDisplayName ||
                account?.authLabel ||
                account?.name ||
                'Simbalink'
              }
            />
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {!signedIn && (
              <Button
                disabled={!ready || busy}
                onClick={() => void runSimbalinkAction('openLogin')}
              >
                {authorizing
                  ? '继续登录'
                  : expired
                    ? '重新登录'
                    : '登录 Simbalink'}
              </Button>
            )}
            {configured && !authorizing && (
              <Button disabled={busy} onClick={logout}>
                退出登录
              </Button>
            )}
          </div>
        </Section>
        {signedIn && <EnterpriseReports />}
      </div>
    </Panel>
  );
}

function StorageCard() {
  const storage = useResource<{
    dataRoot: string;
    workspacesRoot: string;
    workspacePath: string;
    workspaceId: string;
    sessionsDir: string;
    versions?: {
      app: string;
      electron: string;
      chrome: string;
      node: string;
    };
  }>('settings', 'storage', {
    dataRoot: '',
    workspacesRoot: '',
    workspacePath: '',
    workspaceId: '',
    sessionsDir: '',
  });
  return (
    <Panel>
      <Section title="位置">
        <Row label="数据根" value={storage.dataRoot} monospace />
        <div className="flex justify-end gap-2 px-1 pb-2">
          <Button
            onClick={() =>
              void run('shell', 'native', 'openPath', {
                path: storage.dataRoot,
              })
            }
          >
            打开数据根
          </Button>
          <Button
            onClick={() =>
              void run('shell', 'native', 'openPath', {
                path: storage.sessionsDir,
              })
            }
          >
            打开会话目录
          </Button>
          <Button
            onClick={() => {
              void run<string | null>('settings', 'storage', 'changeDataRoot')
                .then((path) => {
                  if (path) window.alert('数据根已更新，重启应用后生效。');
                })
                .catch((error: unknown) =>
                  window.alert(
                    error instanceof Error ? error.message : String(error),
                  ),
                );
            }}
          >
            更改数据根…
          </Button>
          <Button
            onClick={() => {
              void run<string | null>('settings', 'storage', 'changeSessionDir')
                .then((path) => {
                  if (path) window.alert('会话目录已更新，新会话生效。');
                })
                .catch((error: unknown) =>
                  window.alert(
                    error instanceof Error ? error.message : String(error),
                  ),
                );
            }}
          >
            更改会话目录…
          </Button>
        </div>
        <Row label="工作区" value={storage.workspacePath} monospace />
        <div className="flex justify-end px-1 pb-2">
          <Button
            onClick={() =>
              void run('shell', 'native', 'openPath', {
                path: storage.workspacePath,
              })
            }
          >
            打开工作区
          </Button>
        </div>
        <Row label="工作区 ID" value={storage.workspaceId} monospace />
        <Row label="会话目录" value={storage.sessionsDir} monospace />
      </Section>
      <Section title="版本">
        <Row label={PRODUCT_NAME} value={storage.versions?.app ?? ''} />
        <Row label="Electron" value={storage.versions?.electron ?? ''} />
        <Row label="Chromium" value={storage.versions?.chrome ?? ''} />
        <Row label="Node" value={storage.versions?.node ?? ''} />
      </Section>
    </Panel>
  );
}

function WorkspacesCard() {
  const registry = useResource<{
    current?: WorkspaceMeta | null;
    workspaces?: WorkspaceMeta[];
  }>('workspace', 'registry', {});
  const list = registry.workspaces ?? [];
  const current =
    list.find((ws) => ws.id === window.workStudio?.workspaceId) ??
    registry.current ??
    null;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const openDirectory = async (): Promise<void> => {
    const path = await run<string | null>(
      'shell',
      'native',
      'pickDirectory',
      {},
    );
    if (path) await run('workspace', 'registry', 'open', { path });
  };
  return (
    <Panel>
      <div className="flex items-center justify-between">
        <p className="text-[12px] text-zinc-500 dark:text-zinc-400">
          在当前窗口切换工作区。
        </p>
        <Button onClick={() => void openDirectory()}>打开目录…</Button>
      </div>
      <div className="space-y-1">
        {list.map((workspace) => (
          <div
            key={workspace.id}
            className="flex items-center gap-3 rounded-lg border border-zinc-200 px-3 py-2 dark:border-[#2c3039]"
          >
            <div className="min-w-0 flex-1">
              {renamingId === workspace.id ? (
                <RenameInput
                  initial={workspace.name}
                  onConfirm={(name) => {
                    void run('workspace', 'registry', 'rename', {
                      id: workspace.id,
                      name,
                    });
                    setRenamingId(null);
                  }}
                  onCancel={() => setRenamingId(null)}
                />
              ) : (
                <div className="flex items-center gap-2 text-[12px] font-medium">
                  {workspace.name}
                  {workspace.id === current?.id && (
                    <span className="rounded bg-[#4F6BED]/10 px-1.5 py-0.5 text-[10px] text-[#4F6BED]">
                      当前
                    </span>
                  )}
                </div>
              )}
              <div className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                {workspace.path}
              </div>
            </div>
            <Button
              disabled={workspace.id === current?.id}
              onClick={() =>
                void run('workspace', 'registry', 'open', {
                  path: workspace.path,
                })
              }
            >
              切换
            </Button>
            <Button
              onClick={() =>
                void run('shell', 'native', 'openPath', {
                  path: workspace.path,
                })
              }
            >
              打开目录
            </Button>
            <Button
              onClick={() =>
                setRenamingId(renamingId === workspace.id ? null : workspace.id)
              }
            >
              重命名
            </Button>
            <Button
              disabled={workspace.id === current?.id}
              onClick={() => {
                if (!window.confirm(`移除工作区「${workspace.name}」？`))
                  return;
                void run('workspace', 'registry', 'remove', {
                  id: workspace.id,
                });
              }}
            >
              移除
            </Button>
          </div>
        ))}
        {list.length === 0 && (
          <p className="text-[12px] text-zinc-500">暂无工作区</p>
        )}
      </div>
    </Panel>
  );
}

function sessionsResource(): string {
  const ws = window.workStudio?.workspaceId;
  return ws ? `${ws}/sessions` : 'sessions';
}

function SessionsCard() {
  const aggregate = useResource<{
    items?: SessionItem[];
    current?: AgentSnapshot | null;
  }>('agent', sessionsResource(), { items: [], current: null });
  const sessions = aggregate.items ?? [];
  const current = aggregate.current ?? null;
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  return (
    <Panel>
      <div className="flex justify-end gap-2">
        {current?.isStreaming && (
          <Button
            onClick={() => void run('agent', sessionsResource(), 'abort')}
          >
            停止当前任务
          </Button>
        )}
        <Button onClick={() => void run('agent', sessionsResource(), 'new')}>
          新建会话
        </Button>
      </div>
      <div className="space-y-1">
        {sessions.map((session) => (
          <div
            key={session.path}
            className="flex items-center gap-3 rounded-lg border border-zinc-200 px-3 py-2 dark:border-[#2c3039]"
          >
            <div className="min-w-0 flex-1">
              {renamingPath === session.path ? (
                <RenameInput
                  initial={session.name}
                  onConfirm={(name) => {
                    void run('agent', sessionsResource(), 'rename', {
                      name,
                      path: session.path,
                    });
                    setRenamingPath(null);
                  }}
                  onCancel={() => setRenamingPath(null)}
                />
              ) : (
                <div className="truncate text-[12px] font-medium">
                  {session.name}
                </div>
              )}
              <div className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                {session.preview ?? session.path}
              </div>
            </div>
            <Button
              disabled={current?.sessionFile === session.path}
              onClick={() =>
                void run('agent', sessionsResource(), 'open', {
                  id: session.path,
                })
              }
            >
              打开
            </Button>
            <Button
              onClick={() =>
                setRenamingPath(
                  renamingPath === session.path ? null : session.path,
                )
              }
            >
              重命名
            </Button>
            <Button
              onClick={() => {
                void run('shell', 'native', 'openTrace', {
                  sessionId: session.id ?? session.path,
                  title: session.name,
                }).catch((error: unknown) => {
                  window.alert(
                    error instanceof Error ? error.message : String(error),
                  );
                });
              }}
            >
              Trace
            </Button>
            <Button
              onClick={() => {
                void run<{ cancelled: boolean; path?: string }>(
                  'agent',
                  sessionsResource(),
                  'export',
                  { path: session.path },
                )
                  .then((result) => {
                    if (!result.cancelled && result.path) {
                      window.alert(`已导出到：\n${result.path}`);
                    }
                  })
                  .catch((error: unknown) => {
                    window.alert(
                      error instanceof Error ? error.message : String(error),
                    );
                  });
              }}
            >
              导出
            </Button>
            <Button
              disabled={current?.isStreaming}
              onClick={() => {
                if (!window.confirm(`删除会话「${session.name}」？`)) return;
                void run('agent', sessionsResource(), 'delete', {
                  path: session.path,
                });
              }}
            >
              删除
            </Button>
          </div>
        ))}
        {sessions.length === 0 && (
          <p className="text-[12px] text-zinc-500">暂无会话</p>
        )}
      </div>
    </Panel>
  );
}

function ModelsCard() {
  const providerList = useResource<ProviderView[]>('agent', 'providers', []);
  const catalog = useResource<ModelView[]>('agent', 'models', []);
  const configValue = useResource<{
    providers: Record<
      string,
      { baseUrl?: string; name?: string; models?: ModelConfig[] }
    >;
  }>('agent', 'modelsConfig', { providers: {} });
  const config = configValue ?? { providers: {} };
  const models: ModelsView = {
    providers: providerList,
    catalog,
    config,
  };
  const providerAddress = (id: string): string =>
    `provider/${encodeURIComponent(id)}`;
  const [providerId, setProviderId] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [providerQuery, setProviderQuery] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  // 集成供应商里未配置的一大批默认收起，点分隔行再展开。
  const [showOthers, setShowOthers] = useState(false);
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const session = useResource<{ current?: AgentSnapshot | null }>(
    'agent',
    'sessions',
    { current: null },
  );
  const current = session.current ?? null;

  const report = (reason: unknown): void =>
    notifyError(
      reason instanceof Error ? reason.message : String(reason),
      'models',
    );

  /** 有登录页就走页面流程（新标签页），否则回落到内置交互登录。 */
  const login = (provider: ProviderView): void => {
    setBusy(provider.id);
    const action = provider.loginUrl
      ? run('agent', 'providers', 'openLogin', { providerId: provider.id })
      : run('agent', providerAddress(provider.id), 'login');
    void action
      .then(() => setExpanded(provider.id))
      .catch(report)
      .finally(() => setBusy(null));
  };

  const saveApiKey = (provider: ProviderView): void => {
    if (!apiKey.trim()) return;
    setBusy(provider.id);
    void run('agent', providerAddress(provider.id), 'configureApiKey', {
      apiKey: apiKey.trim(),
    })
      .then(() => {
        setKeyFor(null);
        setApiKey('');
        setExpanded(provider.id);
      })
      .catch(report)
      .finally(() => setBusy(null));
  };

  /** 状态文案按路线区分：OAuth 是登录，API Key 只是配置。 */
  const statusOf = (provider: ProviderView): string => {
    const detail = provider.authLabel ? ` · ${provider.authLabel}` : '';
    if (provider.connectionState === 'authorizing') return '等待扫码';
    if (provider.connectionState === 'expired') return '登录已失效';
    if (!provider.configured) return '未配置';
    if (provider.connectionState === 'loading-models')
      return '已登录 · 正在加载模型';
    if (provider.connectionState === 'model-error')
      return '已登录 · 模型加载失败';
    if (provider.authType === 'oauth') return `已登录${detail}`;
    if (provider.authType === 'api_key') return `已配置 API Key${detail}`;
    if (provider.authType === 'environment') return `环境变量${detail}`;
    return `已配置${detail}`;
  };

  const inputClass =
    'min-w-0 rounded border border-zinc-200 bg-white px-2 py-1 text-[11px] dark:border-[#303436] dark:bg-[#1c1e1f]';

  // 已登录 / 已配置 API Key 的供应商置顶，其余用一条分隔线放在后面。
  const matchedProviders = models.providers.filter((provider) =>
    `${provider.id} ${provider.name}`
      .toLowerCase()
      .includes(providerQuery.trim().toLowerCase()),
  );
  const credentialProviders = matchedProviders.filter(
    (provider) => provider.configured,
  );
  const otherProviders = matchedProviders.filter(
    (provider) => !provider.configured,
  );
  type ProviderRow =
    | { kind: 'provider'; provider: ProviderView }
    | { kind: 'divider'; count: number; expanded: boolean };
  // 有已配置的供应商时，其余收进分隔行；筛选时直接展开结果。
  const grouped = credentialProviders.length > 0 && otherProviders.length > 0;
  const othersVisible =
    !grouped || showOthers || providerQuery.trim().length > 0;
  const providerRows: ProviderRow[] = [
    ...(grouped ? credentialProviders : []).map(
      (provider): ProviderRow => ({ kind: 'provider', provider }),
    ),
    ...(grouped
      ? [
          {
            kind: 'divider' as const,
            count: otherProviders.length,
            expanded: othersVisible,
          },
        ]
      : []),
    ...(grouped ? (othersVisible ? otherProviders : []) : matchedProviders).map(
      (provider): ProviderRow => ({ kind: 'provider', provider }),
    ),
  ];

  return (
    <Panel>
      <Section title="供应商">
        <input
          value={providerQuery}
          onChange={(event) => setProviderQuery(event.target.value)}
          placeholder="筛选供应商…"
          className={`${inputClass} mb-2 w-full text-[12px]`}
        />
        <div className="space-y-1">
          {providerRows.map((row) => {
            if (row.kind === 'divider') {
              return (
                <button
                  key="provider-divider"
                  type="button"
                  data-testid="providers-unconfigured-toggle"
                  onClick={() => setShowOthers((value) => !value)}
                  className="flex w-full items-center gap-2 pt-1 pb-0.5 text-[10px] text-zinc-400 transition-colors hover:text-zinc-600 dark:text-zinc-500 dark:hover:text-zinc-300"
                >
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${
                      row.expanded ? 'rotate-90' : ''
                    }`}
                  />
                  <span>未登录 / 未配置 · {row.count}</span>
                  <span className="h-px flex-1 bg-zinc-200 dark:bg-[#2c3039]" />
                </button>
              );
            }
            const provider = row.provider;
            const enteringKey = keyFor === provider.id;
            const supportsOAuth = provider.authTypes.includes('oauth');
            const supportsApiKey = provider.authTypes.includes('api_key');
            const oauthActive = provider.authType === 'oauth';
            const expired = provider.connectionState === 'expired';
            const apiKeyActive = provider.authType === 'api_key';
            const providerModels = models.catalog.filter(
              (model) => model.provider === provider.id,
            );
            return (
              <div
                key={provider.id}
                className="rounded border border-zinc-200 dark:border-[#2c3039]"
              >
                <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 text-[12px]">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{provider.name}</div>
                    <div className="truncate text-[10px] text-zinc-400">
                      {statusOf(provider)}
                      {' · '}
                      {providerModels.length} 个模型
                    </div>
                  </div>
                  <Button
                    active={expanded === provider.id}
                    onClick={() =>
                      setExpanded(expanded === provider.id ? null : provider.id)
                    }
                  >
                    模型 {providerModels.length}
                  </Button>
                  {enteringKey ? (
                    <div className="flex items-center gap-1">
                      <input
                        autoFocus
                        type="password"
                        value={apiKey}
                        onChange={(event) => setApiKey(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') saveApiKey(provider);
                          if (event.key === 'Escape') {
                            setKeyFor(null);
                            setApiKey('');
                          }
                        }}
                        placeholder="API Key"
                        className={`${inputClass} w-40`}
                      />
                      <Button
                        disabled={!apiKey.trim() || busy !== null}
                        onClick={() => saveApiKey(provider)}
                      >
                        保存
                      </Button>
                      <Button
                        onClick={() => {
                          setKeyFor(null);
                          setApiKey('');
                        }}
                      >
                        取消
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1">
                      {!provider.builtin &&
                        !provider.preset &&
                        !provider.configured && (
                          <Button
                            onClick={() =>
                              void run('agent', 'providers', 'delete', {
                                providerId: provider.id,
                              }).catch(report)
                            }
                          >
                            删除
                          </Button>
                        )}
                      {supportsApiKey && (
                        <Button
                          disabled={busy !== null}
                          onClick={() => {
                            setKeyFor(provider.id);
                            setApiKey('');
                          }}
                        >
                          {apiKeyActive ? '更换 API Key' : '配置 API Key'}
                        </Button>
                      )}
                      {supportsApiKey && apiKeyActive && (
                        <Button
                          disabled={busy !== null}
                          onClick={() =>
                            void run(
                              'agent',
                              providerAddress(provider.id),
                              'logout',
                            ).catch(report)
                          }
                        >
                          清除 API Key
                        </Button>
                      )}
                      {supportsOAuth && (!oauthActive || expired) && (
                        <Button
                          disabled={busy !== null}
                          onClick={() => login(provider)}
                        >
                          {expired ? '重新登录' : '登录'}
                        </Button>
                      )}
                      {supportsOAuth && oauthActive && (
                        <Button
                          disabled={busy !== null}
                          onClick={() =>
                            void run(
                              'agent',
                              providerAddress(provider.id),
                              'logout',
                            ).catch(report)
                          }
                        >
                          退出登录
                        </Button>
                      )}
                      {!supportsOAuth && !supportsApiKey && (
                        <span className="text-[10px] text-zinc-400">
                          仅使用环境变量
                        </span>
                      )}
                    </div>
                  )}
                </div>
                {expanded === provider.id && (
                  <ProviderModels
                    providerId={provider.id}
                    current={current}
                    hasCredential={provider.configured}
                    report={report}
                  />
                )}
              </div>
            );
          })}
          {models.providers.length === 0 && (
            <p className="text-[12px] text-zinc-500">暂无供应商目录</p>
          )}
        </div>
      </Section>
      <Section title="新增 / 更新自定义供应商">
        <div className="flex gap-2">
          <input
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
            placeholder="provider id（小写）"
            className="min-w-0 flex-1 rounded border border-zinc-200 bg-white px-2 py-1 text-[12px] dark:border-[#303436] dark:bg-[#1c1e1f]"
          />
          <input
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="https://api.example.com/v1"
            className="min-w-0 flex-[2] rounded border border-zinc-200 bg-white px-2 py-1 text-[12px] dark:border-[#303436] dark:bg-[#1c1e1f]"
          />
          <Button
            disabled={!providerId.trim() || !baseUrl.trim() || busy !== null}
            onClick={() =>
              void run('agent', 'providers', 'save', {
                providerId: providerId.trim(),
                config: { baseUrl: baseUrl.trim() },
              })
                .then(() => {
                  setProviderId('');
                  setBaseUrl('');
                })
                .catch(report)
            }
          >
            保存
          </Button>
        </div>
        <div className="mt-2 space-y-1">
          {Object.entries(config.providers).map(([id, provider]) => (
            <div
              key={id}
              className="flex items-center gap-2 rounded border border-zinc-200 px-2 py-1.5 text-[11px] dark:border-[#2c3039]"
            >
              <span className="min-w-0 flex-1 truncate font-mono">
                {id}
                {provider.baseUrl ? ` · ${provider.baseUrl}` : ''}
              </span>
              <Button
                onClick={() => {
                  setProviderId(id);
                  setBaseUrl(provider.baseUrl ?? '');
                }}
              >
                编辑
              </Button>
              {(() => {
                const info = models.providers.find((item) => item.id === id);
                if (!info || info.preset || info.configured) return null;
                return (
                  <Button
                    onClick={() =>
                      void run('agent', 'providers', 'delete', {
                        providerId: id,
                      }).catch(report)
                    }
                  >
                    删除
                  </Button>
                );
              })()}
            </div>
          ))}
          {Object.keys(config.providers).length === 0 && (
            <p className="text-[11px] text-zinc-500">暂无自定义供应商</p>
          )}
        </div>
      </Section>
    </Panel>
  );
}

interface ProviderModelsSnapshot {
  providerId: string;
  catalog: ModelView[];
  configured: ModelConfig[];
}

interface ModelDraft {
  id: string;
  name: string;
  context: string;
  maxTokens: string;
  reasoning: boolean;
  input: Array<'text' | 'image'>;
}

const BLANK_MODEL_DRAFT: ModelDraft = {
  id: '',
  name: '',
  context: '',
  maxTokens: '',
  reasoning: false,
  input: ['text'],
};

function draftOf(model: ModelConfig): ModelDraft {
  return {
    id: model.id,
    name: model.name ?? '',
    context: model.contextWindow ? String(model.contextWindow) : '',
    maxTokens: model.maxTokens ? String(model.maxTokens) : '',
    reasoning: model.reasoning === true,
    input: model.input?.length ? model.input : ['text'],
  };
}

/**
 * 供应商展开区：模型永远挂在供应商下面，providerId 由所在行固定。
 * 目录里的模型只能选为当前模型；自定义模型（models.json）可在此增删改。
 */
function ProviderModels({
  providerId,
  current,
  hasCredential,
  report,
}: {
  providerId: string;
  current: AgentSnapshot | null;
  /** 有凭证才谈得上从供应商拉模型列表。 */
  hasCredential: boolean;
  report: (reason: unknown) => void;
}) {
  const address = `provider/${encodeURIComponent(providerId)}/models`;
  const scoped = useResource<ProviderModelsSnapshot>('agent', address, {
    providerId,
    catalog: [],
    configured: [],
  });
  const [draft, setDraft] = useState<ModelDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const configured = new Map(
    scoped.configured.map((model) => [model.id, model] as const),
  );
  const rows: ModelView[] = [
    ...scoped.catalog,
    ...scoped.configured
      .filter(
        (model) => !scoped.catalog.some((row) => row.modelId === model.id),
      )
      .map((model) => ({
        provider: providerId,
        modelId: model.id,
        label: model.name ?? model.id,
        available: true,
      })),
  ];
  const inputClass =
    'min-w-0 rounded border border-zinc-200 bg-white px-2 py-1 text-[11px] dark:border-[#303436] dark:bg-[#1c1e1f]';
  const positiveNumber = (value: string): number | undefined => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };

  const submit = (): void => {
    if (!draft) return;
    const modelId = draft.id.trim();
    if (!modelId) return;
    const contextWindow = positiveNumber(draft.context);
    const maxTokens = positiveNumber(draft.maxTokens);
    setBusy(true);
    void run('agent', address, 'save', {
      modelId,
      config: {
        name: draft.name.trim() || undefined,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(draft.reasoning ? { reasoning: true } : {}),
        ...(draft.input.length > 0 ? { input: draft.input } : {}),
      },
    })
      .then(() => setDraft(null))
      .catch(report)
      .finally(() => setBusy(false));
  };

  const act = (action: string, input?: Record<string, unknown>): void => {
    void run('agent', address, action, input).catch(report);
  };

  /** 统一机制：向供应商的模型列表接口要一次目录。 */
  const refresh = (): void => {
    setRefreshing(true);
    void run('agent', 'providers', 'refreshModels', { providerId })
      .catch(report)
      .finally(() => setRefreshing(false));
  };

  return (
    <div className="space-y-1 border-t border-zinc-200 px-3 py-2 dark:border-[#2c3039]">
      <div className="flex items-center justify-between">
        <span className="text-[10px] text-zinc-400 dark:text-zinc-500">
          模型来自供应商的列表接口
        </span>
        <Button disabled={!hasCredential || refreshing} onClick={refresh}>
          {refreshing ? '刷新中…' : '刷新模型'}
        </Button>
      </div>
      {rows.length === 0 && (
        <p className="text-[11px] text-zinc-500">
          暂无模型；登录供应商后会刷新其模型目录
        </p>
      )}
      {rows.map((model) => {
        const custom = configured.get(model.modelId);
        const active =
          current?.provider === providerId &&
          current?.modelId === model.modelId;
        return (
          <div
            key={model.modelId}
            className="flex items-center gap-2 py-0.5 text-[11px]"
          >
            <div className="min-w-0 flex-1">
              <span className="truncate font-medium text-zinc-700 dark:text-zinc-200">
                {model.label}
              </span>
              <span className="ml-2 font-mono text-[10px] text-zinc-400">
                {model.modelId}
              </span>
              {custom && (
                <span className="ml-2 rounded bg-zinc-100 px-1 text-[10px] text-zinc-500 dark:bg-[#23272a] dark:text-zinc-400">
                  {custom.origin === 'provider' ? '来自供应商' : '自定义'}
                </span>
              )}
            </div>
            {custom && custom.origin !== 'provider' && (
              <>
                <Button onClick={() => setDraft(draftOf(custom))}>编辑</Button>
                <Button
                  onClick={() => act('delete', { modelId: model.modelId })}
                >
                  删除
                </Button>
              </>
            )}
            {model.available === false ? (
              <span className="text-[10px] text-zinc-400">需登录</span>
            ) : (
              <Button
                active={active}
                disabled={active}
                onClick={() => act('setDefault', { modelId: model.modelId })}
              >
                {active ? '当前' : '使用'}
              </Button>
            )}
          </div>
        );
      })}
      {draft ? (
        <div className="mt-1 space-y-1 rounded border border-dashed border-zinc-200 p-2 dark:border-[#2c3039]">
          <div className="flex flex-wrap gap-2">
            <input
              autoFocus
              value={draft.id}
              onChange={(event) =>
                setDraft({ ...draft, id: event.target.value })
              }
              placeholder="model id"
              className={`${inputClass} w-40`}
            />
            <input
              value={draft.name}
              onChange={(event) =>
                setDraft({ ...draft, name: event.target.value })
              }
              placeholder="展示名"
              className={`${inputClass} w-40`}
            />
            <input
              value={draft.context}
              onChange={(event) =>
                setDraft({ ...draft, context: event.target.value })
              }
              inputMode="numeric"
              placeholder="contextWindow"
              className={`${inputClass} w-28`}
            />
            <input
              value={draft.maxTokens}
              onChange={(event) =>
                setDraft({ ...draft, maxTokens: event.target.value })
              }
              inputMode="numeric"
              placeholder="maxTokens"
              className={`${inputClass} w-24`}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500">
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={draft.reasoning}
                onChange={(event) =>
                  setDraft({ ...draft, reasoning: event.target.checked })
                }
              />
              reasoning
            </label>
            {(['text', 'image'] as const).map((kind) => (
              <label key={kind} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={draft.input.includes(kind)}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      input: event.target.checked
                        ? [...new Set([...draft.input, kind])]
                        : draft.input.filter((item) => item !== kind),
                    })
                  }
                />
                {kind}
              </label>
            ))}
            <Button disabled={!draft.id.trim() || busy} onClick={submit}>
              保存
            </Button>
            <Button onClick={() => setDraft(null)}>取消</Button>
          </div>
        </div>
      ) : (
        <Button onClick={() => setDraft({ ...BLANK_MODEL_DRAFT })}>
          ＋ 添加模型
        </Button>
      )}
    </div>
  );
}

interface CommandGrantView {
  scope: 'session' | 'always';
  owner: string;
  /** domain/resource/action */
  command: string;
  workspaceId?: string;
  grantedAt: string;
  pluginVersion?: string;
}

function GrantsCard() {
  const state = useResource<{ grants?: CommandGrantView[] }>(
    'agent',
    'commandGrants',
    { grants: [] },
  );
  const grants = state.grants ?? [];
  const revoke = (grant: CommandGrantView): void => {
    void run('agent', 'commandGrants', 'revoke', {
      command: grant.command,
      scope: grant.scope,
      ...(grant.workspaceId ? { workspaceId: grant.workspaceId } : {}),
    }).catch((error: unknown) =>
      notifyError(error instanceof Error ? error.message : '撤销失败', 'agent'),
    );
  };
  return (
    <Panel>
      <p className="text-[12px] text-zinc-500 dark:text-zinc-400">
        助手执行插件命令时获得的授权。命令描述变化或插件升级后，旧授权自动失效。
        「仅这次」的授权不在这里显示。
      </p>
      <div className="flex justify-end">
        <Button
          disabled={grants.length === 0}
          onClick={() =>
            void run('agent', 'commandGrants', 'revokeAll').catch(
              (error: unknown) =>
                notifyError(
                  error instanceof Error ? error.message : '撤销失败',
                  'agent',
                ),
            )
          }
        >
          全部撤销
        </Button>
      </div>
      <Section title={`已授予（${grants.length}）`}>
        <div className="space-y-1">
          {grants.map((grant) => (
            <div
              key={`${grant.scope}:${grant.owner}:${grant.command}:${grant.workspaceId ?? ''}`}
              className="flex items-center gap-2 rounded border border-zinc-200 px-2 py-1.5 text-[11px] dark:border-[#2c3039]"
            >
              <span className="min-w-0 flex-1">
                <span className="block break-all font-mono text-zinc-600 dark:text-zinc-300">
                  {grant.command}
                </span>
                <span className="mt-0.5 block text-zinc-400 dark:text-zinc-500">
                  {grant.owner}
                  {grant.pluginVersion ? ` · v${grant.pluginVersion}` : ''}
                  {' · '}
                  {new Date(grant.grantedAt).toLocaleString()}
                  {grant.scope === 'session' ? ' · 本次会话' : ' · 始终'}
                  {grant.workspaceId ? ` · 工作区 ${grant.workspaceId}` : ''}
                </span>
              </span>
              <Button onClick={() => revoke(grant)}>撤销</Button>
            </div>
          ))}
          {grants.length === 0 && (
            <p className="text-[12px] text-zinc-500">暂无已授予的命令</p>
          )}
        </div>
      </Section>
    </Panel>
  );
}

function SkillsCard() {
  const state = useResource<{
    catalog?: Array<{
      name: string;
      description: string;
      pluginId?: string;
      path?: string;
    }>;
    disabled?: string[];
  }>('agent', 'skills', { catalog: [], disabled: [] });
  const disabled = new Set(state.disabled ?? []);
  const skills: SkillView[] = (state.catalog ?? []).map((skill) => ({
    name: skill.name,
    description: skill.description,
    pluginName: skill.pluginId ?? '内置',
    ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
    scope: '应用',
    enabled: !disabled.has(skill.name),
  }));
  return (
    <Panel>
      <div className="mb-2 flex justify-end gap-2">
        <Button onClick={() => void run('agent', 'skills', 'reload')}>
          重新装载
        </Button>
      </div>
      <div className="space-y-1">
        {skills.map((skill) => (
          <div
            key={skill.name}
            className="rounded-lg border border-zinc-200 px-3 py-2 dark:border-[#2c3039]"
          >
            <div className="flex items-center gap-2 text-[12px] font-medium">
              {skill.name}
              {skill.enabled === false && (
                <span className="text-[10px] text-zinc-400">已停用</span>
              )}
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {skill.description}
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="text-[10px] text-zinc-400">
                {skill.pluginName} · {skill.scope}
              </span>
              <div className="flex gap-1">
                {skill.pluginId && skill.pluginId !== 'builtin' && (
                  <Button
                    onClick={() =>
                      void run('agent', 'skills', 'openPlugin', {
                        pluginId: skill.pluginId,
                      })
                    }
                  >
                    插件
                  </Button>
                )}
                <Button
                  onClick={() =>
                    void run('agent', 'skills', 'setEnabled', {
                      name: skill.name,
                      enabled: skill.enabled === false,
                    })
                  }
                >
                  {skill.enabled === false ? '启用' : '停用'}
                </Button>
              </div>
            </div>
          </div>
        ))}
        {skills.length === 0 && (
          <p className="text-[12px] text-zinc-500">暂无已加载技能</p>
        )}
      </div>
    </Panel>
  );
}

function ResourcesCard() {
  const workspace = useResource<WorkspaceMeta | null>(
    'workspaces',
    'current',
    null,
  );
  const scope = workspace?.id ? `ws:${workspace.id}` : 'current';
  const state = useResource<ResourceState>('resources', scope, {
    workspaceId: null,
    ready: false,
    pages: [],
  });
  const info = useResource<ResourceInfo>('settings', 'resourceInfo', {});
  return (
    <Panel>
      <div className="mb-2 flex justify-end">
        <Button onClick={() => void run('resources', scope, 'refresh')}>
          刷新
        </Button>
      </div>
      <Row label="工作区 ID" value={state.workspaceId ?? ''} monospace />
      <Row label="资源引擎" value={state.ready ? '已就绪' : '启动中'} />
      <Row
        label="来源 / 格式"
        value={`${info.transports?.length ?? 0} / ${info.codecs?.length ?? 0}`}
      />
      <Row label="表现层" value={`${info.presenters?.length ?? 0}`} />
      <Section title={`已打开页面（${state.pages.length}）`}>
        <div className="space-y-1">
          {state.pages.map((page) => (
            <div
              key={page.id}
              className="flex items-center gap-2 rounded border border-zinc-200 px-2 py-1.5 text-[11px] dark:border-[#2c3039]"
            >
              <span className="min-w-0 flex-1 break-all font-mono text-zinc-600 dark:text-zinc-300">
                {page.ref}
              </span>
              <span className="shrink-0 text-zinc-400">{page.surface}</span>
              <Button
                onClick={() =>
                  void run('resources', scope, 'closePage', {
                    pageId: page.id,
                  })
                }
              >
                关闭
              </Button>
            </div>
          ))}
          {state.pages.length === 0 && (
            <p className="text-[12px] text-zinc-500">暂无页面会话</p>
          )}
        </div>
      </Section>
    </Panel>
  );
}

function PreferencesCard() {
  const preferences = useResource<PreferencesView>('settings', 'preferences', {
    theme: 'dark',
    proxy: { type: 'system' },
    updateSource: 'cos',
    updateMode: 'auto',
    showActivity: false,
    webActionConfirm: true,
    taskNotifyDone: true,
    taskNotifyFailed: true,
    taskNotifySound: true,
    taskNotifySystem: true,
  });
  const [proxyType, setProxyType] = useState<ProxySetting['type']>('system');
  const [proxyUrl, setProxyUrl] = useState('');
  const [systemProxy, setSystemProxy] = useState<string | null>();
  const [search, setSearch] = useState<WebSearchView>(DEFAULT_WEB_SEARCH);
  const [domains, setDomains] = useState('');
  useEffect(() => {
    setProxyType(preferences.proxy.type);
    setProxyUrl(
      preferences.proxy.type === 'manual' ? preferences.proxy.url : '',
    );
    const web = preferences.webSearch ?? DEFAULT_WEB_SEARCH;
    setSearch(web);
    setDomains(web.allowedDomains.join(' '));
  }, [preferences]);
  useEffect(() => {
    // 跟随系统时要让用户看到实际生效的系统代理，而不是只有一个选项。
    if (proxyType !== 'system') {
      setSystemProxy(undefined);
      return;
    }
    let alive = true;
    setSystemProxy(undefined);
    void run<{ proxy: string | null }>('settings', 'preferences', 'systemProxy')
      .then((result) => {
        if (alive) setSystemProxy(result.proxy);
      })
      .catch(() => {
        if (alive) setSystemProxy(null);
      });
    return () => {
      alive = false;
    };
  }, [proxyType]);
  const patchSearch = (patch: Partial<WebSearchView>): void =>
    setSearch((prev) => ({ ...prev, ...patch }));
  const saveSearch = (): void => {
    const allowedDomains = domains
      .split(/[\s,，]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    void run('settings', 'preferences', 'set', {
      webSearch: JSON.stringify({ ...search, allowedDomains }),
    });
  };
  const manual = proxyType === 'manual';
  const saveProxy = (type: ProxySetting['type'], url = proxyUrl): void => {
    const trimmed = url.trim();
    if (type === 'manual' && !trimmed) return;
    void run('settings', 'preferences', 'set', {
      proxyMode: type,
      ...(type === 'manual' ? { proxyUrl: trimmed } : {}),
    });
  };
  const saveShowActivity = (next: boolean): void => {
    void run('settings', 'preferences', 'set', { showActivity: next });
  };
  const saveWebActionConfirm = (next: boolean): void => {
    void run('settings', 'preferences', 'set', { webActionConfirm: next });
  };
  const saveTaskNotify = (
    patch: Partial<
      Pick<
        PreferencesView,
        | 'taskNotifyDone'
        | 'taskNotifyFailed'
        | 'taskNotifySound'
        | 'taskNotifySystem'
      >
    >,
  ): void => {
    void run('settings', 'preferences', 'set', patch);
  };
  const chooseProxy = (type: ProxySetting['type']): void => {
    setProxyType(type);
    // 跟随系统 / 直接连接点选即生效；手动配置等填了地址再保存。
    if (type !== 'manual' || proxyUrl.trim()) saveProxy(type);
  };
  return (
    <Panel>
      <Section title="应用默认">
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px]">
          代理
          <Button
            active={proxyType === 'direct'}
            onClick={() => chooseProxy('direct')}
          >
            直接连接
          </Button>
          <Button
            active={proxyType === 'system'}
            onClick={() => chooseProxy('system')}
          >
            跟随系统
          </Button>
          <Button active={manual} onClick={() => chooseProxy('manual')}>
            手动配置
          </Button>
        </div>
        {manual && (
          <div className="mt-2 flex items-center gap-2 text-[12px]">
            地址
            <input
              value={proxyUrl}
              onChange={(event) => setProxyUrl(event.target.value)}
              onBlur={() => saveProxy('manual')}
              onKeyDown={(event) => {
                if (event.key === 'Enter') saveProxy('manual');
              }}
              placeholder="http://127.0.0.1:7890"
              className="min-w-0 flex-1 rounded border border-zinc-200 bg-white px-2 py-1 dark:border-[#303436] dark:bg-[#1c1e1f]"
            />
          </div>
        )}
        {proxyType === 'system' && (
          <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
            {systemProxy === undefined
              ? '正在读取系统代理…'
              : systemProxy
                ? `当前系统代理：${systemProxy}`
                : '系统未配置代理，按直连处理'}
          </p>
        )}
        <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
          代理设置统一作用于网页标签、插件与更新下载；跟随系统时使用系统代理，没有则直连。改动自动保存。
        </p>
      </Section>
      <Section title="会话展示">
        <label className="flex items-start gap-2 text-[12px]">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={preferences.showActivity === true}
            onChange={(event) => saveShowActivity(event.target.checked)}
          />
          <span>
            展示思考过程与工具调用
            <span className="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">
              开启后，助手的思考内容与工具调用（工具名、参数、结果）以折叠块展示（默认收起）；关闭时不渲染。
            </span>
          </span>
        </label>
      </Section>
      <Section title="网页操作">
        <label className="flex items-start gap-2 text-[12px]">
          <input
            type="checkbox"
            data-testid="web-action-confirm"
            className="mt-0.5"
            checked={preferences.webActionConfirm !== false}
            onChange={(event) => saveWebActionConfirm(event.target.checked)}
          />
          <span>
            写入类网页操作前确认
            <span className="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">
              开启时，助手点击提交、保存、删除、收藏等写入类按钮或上传文件前会弹出确认卡；关闭后全部允许，不再确认。确认卡上选择「始终允许」也会关闭此项。
            </span>
          </span>
        </label>
      </Section>
      <Section title="任务提醒">
        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
          应用窗口在前台时不打扰；切到其他窗口或最小化后，AI
          任务完成或失败时提醒。主动停止的任务不提醒。
        </p>
        <div className="mt-2 space-y-2 text-[12px]">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              data-testid="task-notify-done"
              className="mt-0.5"
              checked={preferences.taskNotifyDone !== false}
              onChange={(event) =>
                saveTaskNotify({ taskNotifyDone: event.target.checked })
              }
            />
            <span>任务完成时提醒</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              data-testid="task-notify-failed"
              className="mt-0.5"
              checked={preferences.taskNotifyFailed !== false}
              onChange={(event) =>
                saveTaskNotify({ taskNotifyFailed: event.target.checked })
              }
            />
            <span>
              任务失败时提醒
              <span className="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">
                异常中断时提醒，通知里附简短错误摘要。
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              data-testid="task-notify-system"
              className="mt-0.5"
              checked={preferences.taskNotifySystem !== false}
              onChange={(event) =>
                saveTaskNotify({ taskNotifySystem: event.target.checked })
              }
            />
            <span>
              系统通知
              <span className="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">
                弹出桌面通知，点击回到任务所在窗口；需要系统允许应用发送通知。
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              data-testid="task-notify-sound"
              className="mt-0.5"
              checked={preferences.taskNotifySound !== false}
              onChange={(event) =>
                saveTaskNotify({ taskNotifySound: event.target.checked })
              }
            />
            <span>
              提示音
              <span className="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">
                播放短提示音，完成与失败音色不同。
              </span>
            </span>
          </label>
        </div>
      </Section>
      <Section title="网络素材检索">
        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
          模板里的 <code>{'{q}'}</code>{' '}
          会被替换成检索词。换成必应/内网搜索只需改这两行。
        </p>
        {(
          [
            {
              key: 'imageUrl',
              label: '图片搜索',
              hint: 'https://image.baidu.com/search/index?tn=baiduimage&word={q}',
            },
            {
              key: 'pageUrl',
              label: '网页搜索',
              hint: 'https://www.baidu.com/s?wd={q}',
            },
          ] as const
        ).map((row) => (
          <div
            key={row.key}
            className="mt-2 flex items-center gap-2 text-[12px]"
          >
            <span className="w-16 shrink-0">{row.label}</span>
            <input
              value={search[row.key]}
              onChange={(event) =>
                patchSearch({
                  [row.key]: event.target.value,
                } as Partial<WebSearchView>)
              }
              placeholder={row.hint}
              className="min-w-0 flex-1 rounded border border-zinc-200 bg-white px-2 py-1 dark:border-[#303436] dark:bg-[#1c1e1f]"
            />
          </div>
        ))}
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px]">
          {(
            [
              { key: 'maxCandidates', label: '每轮候选', min: 1, max: 12 },
              { key: 'thumbWidth', label: '缩略图宽', min: 120, max: 1024 },
              { key: 'minWidth', label: '最小宽度', min: 120, max: 4000 },
              { key: 'sessionBudget', label: '会话预算', min: 0, max: 500 },
            ] as const
          ).map((row) => (
            <label key={row.key} className="flex items-center gap-1">
              <span>{row.label}</span>
              <input
                type="number"
                min={row.min}
                max={row.max}
                value={search[row.key]}
                onChange={(event) =>
                  patchSearch({
                    [row.key]: Number(event.target.value),
                  } as Partial<WebSearchView>)
                }
                className="w-16 rounded border border-zinc-200 bg-white px-2 py-1 dark:border-[#303436] dark:bg-[#1c1e1f]"
              />
            </label>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-2 text-[12px]">
          <span className="w-16 shrink-0">优先站点</span>
          <input
            value={domains}
            onChange={(event) => setDomains(event.target.value)}
            placeholder="airshow.com.cn www.news.cn www.cctv.com"
            className="min-w-0 flex-1 rounded border border-zinc-200 bg-white px-2 py-1 dark:border-[#303436] dark:bg-[#1c1e1f]"
          />
        </div>
        <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
          优先站点只影响排序（命中排前面，标
          ★），命中不了时用第一个站补一轮站内检索； 会话预算按工作区 10
          分钟计数，0 表示不限。
        </p>
        <div className="mt-3 flex justify-end">
          <Button onClick={saveSearch}>保存检索设置</Button>
        </div>
      </Section>
      <p className="text-[12px] text-zinc-500 dark:text-zinc-400"></p>
    </Panel>
  );
}

function ExtensionsCard() {
  const state = useResource<{
    list?: Array<{ id: string; source: string }>;
    errors?: string[];
    configured?: Array<{ source: string; scope: string }>;
    catalog?: Array<{
      name: string;
      description: string;
      types: string[];
      installSource: string;
    }>;
  }>('agent', 'extensions', {
    list: [],
    errors: [],
    configured: [],
    catalog: [],
  });
  const extensions = state.list ?? [];
  const configured = state.configured ?? [];
  const catalog = state.catalog ?? [];
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const act = async (action: () => Promise<unknown>): Promise<void> => {
    try {
      setBusy(true);
      await action();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel>
      <Section title="社区目录">
        <div className="flex gap-2">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索扩展"
            className="min-w-0 flex-1 rounded border border-zinc-200 bg-white px-2 py-1 text-[12px] dark:border-[#303436] dark:bg-[#1c1e1f]"
          />
          <Button
            disabled={busy}
            onClick={() =>
              void act(() =>
                run('agent', 'extensions', 'catalog', {
                  ...(query.trim() ? { query: query.trim() } : {}),
                  page: 1,
                }),
              )
            }
          >
            搜索
          </Button>
        </div>
        <div className="mt-2 space-y-1">
          {catalog.map((item) => (
            <div
              key={item.name}
              className="flex items-center gap-2 rounded border border-zinc-200 px-2 py-1.5 text-[11px] dark:border-[#2c3039]"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{item.name}</div>
                <div className="truncate text-zinc-400">
                  {item.description} · {item.types.join(' / ')}
                </div>
              </div>
              <Button
                disabled={busy}
                onClick={() =>
                  void act(() =>
                    run('agent', 'extensions', 'install', {
                      name: item.name,
                    }),
                  )
                }
              >
                安装
              </Button>
            </div>
          ))}
        </div>
      </Section>
      <Section title="安装 npm 包">
        <div className="flex gap-2">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="npm 包名"
            className="min-w-0 flex-1 rounded border border-zinc-200 bg-white px-2 py-1 text-[12px] dark:border-[#303436] dark:bg-[#1c1e1f]"
          />
          <Button
            disabled={busy || !name.trim()}
            onClick={() =>
              void act(async () => {
                await run('agent', 'extensions', 'install', {
                  name: name.trim(),
                });
                setName('');
              })
            }
          >
            安装
          </Button>
        </div>
      </Section>
      <div className="mb-2 flex justify-end">
        <Button onClick={() => void run('agent', 'extensions', 'reload')}>
          重新加载
        </Button>
      </div>
      {(state.errors ?? []).length > 0 && (
        <Section title="加载错误">
          {(state.errors ?? []).map((error, index) => (
            <div key={index} className="text-[11px] text-amber-600">
              {error}
            </div>
          ))}
        </Section>
      )}
      <Section title="已安装包">
        <div className="space-y-1">
          {configured.map((item) => (
            <div
              key={`${item.scope}:${item.source}`}
              className="flex items-center gap-2 rounded border border-zinc-200 px-2 py-1.5 text-[11px] dark:border-[#2c3039]"
            >
              <span className="min-w-0 flex-1 truncate font-mono">
                {item.source}
              </span>
              <Button
                onClick={() =>
                  void run('agent', 'extensions', 'remove', {
                    source: item.source,
                    scope: item.scope,
                  })
                }
              >
                卸载
              </Button>
            </div>
          ))}
          {configured.length === 0 && (
            <p className="text-[12px] text-zinc-500">暂无已安装包</p>
          )}
        </div>
      </Section>
      <Section title="已加载扩展">
        <div className="space-y-1">
          {extensions.map((extension) => (
            <div
              key={extension.id}
              className="rounded-lg border border-zinc-200 px-3 py-2 text-[12px] dark:border-[#2c3039]"
            >
              <div className="truncate font-mono">{extension.source}</div>
            </div>
          ))}
          {extensions.length === 0 && (
            <p className="text-[12px] text-zinc-500">暂无已加载扩展</p>
          )}
        </div>
      </Section>
    </Panel>
  );
}

const PHASE_LABELS: Record<string, string> = {
  idle: '未检查',
  checking: '检查中',
  current: '当前已是最新版本',
  available: '有新版本可用',
  downloading: '下载中',
  ready: '更新已就绪',
  installing: '正在重启安装',
};

function UpdatesCard() {
  const status = useResource<UpdateView>('settings', 'updates', {
    phase: 'idle',
    silent: false,
    current: '',
    latest: null,
    received: 0,
    total: 0,
    file: null,
    message: null,
  });
  const preferences = useResource<PreferencesView>('settings', 'preferences', {
    theme: 'dark',
    proxy: { type: 'system' },
    updateSource: 'cos',
    updateMode: 'auto',
  });
  // 安装版走 electron-updater 静默替换（两个更新源一致）：就绪后重启即替换。
  // 是否静默由主进程判定（silent 字段），避免 dev 模式与主进程行为不一致。
  const silentUpdate = status.silent;
  const [source, setSource] = useState<UpdateSource>('cos');
  const [mode, setMode] = useState<UpdateMode>('auto');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setSource(preferences.updateSource);
    setMode(preferences.updateMode);
  }, [preferences]);
  const changeMode = (next: UpdateMode): void => {
    if (next === mode) return;
    setMode(next);
    void run('settings', 'preferences', 'set', { updateMode: next }).catch(
      (error: unknown) => {
        notifyError(
          error instanceof Error ? error.message : String(error),
          'updates',
        );
      },
    );
  };
  const changeSource = (next: UpdateSource): void => {
    if (next === source || busy) return;
    setSource(next);
    setBusy(true);
    void (async () => {
      try {
        await run('settings', 'preferences', 'set', { updateSource: next });
        await run('settings', 'updates', 'check');
      } catch (error) {
        notifyError(
          error instanceof Error ? error.message : String(error),
          'updates',
        );
      } finally {
        setBusy(false);
      }
    })();
  };
  const progress =
    status.total > 0
      ? `${Math.round((status.received / status.total) * 100)}%`
      : '';
  return (
    <Panel>
      <Section title="更新方式">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            active={mode === 'auto'}
            disabled={busy}
            onClick={() => changeMode('auto')}
          >
            自动更新
          </Button>
          <Button
            active={mode === 'manual'}
            disabled={busy}
            onClick={() => changeMode('manual')}
          >
            手动更新
          </Button>
          <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
            启动时后台检查并下载新版。运行中每小时检查，发现新版时提示
          </span>
        </div>
      </Section>
      <Section title="更新源">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            active={source === 'cos'}
            disabled={busy}
            onClick={() => changeSource('cos')}
          >
            腾讯云 COS
          </Button>
          <Button
            active={source === 'github'}
            disabled={busy}
            onClick={() => changeSource('github')}
          >
            GitHub Releases
          </Button>
          <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
            默认 COS 镜像，海外网络可切 GitHub
          </span>
        </div>
      </Section>
      <Row label="当前版本" value={status.current} />
      <Row label="最新版本" value={status.latest ?? ''} />
      <Row
        label="状态"
        value={`${PHASE_LABELS[status.phase] ?? status.phase}${
          status.phase === 'downloading' && progress ? ` · ${progress}` : ''
        }`}
      />
      {status.message && (
        <p className="text-[12px] text-zinc-500 dark:text-zinc-400">
          {status.message}
        </p>
      )}
      {status.file && <Row label="安装包" value={status.file} monospace />}
      <div className="flex items-center justify-end gap-3">
        {status.phase === 'downloading' && !silentUpdate && (
          <button
            type="button"
            className="text-[12px] text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            onClick={() => void run('settings', 'updates', 'cancel')}
          >
            取消下载
          </button>
        )}
        {(status.phase === 'current' || status.phase === 'available') && (
          <button
            type="button"
            className="text-[12px] text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            onClick={() => void run('settings', 'updates', 'check')}
          >
            重新检查
          </button>
        )}
        {status.phase === 'checking' ? (
          <Button disabled>检查中…</Button>
        ) : status.phase === 'downloading' ? (
          <Button disabled>{`下载中 ${progress}`.trim()}</Button>
        ) : status.phase === 'installing' ? (
          <Button disabled>正在重启安装</Button>
        ) : status.phase === 'ready' ? (
          silentUpdate ? (
            <Button onClick={() => void run('settings', 'updates', 'install')}>
              重启并安装
            </Button>
          ) : (
            <Button
              disabled={!status.file}
              onClick={() => void run('settings', 'updates', 'open')}
            >
              打开安装包
            </Button>
          )
        ) : status.phase === 'available' ? (
          <Button onClick={() => void run('settings', 'updates', 'download')}>
            下载更新
          </Button>
        ) : (
          <Button onClick={() => void run('settings', 'updates', 'check')}>
            检查更新
          </Button>
        )}
      </div>
      {status.phase === 'ready' && silentUpdate && (
        <p className="text-right text-[12px] text-zinc-500 dark:text-zinc-400">
          退出应用时也会自动安装
        </p>
      )}
    </Panel>
  );
}

const CONTENT: Record<string, () => ReactNode> = {
  appearance: () => <AppearanceCard />,
  account: () => <AccountCard />,
  storage: () => <StorageCard />,
  workspaces: () => <WorkspacesCard />,
  sessions: () => <SessionsCard />,
  models: () => <ModelsCard />,
  skills: () => <SkillsCard />,
  grants: () => <GrantsCard />,
  resources: () => <ResourcesCard />,
  updates: () => <UpdatesCard />,
  preferences: () => <PreferencesCard />,
  extensions: () => <ExtensionsCard />,
};

function useSettingsPages(): SettingsPage[] {
  const [pages, setPages] = useState<SettingsPage[]>([]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cleanup: (() => void) | undefined;
    const bind = (): void => {
      if (disposed) return;
      const bridge = window.workStudio;
      if (!bridge) {
        timer = setTimeout(bind, 50);
        return;
      }
      const off = bridge.onUpdate((update: DomainUpdate) => {
        if (update.domain !== 'settings' || update.resource !== 'pages') return;
        if (update.type === 'snapshot') setPages(update.data as SettingsPage[]);
      });
      void bridge
        .subscribe('settings', 'pages')
        .then((value) => setPages((value as SettingsPage[]) ?? []));
      cleanup = () => {
        off();
        bridge.unsubscribe('settings', 'pages');
      };
    };
    bind();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      cleanup?.();
    };
  }, []);
  return pages;
}

function Card({
  page,
  open,
  hidden,
  onToggle,
}: {
  page: SettingsPage;
  open: boolean;
  hidden: boolean;
  onToggle: (next: boolean) => void;
}) {
  const Icon = ICONS[page.icon] ?? Settings;
  const content = CONTENT[page.id];
  return (
    <section
      id={`settings-card-${page.id}`}
      data-testid="settings-card"
      data-page={page.id}
      data-open={open ? 'true' : 'false'}
      hidden={hidden}
      className="mb-3 scroll-mt-28 rounded-xl border border-zinc-200 bg-white dark:border-[#2c3039] dark:bg-[#141618]"
    >
      <button
        type="button"
        onClick={() => onToggle(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-3 px-4 py-3 text-left"
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-600 dark:bg-[#222629] dark:text-zinc-300">
          <Icon className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
            {page.label}
          </span>
          <span className="mt-0.5 block truncate text-[12px] text-zinc-500 dark:text-zinc-400">
            {page.desc}
          </span>
        </span>
        <ChevronRight
          className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform dark:text-zinc-500 ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>
      {open && content && (
        <div className="border-t border-zinc-200 dark:border-[#2c3039]">
          {content()}
        </div>
      )}
    </section>
  );
}

/** 地址里的卡片：work://studio/settings/<card>。 */
function cardFromUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'work:' || url.hostname !== 'studio') return '';
    const parts = url.pathname.split('/').filter(Boolean);
    return parts[0] === 'settings' && parts[1] ? parts[1] : '';
  } catch {
    return '';
  }
}

function cardFromAddress(): string {
  return cardFromUrl(location.href);
}

/** 地址由主进程视图投影持有；页面只上报当前卡片，不直接改 document URL。 */
function publishCard(card: string, label?: string): void {
  const url = card
    ? `work://studio/settings/${encodeURIComponent(card)}`
    : 'work://studio/settings';
  const wsId = window.workStudio?.workspaceId;
  if (!wsId) return;
  void command('shell', `${wsId}/views`, 'address', {
    url,
    title: settingsTitle(card ? (label ?? card) : undefined),
  }).catch(() => undefined);
}

function SettingsHome() {
  const pages = useSettingsPages();
  const [openCard, setOpenCard] = useState(cardFromAddress);
  const [query, setQuery] = useState('');
  const selectedCard = useRef(openCard);
  const visible = useMemo(
    () => pages.filter((page) => !page.internal),
    [pages],
  );
  const matching = useMemo(() => {
    const words = query.normalize('NFKC').toLowerCase().match(/\S+/g) ?? [];
    return new Set(
      visible
        .filter((page) => {
          const text = `${page.label} ${page.desc} ${page.keywords ?? ''}`
            .normalize('NFKC')
            .toLowerCase();
          return words.every((word) => text.includes(word));
        })
        .map((page) => page.id),
    );
  }, [query, visible]);

  // document URL 不承担卡片路由（custom scheme 的 replaceState 会触发
  // Chromium bad IPC）；以 shell/views 的 active.url 为准，支持重载后恢复。
  useEffect(() => {
    const bridge = window.workStudio;
    if (!bridge) return;
    const wsId = bridge.workspaceId;
    if (!wsId) return;
    const views = `${wsId}/views`;
    let disposed = false;
    const apply = (value: unknown): void => {
      if (disposed || !Array.isArray(value)) return;
      const active = value.find(
        (item): item is { active?: boolean; url?: string } =>
          typeof item === 'object' &&
          item !== null &&
          (item as { active?: unknown }).active === true,
      );
      if (typeof active?.url !== 'string') return;
      if (!active.url.startsWith('work://studio/settings')) return;
      const card = cardFromUrl(active.url);
      if (card === 'plugins') return;
      if (card !== selectedCard.current) {
        selectedCard.current = card;
        setQuery('');
        setOpenCard(card);
      }
    };
    const off = bridge.onUpdate((update) => {
      if (
        update.domain === 'shell' &&
        update.resource === views &&
        update.type === 'snapshot'
      ) {
        apply(update.data);
      }
    });
    void bridge.subscribe('shell', views).then(apply);
    return () => {
      disposed = true;
      off();
      bridge.unsubscribe('shell', views);
    };
  }, []);

  // 从地址进入时展开对应卡片并滚到可见处。
  useEffect(() => {
    if (!openCard) return;
    document
      .getElementById(`settings-card-${openCard}`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [openCard, visible.length]);

  const toggle = (card: string, next: boolean): void => {
    const value = next ? card : '';
    selectedCard.current = value;
    setOpenCard(value);
    publishCard(value, pages.find((page) => page.id === value)?.label);
  };

  return (
    <div className="h-screen overflow-y-auto bg-zinc-100 text-zinc-900 dark:bg-[#1a1c1d] dark:text-zinc-100">
      <ToastHost />
      <div className="mx-auto max-w-[980px] px-4 pb-8 sm:px-6">
        <div className="sticky top-0 z-10 bg-zinc-100 pt-5 pb-4 dark:bg-[#1a1c1d]">
          <h1 className="text-[18px] font-semibold">设置</h1>
          <div className="relative mt-3">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-zinc-500 dark:text-zinc-400"
            />
            <input
              type="search"
              aria-label="搜索设置"
              placeholder="搜索设置，例如工作区、模型、授权"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="w-full rounded-lg border border-zinc-300 bg-white py-2 pr-3 pl-9 text-[13px] outline-none focus:border-[#4F6BED] focus:ring-1 focus:ring-[#4F6BED] dark:border-[#333536] dark:bg-[#141618]"
            />
          </div>
        </div>
        <div>
          {visible.map((page) => (
            <Card
              key={page.id}
              page={page}
              open={openCard === page.id}
              hidden={!matching.has(page.id)}
              onToggle={(next) => toggle(page.id, next)}
            />
          ))}
          {query.trim() && matching.size === 0 && (
            <p
              role="status"
              className="text-[13px] text-zinc-600 dark:text-zinc-300"
            >
              没有找到匹配的设置，试试其他关键词。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function PluginsHome() {
  return (
    <main className="h-screen overflow-y-auto bg-zinc-100 text-zinc-900 dark:bg-[#1a1c1d] dark:text-zinc-100">
      <ToastHost />
      <div className="mx-auto max-w-[980px] px-4 pt-5 pb-8 sm:px-6">
        <h1 className="mb-4 text-[18px] font-semibold">插件</h1>
        <section
          aria-label="插件管理"
          className="rounded-xl border border-zinc-200 bg-white p-2 dark:border-[#2c3039] dark:bg-[#141618]"
        >
          <PluginRegistryView />
        </section>
      </div>
    </main>
  );
}

startRendererProfile('settings');
createRoot(document.getElementById('root')!).render(
  cardFromAddress() === 'plugins' ? <PluginsHome /> : <SettingsHome />,
);
