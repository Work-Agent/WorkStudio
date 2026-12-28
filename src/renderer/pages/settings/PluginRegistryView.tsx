/**
 * PluginRegistryView —— 插件注册表（App 级）。
 *
 * 与 workspace 资源森林完全分开：已安装 / 可安装、安装卸载、任务进度都在这里。
 */
import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import type {
  PluginRegistryEntry,
  PluginRegistrySnapshot,
} from '@work-studio/sdk';
import { isPluginManagementPage } from '../../../shared/pages.ts';
import { command, useResource, workStudio } from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import { PluginIcon } from '../../shared/PluginIcon.tsx';
import { useViews } from '../shell/domains/views.ts';

const INITIAL: PluginRegistrySnapshot = {
  revision: 0,
  installed: [],
  available: [],
  catalog: { source: 'cos', fetchedAt: null, stale: false },
  task: null,
};

const STAGE_LABEL: Record<string, string> = {
  ready: '运行中',
  installed: '已安装',
  error: '加载失败',
  broken: '包损坏',
};

const PERMISSION_LABEL: Record<string, string> = {
  ai: 'AI 模型调用',
  sessions: '会话读取',
};

const PERMISSION_DEFAULT_DESC: Record<string, string> = {
  ai: '允许调用宿主已登录的 AI 模型。',
  sessions: '允许读取工作区会话记录。',
};

const BUTTON =
  'cursor-pointer whitespace-nowrap rounded-md border border-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-600 transition-colors hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#303436] dark:text-zinc-300 dark:hover:bg-[#23272a]';

const PRIMARY =
  'cursor-pointer whitespace-nowrap rounded-md border border-[#4F6BED] bg-[#4F6BED] px-1.5 py-0.5 text-[11px] text-white transition-colors hover:bg-[#3D56E0] disabled:cursor-not-allowed disabled:opacity-40';

function ago(value: number | null): string {
  if (!value) return '尚未加载';
  const diff = Math.max(0, Date.now() - value);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function isRestore(entry: PluginRegistryEntry): boolean {
  return entry.builtin === true && entry.state === 'available';
}

export function PluginRegistryView() {
  const state = useResource<PluginRegistrySnapshot>(
    'plugin',
    'registry',
    INITIAL,
  );
  const [source, setSource] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const task = state.task;
  const running = task?.status === 'running';
  const locked = busy || running;
  const updateCount = state.available.filter(
    (entry) => entry.state === 'update',
  ).length;
  const active = useViews().some(
    (view) => view.active && isPluginManagementPage(view.url),
  );

  const pendingOpen = useRef<string | null>(null);
  useEffect(() => {
    if (!active) pendingOpen.current = null;
    if (active) {
      void command('plugin', 'registry', 'refresh').catch(() => undefined);
    }
  }, [active]);

  const act = async (action: () => Promise<unknown>): Promise<void> => {
    try {
      setError('');
      setBusy(true);
      await action();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      notifyError(message, 'plugin');
    } finally {
      setBusy(false);
    }
  };

  const run = (action: string, input?: unknown): Promise<unknown> =>
    command('plugin', 'registry', action, input);

  // 装成功不留「安装完成 x/x」的卡片：结果已经在已安装列表里。
  // 失败 / 取消保留，那才是用户唯一线索。
  useEffect(() => {
    if (!task || task.status !== 'ready') return;
    const timer = setTimeout(() => {
      void run('clearTask').catch(() => undefined);
    }, 2000);
    return () => clearTimeout(timer);
  }, [task?.id, task?.status]);

  const install = (entry: PluginRegistryEntry): Promise<unknown> =>
    run(isRestore(entry) ? 'restore' : 'install', { id: entry.id });

  const remove = (entry: PluginRegistryEntry): Promise<void> =>
    act(async () => {
      if (!window.confirm(`卸载「${entry.name}」？`)) return;
      await run('remove', { id: entry.id });
    });

  const reload = (entry: PluginRegistryEntry): Promise<void> =>
    act(() => run('reload', { id: entry.id }));

  const setPermission = (
    entry: PluginRegistryEntry,
    permission: string,
    granted: boolean,
  ): Promise<void> =>
    act(() => run('setPermission', { id: entry.id, permission, granted }));

  const open = (entry: PluginRegistryEntry): Promise<void> =>
    act(() => run('open', { id: entry.id }));

  const openAvailable = (entry: PluginRegistryEntry): Promise<void> =>
    act(async () => {
      if (
        entry.state === 'available' &&
        !window.confirm(
          `${isRestore(entry) ? '恢复' : '安装'}「${entry.name}」并打开插件主页？`,
        )
      ) {
        return;
      }
      pendingOpen.current = entry.id;
      await install(entry);
      // 安装期间离开了管理中心，就保留用户新选的标签。
      if (pendingOpen.current !== entry.id) return;
      pendingOpen.current = null;
      await run('open', { id: entry.id });
    });

  // 切换渠道后要等网络刷新完成才回快照；先按目标渠道渲染，避免点了像没反应。
  const [pendingSource, setPendingSource] = useState<'cos' | 'github' | null>(
    null,
  );
  const catalogSource = pendingSource ?? state.catalog.source ?? 'cos';
  useEffect(() => {
    if (pendingSource && state.catalog.source === pendingSource) {
      setPendingSource(null);
    }
  }, [pendingSource, state.catalog.source]);

  const changeSource = (next: 'cos' | 'github'): Promise<void> => {
    if (catalogSource === next) return Promise.resolve();
    setPendingSource(next);
    return act(async () => {
      try {
        await run('setSource', { source: next });
      } catch (cause) {
        setPendingSource(null);
        throw cause;
      }
    });
  };

  const installManual = (): Promise<void> =>
    act(async () => {
      await run('installSource', { source });
      setSource('');
    });

  const pickFile = (): Promise<void> =>
    act(async () => {
      const picked = await command<string | null>(
        'shell',
        'native',
        'pickFile',
        { extensions: 'zip' },
      );
      if (picked) setSource(picked);
    });

  const pickDirectory = (): Promise<void> =>
    act(async () => {
      const picked = await command<string | null>(
        'shell',
        'native',
        'pickDirectory',
      );
      if (picked) setSource(picked);
    });

  // 系统选择框无法同时选文件和目录（Windows 限制），用一个按钮弹菜单承载两种入口。
  useEffect(() => {
    if (!pickerOpen) return;
    const close = (event: PointerEvent) => {
      if (pickerRef.current?.contains(event.target as Node)) return;
      setPickerOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [pickerOpen]);

  // 拖入 zip 或解压后的目录直接安装；路径必须从拖拽的 File 上取，浏览器不暴露它。
  const dropFiles = (files: FileList): void => {
    const file = files[0];
    if (!file) return;
    const path = workStudio()?.localPathOf(file) ?? '';
    if (!path) {
      notifyError('无法读取拖入文件的本地路径', 'plugin');
      return;
    }
    setManualOpen(true);
    setSource(path);
    void act(() => run('installSource', { source: path }));
  };

  const progress =
    task && task.total
      ? Math.min(100, Math.round((task.received / task.total) * 100))
      : null;

  return (
    <div
      data-testid="plugin-registry"
      onDragOver={(event) => {
        if (locked || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
          return;
        }
        setDragOver(false);
      }}
      onDrop={(event) => {
        if (locked || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDragOver(false);
        dropFiles(event.dataTransfer.files);
      }}
      className={`flex flex-col gap-2 px-1 pb-2 text-[12px] ${
        dragOver ? 'rounded-lg ring-1 ring-[#4F6BED]/60' : ''
      }`}
    >
      <div className="flex flex-wrap items-center gap-1 px-1 pt-1">
        <span
          className="min-w-0 flex-1 truncate text-[11px] text-zinc-500 dark:text-zinc-400"
          title={
            state.catalog.fetchedAt
              ? '插件目录来自注册表'
              : '插件目录来自注册表，点右侧「刷新」同步'
          }
        >
          {state.catalog.fetchedAt
            ? `${ago(state.catalog.fetchedAt)}更新`
            : '插件目录未加载'}
          {state.catalog.stale ? ' · 离线缓存' : ''}
        </span>
        {/* 目录来源：单个按钮显示当前渠道，点击在 COS 镜像与 GitHub 之间切换。 */}
        <button
          type="button"
          data-testid="plugin-registry-source-toggle"
          disabled={locked}
          title={`目录来源：${
            catalogSource === 'cos' ? '腾讯云 COS 镜像' : 'GitHub raw'
          }，点击切换到${catalogSource === 'cos' ? ' GitHub' : ' COS 镜像'}`}
          onClick={() =>
            void changeSource(catalogSource === 'cos' ? 'github' : 'cos')
          }
          className={`${BUTTON} h-6 shrink-0`}
        >
          {catalogSource === 'cos' ? 'COS' : 'GitHub'}
        </button>
        <button
          type="button"
          data-testid="plugin-registry-manual-toggle"
          aria-expanded={manualOpen}
          title={manualOpen ? '收起手动安装' : '手动安装'}
          onClick={() => {
            setManualOpen((open) => !open);
            setPickerOpen(false);
          }}
          className={`${BUTTON} inline-flex h-6 items-center gap-1`}
        >
          <Plus
            aria-hidden
            className={`h-3.5 w-3.5 transition-transform ${manualOpen ? 'rotate-45' : ''}`}
          />
          手动安装
        </button>
        <button
          type="button"
          disabled={locked}
          onClick={() => void act(() => run('refresh'))}
          className={`${BUTTON} h-6`}
        >
          刷新
        </button>
      </div>
      {!state.catalog.fetchedAt && state.catalog.error && (
        <p className="px-1 text-[11px] text-amber-600 dark:text-amber-400">
          {state.catalog.error}
        </p>
      )}

      {updateCount > 0 && (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-[#4F6BED]/10 px-2 py-1.5">
          <span className="font-medium text-[#3652ca] dark:text-[#a9b7ff]">
            {updateCount} 个插件可更新
          </span>
          <button
            type="button"
            className={`${PRIMARY} h-6`}
            disabled={locked}
            onClick={() => void act(() => run('updateAll'))}
          >
            全部更新
          </button>
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="whitespace-pre-line break-words px-1 text-[11px] text-red-500"
        >
          {error}
        </p>
      )}

      {manualOpen && (
        <div
          data-testid="plugin-registry-manual"
          className="rounded-lg border border-zinc-200 p-2 dark:border-[#2c3039]"
        >
          <input
            value={source}
            onChange={(event) => setSource(event.target.value)}
            placeholder="URL / zip / 目录"
            className="w-full rounded border border-zinc-200 bg-white px-2 py-1 text-[11px] dark:border-[#303436] dark:bg-[#1c1e1f]"
          />
          <div className="mt-1 flex items-center gap-1">
            <button
              type="button"
              disabled={locked || !source.trim()}
              className={BUTTON}
              onClick={() => void installManual()}
            >
              安装
            </button>
            <div ref={pickerRef} className="relative ml-auto">
              <button
                type="button"
                disabled={locked}
                aria-expanded={pickerOpen}
                className={BUTTON}
                onClick={() => setPickerOpen((open) => !open)}
              >
                zip / 目录
              </button>
              {pickerOpen && (
                <div className="absolute right-0 top-full z-10 mt-1 flex w-28 flex-col overflow-hidden rounded-md border border-zinc-200 bg-white py-0.5 shadow-lg dark:border-[#303436] dark:bg-[#1c1e1f]">
                  <button
                    type="button"
                    className="cursor-pointer px-2 py-1 text-left text-[11px] text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-[#23272a]"
                    onClick={() => {
                      setPickerOpen(false);
                      void pickFile();
                    }}
                  >
                    选择 zip 包
                  </button>
                  <button
                    type="button"
                    className="cursor-pointer px-2 py-1 text-left text-[11px] text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-[#23272a]"
                    onClick={() => {
                      setPickerOpen(false);
                      void pickDirectory();
                    }}
                  >
                    选择文件夹
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {task && (
        <div className="rounded-lg border border-zinc-200 p-2 dark:border-[#2c3039]">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{task.label}</div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {task.message}
                {task.total ? ` · ${task.received}/${task.total}` : ''}
              </div>
            </div>
            {task.status === 'running' &&
              task.phase !== 'commit' &&
              task.phase !== 'activate' && (
                <button
                  type="button"
                  className={BUTTON}
                  onClick={() => void act(() => run('cancel'))}
                >
                  取消
                </button>
              )}
            {task.status !== 'running' && (
              <button
                type="button"
                className={BUTTON}
                onClick={() => void act(() => run('clearTask'))}
              >
                关闭
              </button>
            )}
          </div>
          {task.status === 'running' && (
            <div className="mt-2 h-1.5 overflow-hidden rounded bg-zinc-100 dark:bg-[#23272a]">
              <div
                className="h-full bg-[#4F6BED] transition-[width]"
                style={{
                  width: progress === null ? '100%' : `${progress}%`,
                  opacity: progress === null ? 0.25 : 1,
                }}
              />
            </div>
          )}
          {task.error && (
            <div className="mt-1 text-[11px] text-red-500">{task.error}</div>
          )}
        </div>
      )}

      <section>
        <h3 className="mb-1 px-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
          已安装 · {state.installed.length}
        </h3>
        <div className="space-y-1">
          {state.installed.map((entry) => {
            return (
              <div
                key={entry.id}
                data-testid="plugin-registry-installed"
                data-plugin-id={entry.id}
                title="打开插件设置"
                onClick={() => void open(entry)}
                className="cursor-pointer rounded-lg border border-zinc-200 px-2 py-1.5 transition-colors hover:border-[#4F6BED]/60 dark:border-[#2c3039]"
              >
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-zinc-100 text-zinc-500 dark:bg-[#23272a] dark:text-zinc-400">
                    <PluginIcon entry={entry} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {entry.name}
                      </span>
                      {entry.builtin && (
                        <span className="shrink-0 rounded bg-indigo-50 px-1 text-[10px] text-indigo-500 dark:bg-indigo-500/10 dark:text-indigo-400">
                          内置
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 truncate font-mono text-[10px] text-zinc-400">
                      <span className="truncate">
                        v{entry.version} · {entry.id}
                      </span>
                      <span className="shrink-0 font-sans">
                        {STAGE_LABEL[entry.stage ?? ''] ?? entry.stage ?? ''}
                      </span>
                    </div>
                    {entry.error && (
                      <div className="mt-0.5 text-[11px] text-red-500">
                        {entry.error}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <button
                      type="button"
                      disabled={locked}
                      className={BUTTON}
                      onClick={(event) => {
                        event.stopPropagation();
                        void reload(entry);
                      }}
                    >
                      重载
                    </button>
                    {!entry.builtin && (
                      <button
                        type="button"
                        disabled={locked}
                        className={BUTTON}
                        onClick={(event) => {
                          event.stopPropagation();
                          void remove(entry);
                        }}
                      >
                        卸载
                      </button>
                    )}
                  </div>
                </div>
                {entry.permissions && entry.permissions.length > 0 && (
                  <div
                    className="mt-2 border-t border-zinc-100 pt-1.5 dark:border-[#262a33]"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <div className="mb-1.5 text-[11px] font-semibold text-[#4F6BED] dark:text-indigo-400">
                      权限 / 隐私
                    </div>
                    <div className="space-y-2">
                      {entry.permissions.map((permission) => (
                        <div
                          key={permission.type}
                          className="flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0 flex-1 text-[11px] leading-4 text-zinc-500 dark:text-zinc-400">
                            <span className="font-medium text-zinc-600 dark:text-zinc-300">
                              {PERMISSION_LABEL[permission.type] ??
                                permission.type}
                            </span>
                            <span>
                              {' · '}
                              {permission.desc ||
                                PERMISSION_DEFAULT_DESC[permission.type] ||
                                ''}
                            </span>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={permission.granted}
                            aria-label={`${
                              PERMISSION_LABEL[permission.type] ??
                              permission.type
                            }权限`}
                            disabled={locked}
                            data-testid={`plugin-permission-${entry.id}-${permission.type}`}
                            title={
                              permission.granted
                                ? '点击关闭该权限'
                                : '点击开启该权限'
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              void setPermission(
                                entry,
                                permission.type,
                                !permission.granted,
                              );
                            }}
                            className="-m-1 inline-flex shrink-0 cursor-pointer items-center rounded-full p-1 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <span
                              className={`inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                                permission.granted
                                  ? 'bg-[#4F6BED]'
                                  : 'bg-zinc-300 dark:bg-[#3a3f42]'
                              }`}
                            >
                              <span
                                className={`inline-block h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
                                  permission.granted
                                    ? 'translate-x-[22px]'
                                    : 'translate-x-0.5'
                                }`}
                              />
                            </span>
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {state.installed.length === 0 && (
            <p className="px-1 text-[11px] text-zinc-400">暂无已安装插件</p>
          )}
        </div>
      </section>

      <section>
        <h3 className="mb-1 px-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
          可安装与更新 · {state.available.length}
        </h3>
        <div className="space-y-1">
          {state.available.map((entry) => {
            return (
              <div
                key={entry.id}
                data-testid="plugin-registry-available"
                data-plugin-id={entry.id}
                title={isRestore(entry) ? '恢复内置插件' : '安装并打开插件主页'}
                onClick={() => void openAvailable(entry)}
                className="cursor-pointer rounded-lg border border-zinc-200 px-2 py-1.5 transition-colors hover:border-[#4F6BED]/60 dark:border-[#2c3039]"
              >
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-zinc-100 text-zinc-500 dark:bg-[#23272a] dark:text-zinc-400">
                    <PluginIcon entry={entry} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{entry.name}</span>
                      <span className="font-mono text-[10px] text-zinc-400">
                        v{entry.version}
                      </span>
                      {entry.state === 'update' && (
                        <span className="rounded bg-amber-50 px-1 text-[10px] text-amber-600 dark:bg-amber-500/10 dark:text-amber-400">
                          可更新
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                      {entry.description}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={locked}
                    className={PRIMARY}
                    onClick={(event) => {
                      event.stopPropagation();
                      void act(() => install(entry));
                    }}
                  >
                    {isRestore(entry)
                      ? '恢复'
                      : entry.state === 'update'
                        ? '更新'
                        : '安装'}
                  </button>
                </div>
              </div>
            );
          })}
          {state.available.length === 0 && (
            <p className="px-1 text-[11px] text-zinc-400">目录为空</p>
          )}
        </div>
      </section>
    </div>
  );
}
