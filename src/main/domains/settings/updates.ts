/**
 * 应用更新：按用户选择的来源检查 / 下载 / 安装。
 *
 * 安装版统一走 electron-updater 静默替换（macOS / Windows 直接替换，Linux 仅以
 * AppImage 运行时支持；其余情况回退到 HTTP 下载 + 打开安装包）：
 * - github：GitHub Releases，用内置 provider 读 latest*.yml。
 * - cos：腾讯云 COS 镜像，读 latest.json 定位 <tag> 目录，再用 generic provider
 *   读同目录的 latest*.yml 与安装包。
 *
 * 开发模式（未打包）走 HTTP 管线，便于调试。仓库公开：两条链路都匿名访问；
 * HTTP 链路统一走默认 session 的 fetch 以复用用户代理设置。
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
  proxyConfig,
  proxyKey,
  readUserPreferences,
  type UpdateSource,
} from '../../platform/preferences.ts';
import { createLog } from '../../log.ts';
import { readAppFlavor } from '../../platform/profile.ts';

const log = createLog('updates');

const RELEASES_API =
  'https://api.github.com/repos/Work-Agent/WorkStudio/releases/latest';
/** 镜像布局：<base>/latest.json 与 <base>/<tag>/<安装包>；下载走全球加速域名。 */
const COS_BASE_URL =
  'https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data';

/**
 * 安装版具备静默更新能力：macOS / Windows 由 electron-updater 直接替换，
 * Linux 只有以 AppImage 运行时才能自更新（deb / rpm 没有升级入口）。
 *
 * 只能按构建档（wsFlavor=release）判断：Electron 44 起开发运行时
 * app.isPackaged 同样返回 true，不能再用来区分开发模式。
 */
const SILENT_CAPABLE =
  readAppFlavor(app.getAppPath()) === 'release' &&
  (process.platform !== 'linux' || Boolean(process.env.APPIMAGE));

export type Phase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'current'
  | 'downloading'
  | 'ready'
  | 'installing'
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
  /** 是否走 electron-updater 静默替换链路（开发模式与 Linux 非 AppImage 为 false）。 */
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
    return '拉取更新失败：更新源可能缺少 latest*.yml';
  }
  if (message.includes('401') || message.includes('403')) {
    return '更新源拒绝访问或限流，稍后再试';
  }
  if (
    message.includes('EPERM') ||
    message.includes('EACCES') ||
    message.includes('ERR_UPDATER')
  ) {
    return `无法应用更新（应用需安装在可写位置且为已签名安装版）：${message}`;
  }
  return message;
}

/** electron-updater 走 Electron net（默认 session），代理须经 session 注入。 */
let appliedProxy: string | null = null;
async function applySessionProxy(layout: StorageLayout): Promise<void> {
  const proxy = readUserPreferences(layout).proxy;
  const key = proxyKey(proxy);
  if (key === appliedProxy) return;
  try {
    await session.defaultSession.setProxy(proxyConfig(proxy));
    appliedProxy = key;
  } catch (error) {
    log.warn(
      `session proxy apply failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * HTTP 管线统一走默认 session 的 fetch：Node 原生 fetch 不读任何代理，
 * 大陆网络直连 GitHub 会极慢甚至超时；session fetch 经 applySessionProxy
 * 注入用户偏好代理（默认跟随系统），与静默链路行为一致。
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

/** feed 内挑出当前平台的更新包（mac zip / win exe / linux AppImage）。 */
function pickFeedAsset(
  info: UpdateInfo | null | undefined,
  source: UpdateSource,
): UpdateAsset | null {
  const expected = feedFileName();
  if (!expected) return null;
  const ext = expected.slice(expected.lastIndexOf('.'));
  const files = (info?.files ?? []).filter(
    (file) => typeof file.url === 'string',
  );
  const nameOf = (url: string): string => url.split('/').pop() ?? url;
  const chosen =
    files.find((file) => nameOf(file.url) === expected) ??
    files.find(
      (file) =>
        nameOf(file.url).endsWith(ext) &&
        nameOf(file.url).includes(artifactArch()),
    );
  if (!chosen) return null;
  return {
    source,
    name: nameOf(chosen.url),
    url: chosen.url,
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
  private updateTask: Promise<UpdateStatus> | null = null;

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
    if (this.status.phase === 'installing') {
      return Promise.resolve(this.current());
    }
    return SILENT_CAPABLE ? this.checkAuto() : this.checkHttp();
  }

  download(openInstaller = true): Promise<UpdateStatus> {
    return this.status.silent
      ? this.downloadAuto()
      : this.downloadHttp(openInstaller);
  }

  update(installationBlock: () => string | null): Promise<UpdateStatus> {
    if (this.updateTask) return this.updateTask;
    if (this.busy) return Promise.resolve(this.current());
    this.updateTask = this.applyUpdate(installationBlock).finally(() => {
      this.updateTask = null;
    });
    return this.updateTask;
  }

  private async applyUpdate(
    installationBlock: () => string | null,
  ): Promise<UpdateStatus> {
    let status = this.current();
    if (status.phase !== 'available' && status.phase !== 'ready') {
      status = await this.check();
    }
    if (status.phase === 'available') status = await this.download(false);
    return status.phase === 'ready'
      ? this.install(installationBlock())
      : status;
  }

  cancel(): UpdateStatus {
    if (this.status.silent) {
      // electron-updater 的下载不可中止；静默链路不展示取消入口。
      return this.current();
    }
    this.controller?.abort();
    if (this.status.phase === 'downloading') {
      this.patch({ phase: 'idle', message: '下载已取消' });
    }
    return this.current();
  }

  /** 应用更新：静默链路重启并替换；HTTP 管线打开安装包。 */
  async install(blockedBy: string | null = null): Promise<UpdateStatus> {
    if (this.status.phase !== 'ready') throw new Error('更新尚未下载完成');
    if (blockedBy) {
      this.patch({ message: blockedBy });
      return this.current();
    }
    if (this.status.silent) {
      const restoreReady = (error: unknown): void => {
        const message = error instanceof Error ? error.message : String(error);
        this.patch({
          phase: 'ready',
          message: `安装更新失败：${autoErrorMessage(message)}`,
        });
      };
      autoUpdater.once('error', restoreReady);
      this.patch({ phase: 'installing', message: null });
      log.info('quit and install update');
      try {
        autoUpdater.quitAndInstall(true, true);
      } catch (error) {
        autoUpdater.removeListener('error', restoreReady);
        restoreReady(error);
      }
    } else {
      await this.open();
    }
    return this.current();
  }

  /** 打开已下载的安装包（HTTP 管线）；静默链路由 install 负责。 */
  async open(): Promise<void> {
    const file = this.status.file;
    if (!file) return;
    const error = await shell.openPath(file);
    this.patch({ message: error ? `安装包已下载，打开失败：${error}` : null });
  }

  /**
   * 静默检查：按来源切换 feed 后查询；semver 比对落 available / current。
   */
  private async checkAuto(): Promise<UpdateStatus> {
    if (this.busy) return this.current();
    this.busy = true;
    const source = this.source();
    const previous = this.status;
    const sourceChanged = previous.source !== source;
    this.patch({
      phase: 'checking',
      silent: true,
      source,
      message: null,
      // 切换来源时清掉旧来源的版本与资产，避免失败后误报「有新版本」。
      ...(sourceChanged
        ? { latest: null, asset: null, received: 0, total: 0, file: null }
        : {}),
    });
    try {
      await applySessionProxy(this.layout);
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = true;
      await this.configureFeed(source);
      const result = await autoUpdater.checkForUpdates();
      const latest = result?.updateInfo.version ?? null;
      if (!latest) throw new Error('更新数据不完整（缺少版本号）');
      const asset = pickFeedAsset(result?.updateInfo, source);
      if (!asset) {
        throw new Error(
          `更新源里没有本平台的更新包（${feedFileName() ?? '未知平台'}）`,
        );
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
      log.warn(`update check failed (${source}): ${message}`);
      this.restoreAfterCheckFailure(previous, autoErrorMessage(message));
      throw error;
    } finally {
      this.busy = false;
    }
  }

  /**
   * 按来源切换 electron-updater 的 feed。
   *
   * COS 用 generic provider：镜像目录里同时有 latest*.yml 与安装包，
   * 客户端不需要自己下载再打开安装包。
   */
  private async configureFeed(source: UpdateSource): Promise<void> {
    if (source === 'cos') {
      const manifest = await this.fetchManifest();
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: `${COS_BASE_URL}/${encodeURIComponent(manifest.tag)}/`,
      });
      return;
    }
    autoUpdater.setFeedURL({
      provider: 'github',
      owner: 'Work-Agent',
      repo: 'WorkStudio',
    });
  }

  /** 静默下载：进度映射到状态；完成后更新器已就位，退出即替换。 */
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
      log.info('update downloaded, install on quit or via install');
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
      log.warn(`update download failed (silent): ${message}`);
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
    const previous = this.status;
    const sourceChanged = previous.source !== source;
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
      this.restoreAfterCheckFailure(
        previous,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private restoreAfterCheckFailure(
    previous: UpdateStatus,
    message: string,
  ): void {
    // 同一来源沿用上一次检查结论。已下载的安装包可跨来源切换保留。
    if (previous.source === this.status.source || previous.phase === 'ready') {
      this.patch({ ...previous, message });
      return;
    }
    this.patch({ phase: 'idle', message });
  }

  /** 下载本平台安装包；失败落 error 状态并抛错。 */
  private async downloadHttp(openInstaller: boolean): Promise<UpdateStatus> {
    if (this.busy || this.status.phase !== 'available') return this.current();
    this.busy = true;
    let part: string | null = null;
    try {
      const asset = await this.currentAsset();
      if (!asset) return this.current();
      this.controller = new AbortController();
      const target = join(this.layout.dataRoot, 'updates', asset.name);
      part = `${target}.part`;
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
      this.patch({
        phase: 'ready',
        received,
        total,
        file: target,
        message: null,
      });
      if (openInstaller) await this.open();
      return this.current();
    } catch (error) {
      // 失败或取消都清掉半成品，避免坏文件留在 updates 目录。
      if (part) await rm(part, { force: true });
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
  private async currentAsset(): Promise<UpdateAsset | null> {
    const source = this.source();
    const current = this.status.asset;
    if (current && current.source === source) return current;
    const resolved = await this.resolve(source);
    const hasUpdate = isNewer(resolved.version, this.status.current);
    this.patch({
      phase: hasUpdate ? 'available' : 'current',
      source,
      latest: resolved.version,
      asset: resolved.asset,
      received: 0,
      total: resolved.asset.size,
    });
    return hasUpdate ? resolved.asset : null;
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

  /** 读取 COS 清单；tag 决定 feed 目录与安装包目录。 */
  private async fetchManifest(): Promise<{
    version: string;
    tag: string;
    assets: Record<
      string,
      { name?: unknown; size?: unknown; sha256?: unknown }
    >;
  }> {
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
    const tag =
      typeof manifest.tag === 'string' && manifest.tag.trim()
        ? manifest.tag.trim()
        : version;
    return { version, tag, assets: manifest.assets ?? {} };
  }

  private async resolveCos(): Promise<ResolvedUpdate> {
    const manifest = await this.fetchManifest();
    const entry = manifest.assets[assetKey()];
    const name =
      entry && typeof entry.name === 'string' && entry.name.trim()
        ? entry.name
        : null;
    if (!name) throw new Error('镜像缺少当前平台安装包');
    return {
      version: manifest.version,
      asset: {
        source: 'cos',
        name,
        url: `${COS_BASE_URL}/${encodeURIComponent(manifest.tag)}/${encodeURIComponent(name)}`,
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

/** GitHub 手动下载用的安装包名（macOS 是 dmg）。 */
function assetSuffix(): string | null {
  switch (process.platform) {
    case 'darwin':
      return `WorkStudio-mac-${process.arch}.dmg`;
    case 'win32':
      return `WorkStudio-win-${process.arch}.exe`;
    case 'linux':
      return `WorkStudio-linux-${artifactArch()}.AppImage`;
    default:
      return null;
  }
}

/** electron-updater feed 里的产物名（macOS 是 zip，Squirrel 只认 zip）。 */
function feedFileName(): string | null {
  switch (process.platform) {
    case 'darwin':
      return `WorkStudio-mac-${process.arch}.zip`;
    case 'win32':
      return `WorkStudio-win-${process.arch}.exe`;
    case 'linux':
      return `WorkStudio-linux-${artifactArch()}.AppImage`;
    default:
      return null;
  }
}

/** electron-builder 的 ${arch} 在 Linux 上渲染为 x86_64，与 Node 的 x64 不同。 */
function artifactArch(): string {
  return process.platform === 'linux' && process.arch === 'x64'
    ? 'x86_64'
    : process.arch;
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
