/**
 * 应用更新：按用户选择的来源检查 / 下载 / 安装。
 *
 * 来源两种：
 * - github：GitHub Releases。macOS 已签名安装版（electron-updater / Squirrel.Mac）
 *   静默更新——读 GitHub feed（latest-mac.yml），下载本架构 zip，退出应用时自动
 *   静默替换，或点「重启并安装」立即替换；dev 模式与其他平台走 HTTP 管线。
 * - cos：腾讯云 COS 镜像——读 latest.json 清单，所有平台统一走 HTTP 下载，
 *   下载完成后交给系统打开安装包（不走 Squirrel 静默替换）。
 *
 * 仓库公开：两条链路都匿名访问；HTTP 链路统一走默认 session 的 fetch
 * 以复用用户代理设置。
 */

import { app, session, shell } from 'electron';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { autoUpdater } from 'electron-updater';
import type { UpdateInfo } from 'electron-updater';
import type { StorageLayout } from '../../platform/paths.ts';
import {
  readUserPreferences,
  type UpdateSource,
} from '../../platform/preferences.ts';
import { createLog } from '../../log.ts';

const log = createLog('updates');

const RELEASES_API =
  'https://api.github.com/repos/Work-Agent/WorkStudio/releases/latest';
/** 镜像布局：<base>/latest.json 与 <base>/<tag>/<安装包>。 */
const COS_BASE_URL = 'https://ai-1301618848.cos.ap-nanjing.myqcloud.com/data';

/** macOS 已签名安装版具备静默更新能力；是否启用还取决于更新源。 */
const SILENT_CAPABLE = process.platform === 'darwin' && app.isPackaged;

export type Phase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'current'
  | 'downloading'
  | 'ready'
  | 'error';

export interface UpdateAsset {
  /** 资产所属来源：GitHub 与 COS 均为公开读。 */
  source: UpdateSource;
  name: string;
  /** 资产来源（HTTP 管线为 API 端点 / COS 直链；静默链路为 feed 内文件名）。 */
  url: string;
  size: number;
  /** COS 清单提供的 sha256；GitHub 资产没有该字段，下载后跳过校验。 */
  sha256?: string;
}

export interface UpdateStatus {
  phase: Phase;
  /** 是否走静默替换链路（macOS 安装版且来源为 GitHub）。 */
  silent: boolean;
  source: UpdateSource;
  /** 当前安装版本（app.getVersion）。 */
  current: string;
  /** 最新发布版本号（如 0.3.2）。 */
  latest: string | null;
  /** 本平台对应的更新包资产。 */
  asset: UpdateAsset | null;
  received: number;
  total: number;
  /** HTTP 管线下载完成的安装包绝对路径（静默链路为 null）。 */
  file: string | null;
  message: string | null;
}

interface ReleaseInfo {
  tag_name?: unknown;
  assets?: Array<{
    name?: unknown;
    /** 资产的 API 端点（Accept: octet-stream 下载）。 */
    url?: unknown;
    size?: unknown;
  }>;
}

interface ResolvedUpdate {
  version: string;
  asset: UpdateAsset;
}

/** HTTP 错误转译。 */
function apiErrorMessage(status: number): string {
  if (status === 404) return '仓库或 Release 不存在';
  if (status === 403) return 'GitHub API 限流，稍后再试';
  return `更新检查失败：HTTP ${status}`;
}

/** 静默链路错误转译（electron-updater 错误消息较底层）。 */
function autoErrorMessage(message: string): string {
  if (message.includes('404') || message.includes('ENOTFOUND')) {
    return '拉取更新失败：Release 可能缺少 latest-mac.yml';
  }
  if (message.includes('401') || message.includes('403')) {
    return 'GitHub 拒绝访问或限流，稍后再试';
  }
  if (
    message.includes('EPERM') ||
    message.includes('EACCES') ||
    message.includes('ERR_UPDATER')
  ) {
    return `无法应用更新（应用需位于「应用程序」文件夹且已签名安装）：${message}`;
  }
  return message;
}

/** electron-updater 走 Electron net（默认 session），代理须经 session 注入。 */
let appliedProxy: string | null = null;
async function applySessionProxy(layout: StorageLayout): Promise<void> {
  const proxy = readUserPreferences(layout).proxy;
  if (proxy === appliedProxy) return;
  try {
    await session.defaultSession.setProxy(
      proxy ? { proxyRules: proxy } : { mode: 'system' },
    );
    appliedProxy = proxy;
  } catch (error) {
    log.warn(
      `session proxy apply failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * HTTP 管线统一走默认 session 的 fetch：Node 原生 fetch 不读任何代理，
 * 大陆网络直连 GitHub 会极慢甚至超时；session fetch 经 applySessionProxy
 * 注入用户偏好代理（未配置时跟随系统），与静默链路行为一致。
 */
async function sessionFetch(
  layout: StorageLayout,
  url: string,
  init: RequestInit,
): Promise<Response> {
  await applySessionProxy(layout);
  return (await session.defaultSession.fetch(
    url,
    init as Parameters<Electron.Session['fetch']>[1],
  )) as unknown as Response;
}

/** feed 内挑出当前架构的 zip 条目（产物名含 arch，见 electron-builder.yml）。 */
function pickMacAsset(info: UpdateInfo | null | undefined): UpdateAsset | null {
  const zips = (info?.files ?? []).filter(
    (file) =>
      typeof file.url === 'string' && file.url.toLowerCase().endsWith('.zip'),
  );
  const expected = `WorkStudio-mac-${process.arch}.zip`;
  const chosen =
    zips.find((file) => (file.url.split('/').pop() ?? '') === expected) ??
    zips.find((file) => file.url.includes(process.arch));
  if (!chosen) return null;
  const url = chosen.url;
  return {
    source: 'github',
    name: url.split('/').pop() ?? url,
    url,
    size: typeof chosen.size === 'number' ? chosen.size : 0,
  };
}

/** 流式计算安装包 sha256，用于校验镜像下载是否完整。 */
function sha256OfFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

export class UpdatesService {
  private readonly listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private busy = false;

  private status: UpdateStatus = {
    phase: 'idle',
    silent: SILENT_CAPABLE,
    source: 'github',
    current: app.getVersion(),
    latest: null,
    asset: null,
    received: 0,
    total: 0,
    file: null,
    message: null,
  };

  constructor(private readonly layout: StorageLayout) {}

  current(): UpdateStatus {
    return {
      ...this.status,
      asset: this.status.asset && { ...this.status.asset },
    };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  check(): Promise<UpdateStatus> {
    // 只有 GitHub 源支持 macOS 静默替换；COS 镜像一律走 HTTP 下载。
    return SILENT_CAPABLE && this.source() === 'github'
      ? this.checkAuto()
      : this.checkHttp();
  }

  download(): Promise<UpdateStatus> {
    return this.status.silent && this.source() === 'github'
      ? this.downloadAuto()
      : this.downloadHttp();
  }

  cancel(): UpdateStatus {
    if (this.status.silent) {
      // Squirrel 下载不可中止；mac 设置页不展示取消入口。
      return this.current();
    }
    this.controller?.abort();
    if (this.status.phase === 'downloading') {
      this.patch({ phase: 'idle', message: '下载已取消' });
    }
    return this.current();
  }

  /** 应用更新：静默链路重启并替换（Squirrel）；其他平台打开安装包。 */
  install(): UpdateStatus {
    if (this.status.silent) {
      // 未下载完成时调用 quitAndInstall 会让 Squirrel 拿到空缓存直接失败
      if (this.status.phase !== 'ready') throw new Error('更新尚未下载完成');
      log.info('quit and install mac update');
      autoUpdater.quitAndInstall();
      return this.current();
    }
    const file = this.status.file;
    if (file) void shell.openPath(file);
    return this.current();
  }

  /** 打开已下载的安装包（HTTP 管线）；静默链路由 install 负责。 */
  open(): void {
    if (this.status.file) void shell.openPath(this.status.file);
  }

  /**
   * 静默检查：session 代理就位后查 feed；semver 比对落 available / current。
   */
  private async checkAuto(): Promise<UpdateStatus> {
    if (this.busy) return this.current();
    this.busy = true;
    const previousPhase = this.status.phase;
    const sourceChanged = this.status.source !== 'github';
    this.patch({
      phase: 'checking',
      silent: true,
      source: 'github',
      message: null,
      // 从 COS 切回 GitHub 时清掉旧来源的版本与资产，避免失败后误报「有新版本」。
      ...(sourceChanged
        ? { latest: null, asset: null, received: 0, total: 0, file: null }
        : {}),
    });
    try {
      await applySessionProxy(this.layout);
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = true;
      const result = await autoUpdater.checkForUpdates();
      const latest = result?.updateInfo.version ?? null;
      if (!latest) throw new Error('更新数据不完整（缺少版本号）');
      const asset = pickMacAsset(result?.updateInfo);
      if (!asset) {
        throw new Error('Release 里没有本平台的更新包（WorkStudio-mac-*.zip）');
      }
      this.patch({
        phase: isNewer(latest, this.status.current) ? 'available' : 'current',
        latest,
        asset,
        file: null,
      });
      return this.current();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`mac update check failed: ${message}`);
      // 已下载就绪的更新不能被一次失败的复检降级，否则「重启并安装」入口消失
      this.patch({
        phase:
          previousPhase === 'ready'
            ? 'ready'
            : this.status.asset
              ? 'available'
              : 'idle',
        message: autoErrorMessage(message),
      });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  /** 静默下载：进度映射到状态；完成后 Squirrel 已就位，退出即替换。 */
  private async downloadAuto(): Promise<UpdateStatus> {
    if (this.busy) return this.current();
    if (this.status.phase !== 'available') throw new Error('请先检查更新');
    this.busy = true;
    try {
      await applySessionProxy(this.layout);
      const total = this.status.asset?.size ?? 0;
      this.patch({ phase: 'downloading', received: 0, total });
      const onProgress = (progress: {
        transferred: number;
        total: number;
      }): void => {
        this.patch({ received: progress.transferred, total: progress.total });
      };
      autoUpdater.on('download-progress', onProgress);
      try {
        await autoUpdater.downloadUpdate();
      } finally {
        autoUpdater.removeListener('download-progress', onProgress);
      }
      log.info('mac update downloaded, install on quit or via install');
      this.patch({
        phase: 'ready',
        total,
        received: total,
        message:
          '更新已就绪：退出应用时自动静默替换，或点「重启并安装」立即更新',
      });
      return this.current();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`mac update download failed: ${message}`);
      this.patch({ phase: 'error', message: autoErrorMessage(message) });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  /** HTTP 检查：按来源取最新版本与资产；失败回滚到检查前状态。 */
  private async checkHttp(): Promise<UpdateStatus> {
    if (this.busy) return this.current();
    this.busy = true;
    const source = this.source();
    const previousPhase = this.status.phase;
    const sourceChanged = this.status.source !== source;
    this.patch({
      phase: 'checking',
      silent: false,
      source,
      message: null,
      // 切换来源时清掉旧来源的版本与资产，避免失败后误报「有新版本」。
      ...(sourceChanged
        ? { latest: null, asset: null, received: 0, total: 0, file: null }
        : {}),
    });
    try {
      const resolved = await this.resolve(source);
      this.patch({
        phase: isNewer(resolved.version, this.status.current)
          ? 'available'
          : 'current',
        latest: resolved.version,
        asset: resolved.asset,
        received: 0,
        total: resolved.asset.size,
        file: null,
        message: null,
      });
      return this.current();
    } catch (error) {
      // 失败回滚到检查前的状态，避免状态卡在 checking（页面按钮禁用）；
      // 已下载就绪的更新保持 ready，防止入口消失
      this.patch({
        phase:
          previousPhase === 'ready'
            ? 'ready'
            : this.status.asset
              ? 'available'
              : 'idle',
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  /** 下载本平台安装包；失败落 error 状态并抛错。 */
  private async downloadHttp(): Promise<UpdateStatus> {
    if (this.busy) return this.current();
    const asset = await this.currentAsset();
    this.busy = true;
    this.controller = new AbortController();
    const target = join(this.layout.dataRoot, 'updates', asset.name);
    const part = `${target}.part`;
    try {
      await mkdir(join(this.layout.dataRoot, 'updates'), { recursive: true });
      await rm(part, { force: true });
      this.patch({ phase: 'downloading', received: 0, total: asset.size });
      const response = await sessionFetch(this.layout, asset.url, {
        headers: {
          'User-Agent': 'work-studio',
          Accept: 'application/octet-stream',
        },
        signal: AbortSignal.any([
          this.controller.signal,
          AbortSignal.timeout(30 * 60_000),
        ]),
      });
      if (!response.ok || !response.body) {
        throw new Error(
          asset.source === 'cos'
            ? mirrorErrorMessage(response.status)
            : apiErrorMessage(response.status),
        );
      }
      const total = Number(
        response.headers.get('content-length') ?? asset.size,
      );
      const file = createWriteStream(part);
      let received = 0;
      for await (const chunk of response.body) {
        received += chunk.byteLength;
        file.write(chunk);
        this.patch({ received, total });
      }
      await new Promise<void>((resolve, reject) =>
        file.end((error: Error | null) => (error ? reject(error) : resolve())),
      );
      // COS 清单带 sha256，落盘前校验，避免半截或损坏的安装包被当成更新。
      if (asset.sha256) {
        const digest = await sha256OfFile(part);
        if (digest !== asset.sha256) {
          throw new Error('安装包校验失败（sha256 不匹配），请重新下载');
        }
      }
      await rename(part, target);
      // AppImage 需要可执行位才能运行（下载落盘默认 0644）
      if (process.platform === 'linux') await chmod(target, 0o755);
      log.info(`update downloaded: ${target}`);
      this.patch({ phase: 'ready', received, total, file: target });
      // 下载完打开安装包（win 运行安装器 / linux 运行 AppImage / mac 挂载 dmg）
      void shell.openPath(target).then((openError) => {
        if (openError) {
          log.warn(`update auto open failed: ${openError}`);
          this.patch({
            message: `安装包已下载，自动打开失败：${openError}`,
          });
        }
      });
      return this.current();
    } catch (error) {
      // 失败或取消都清掉半成品，避免坏文件留在 updates 目录。
      await rm(part, { force: true });
      if (this.controller?.signal.aborted) {
        this.patch({ phase: 'idle', message: '下载已取消' });
        return this.current();
      }
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`update download failed: ${message}`);
      this.patch({ phase: 'error', message });
      throw error;
    } finally {
      this.controller = null;
      this.busy = false;
    }
  }

  private source(): UpdateSource {
    return readUserPreferences(this.layout).updateSource;
  }

  /** 下载前对齐来源：用户可能刚切换过更新源。 */
  private async currentAsset(): Promise<UpdateAsset> {
    const source = this.source();
    const current = this.status.asset;
    if (current && current.source === source) return current;
    const resolved = await this.resolve(source);
    this.patch({
      source,
      latest: resolved.version,
      asset: resolved.asset,
      received: 0,
      total: resolved.asset.size,
    });
    return resolved.asset;
  }

  private resolve(source: UpdateSource): Promise<ResolvedUpdate> {
    return source === 'cos' ? this.resolveCos() : this.resolveGitHub();
  }

  private async resolveGitHub(): Promise<ResolvedUpdate> {
    const response = await sessionFetch(this.layout, RELEASES_API, {
      headers: {
        'User-Agent': 'work-studio',
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(apiErrorMessage(response.status));
    const release = (await response.json()) as ReleaseInfo;
    const version =
      typeof release.tag_name === 'string' ? release.tag_name : null;
    if (!version) throw new Error('Release 数据不完整（缺少 tag）');
    const asset = this.pickAsset(release.assets ?? []);
    if (!asset) throw new Error('Release 里没有本平台的安装包');
    return { version, asset };
  }

  private async resolveCos(): Promise<ResolvedUpdate> {
    const response = await sessionFetch(
      this.layout,
      `${COS_BASE_URL}/latest.json?t=${Date.now()}`,
      {
        headers: {
          'User-Agent': 'work-studio',
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!response.ok) throw new Error(mirrorErrorMessage(response.status));
    const manifest = (await response.json()) as {
      version?: unknown;
      tag?: unknown;
      assets?: Record<
        string,
        { name?: unknown; size?: unknown; sha256?: unknown }
      >;
    };
    const version =
      typeof manifest.version === 'string' && manifest.version.trim()
        ? manifest.version.trim()
        : null;
    if (!version) throw new Error('镜像清单缺少 version');
    const dir =
      typeof manifest.tag === 'string' && manifest.tag.trim()
        ? manifest.tag.trim()
        : version;
    const entry = manifest.assets?.[assetKey()];
    const name =
      entry && typeof entry.name === 'string' && entry.name.trim()
        ? entry.name
        : null;
    if (!name) throw new Error('镜像缺少当前平台安装包');
    return {
      version,
      asset: {
        source: 'cos',
        name,
        url: `${COS_BASE_URL}/${encodeURIComponent(dir)}/${encodeURIComponent(name)}`,
        size: typeof entry?.size === 'number' ? entry.size : 0,
        sha256:
          typeof entry?.sha256 === 'string' && entry.sha256.trim()
            ? entry.sha256.trim()
            : undefined,
      },
    };
  }

  private pickAsset(
    assets: Array<{ name?: unknown; url?: unknown; size?: unknown }>,
  ): UpdateAsset | null {
    const suffix = assetSuffix();
    if (!suffix) return null;
    for (const raw of assets) {
      if (raw.name !== suffix || typeof raw.url !== 'string') continue;
      return {
        source: 'github',
        name: suffix,
        url: raw.url,
        size: typeof raw.size === 'number' ? raw.size : 0,
      };
    }
    return null;
  }

  private patch(patch: Partial<UpdateStatus>): void {
    this.status = { ...this.status, ...patch };
    for (const listener of this.listeners) listener();
  }
}

/** COS 对不存在或不可读的对象都返回 403；提示「尚未发布」更贴近用户预期。 */
function mirrorErrorMessage(status: number): string {
  return status === 403 || status === 404
    ? '镜像尚未发布更新，请改用 GitHub 或稍后重试'
    : `更新检查失败：镜像 HTTP ${status}`;
}

/** 镜像清单的资产键：<platform>-<arch>，与发布脚本一致。 */
function assetKey(): string {
  return `${process.platform}-${process.arch}`;
}

function assetSuffix(): string | null {
  switch (process.platform) {
    case 'darwin':
      return `WorkStudio-mac-${process.arch}.dmg`;
    case 'win32':
      return `WorkStudio-win-${process.arch}.exe`;
    case 'linux': {
      // electron-builder 的 ${arch} 在 Linux 上渲染为 x86_64（AppImage），
      // 与 Node 的 process.arch（x64）不同，需映射。
      const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
      return `WorkStudio-linux-${arch}.AppImage`;
    }
    default:
      return null;
  }
}

function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  return a[0] !== b[0]
    ? a[0] > b[0]
    : a[1] !== b[1]
      ? a[1] > b[1]
      : a[2] > b[2];
}

function parseVersion(text: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}
