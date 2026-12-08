/**
 * 插件目录：拉取独立注册表生成的 index.json。
 *
 * 应用只读 index；启动时只加载缓存，打开设置页或显式刷新时才联网。
 * 失败保留缓存并标记 stale，不阻塞已安装插件。
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createLog } from '../log.ts';
import {
  DEFAULT_PLUGIN_SOURCE,
  PLUGIN_CATALOG_SOURCES,
  catalogSourceOf,
  type PluginSource,
} from '../../shared/plugin-sources.ts';
import {
  readUserPreferences,
  writeUserPreferences,
} from '../platform/preferences.ts';
import { isReservedPluginId } from './manifest.ts';
import type { StorageLayout } from '../platform/paths.ts';
import type { PluginFetcher } from './network.ts';

const log = createLog('plugin-catalog');

export const DEFAULT_CATALOG_URL =
  PLUGIN_CATALOG_SOURCES[DEFAULT_PLUGIN_SOURCE];

/** 旧默认地址：启动时丢弃这些地址的缓存，改用当前渠道。 */
const LEGACY_DEFAULT_URLS = new Set([
  'https://cdn.jsdelivr.net/gh/Work-Agent/PluginRegistry@main/index.json',
  'https://api.github.com/repos/Work-Agent/PluginRegistry/contents/index.json',
]);

const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT = 15_000;

export interface CatalogEntry {
  id: string;
  name: string;
  /** 随宿主发布的插件（目录里 builtin: true）：随安装包分发，不提供安装入口。 */
  builtin?: boolean;
  description: string;
  version: string;
  source: string;
  sha256: string;
  repo?: string;
  icon?: string;
  /** 使用说明（Markdown 原文）地址；打开详情时按需拉取。 */
  readme?: string;
  category?: string;
  tags: string[];
  deprecated?: boolean;
}

export interface CatalogResult {
  entries: CatalogEntry[];
  /** 当前目录所属渠道；自定义地址沿用偏好里的渠道值。 */
  source: PluginSource;
  url: string;
  fetchedAt: number | null;
  stale: boolean;
  error?: string;
  warnings?: string[];
}

interface CatalogMeta {
  url: string;
  fetchedAt: number | null;
  etag: string | null;
  lastModified: string | null;
}

export class PluginCatalogService {
  private source: PluginSource = DEFAULT_PLUGIN_SOURCE;
  private url: string = DEFAULT_CATALOG_URL;
  private last: CatalogResult = {
    entries: [],
    source: DEFAULT_PLUGIN_SOURCE,
    url: this.url,
    fetchedAt: null,
    stale: false,
  };

  constructor(
    private readonly layout: StorageLayout,
    private readonly fetcher: PluginFetcher = (url, init) => fetch(url, init),
  ) {}

  /** 只读缓存，不联网；渠道取自偏好，自定义地址（测试 / 开发）沿用上次写入的 URL。 */
  async start(): Promise<void> {
    this.source = readUserPreferences(this.layout).pluginSource;
    const meta = await this.readMeta();
    const env = process.env['WS_PLUGIN_CATALOG_URL']?.trim();
    const customUrl =
      !env &&
      meta &&
      !LEGACY_DEFAULT_URLS.has(meta.url) &&
      catalogSourceOf(meta.url) === null
        ? meta.url
        : null;
    this.url = env || customUrl || PLUGIN_CATALOG_SOURCES[this.source];
    if (!meta || meta.url !== this.url || meta.fetchedAt === null) {
      // 渠道或地址变了：上一份缓存不属于当前渠道，直接丢弃。
      if (meta && meta.url !== this.url) await this.clearCache();
      this.last = {
        entries: [],
        source: this.source,
        url: this.url,
        fetchedAt: null,
        stale: false,
      };
      return;
    }
    const cached = await readFile(this.cacheFile(), 'utf-8').catch(() => null);
    const parsed = cached ? parseIndex(cached) : null;
    this.last = {
      entries: parsed?.entries ?? [],
      source: this.source,
      url: this.url,
      fetchedAt: meta.fetchedAt,
      stale: false,
      ...(parsed?.warnings.length ? { warnings: parsed.warnings } : {}),
    };
  }

  current(): CatalogResult {
    return this.last;
  }

  entry(id: string): CatalogEntry | null {
    return this.last.entries.find((item) => item.id === id) ?? null;
  }

  /** 切换官方渠道并持久化到偏好；清掉上一渠道的缓存。 */
  async setSource(source: PluginSource): Promise<void> {
    this.source = source;
    this.url = PLUGIN_CATALOG_SOURCES[source];
    writeUserPreferences(this.layout, { pluginSource: source });
    this.last = {
      entries: [],
      source,
      url: this.url,
      fetchedAt: null,
      stale: false,
    };
    await this.clearCache();
    await this.writeMeta(null);
  }

  /** 自定义目录地址（测试 / 本地服务）；官方渠道请用 setSource。 */
  async setUrl(value: string): Promise<void> {
    const target = value.trim();
    if (!target) {
      await this.resetUrl();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new Error(`目录地址非法：${target}`);
    }
    if (!isAllowedUrl(parsed, false)) {
      throw new Error('目录地址必须是 https（本地开发允许回环 http）');
    }
    this.url = target;
    this.last = {
      ...this.last,
      url: target,
      fetchedAt: null,
      stale: false,
      entries: [],
    };
    await this.clearCache();
    await this.writeMeta(null);
  }

  async resetUrl(): Promise<void> {
    this.source = DEFAULT_PLUGIN_SOURCE;
    this.url = DEFAULT_CATALOG_URL;
    // 恢复默认地址等于回到默认渠道，偏好要一起写回，否则重启后又切回旧渠道。
    writeUserPreferences(this.layout, { pluginSource: DEFAULT_PLUGIN_SOURCE });
    this.last = {
      entries: [],
      source: DEFAULT_PLUGIN_SOURCE,
      url: this.url,
      fetchedAt: null,
      stale: false,
    };
    await this.clearCache();
    await this.writeMeta(null);
  }

  /** 拉取 index.json；fresh 时用查询参数绕过分支 / 镜像缓存。 */
  async load(options: { fresh?: boolean } = {}): Promise<CatalogResult> {
    const target = this.url;
    const requestUrl =
      options.fresh && needsCacheBust(target) ? withCacheBust(target) : target;
    const previous = this.last;
    const meta = await this.readMeta();
    const headers: Record<string, string> = {
      'User-Agent': 'work-studio',
      Accept: 'application/vnd.github.raw, application/json',
    };
    if (!options.fresh && meta && meta.url === target) {
      if (meta.etag) headers['If-None-Match'] = meta.etag;
      if (meta.lastModified) headers['If-Modified-Since'] = meta.lastModified;
    }

    try {
      const response = await this.fetcher(requestUrl, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT),
        redirect: 'follow',
      });
      if (response.status === 304) {
        this.last = {
          ...previous,
          source: this.source,
          url: target,
          fetchedAt: Date.now(),
          stale: false,
        };
        await this.writeMeta({
          etag: response.headers.get('etag') ?? meta?.etag ?? null,
          lastModified:
            response.headers.get('last-modified') ?? meta?.lastModified ?? null,
        });
        return this.last;
      }
      if (!response.ok) {
        throw new Error(httpError(response.status, this.source));
      }
      const length = Number(response.headers.get('content-length') ?? '0');
      if (length > MAX_INDEX_BYTES) throw new Error('目录文件超过 2MB');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_INDEX_BYTES) {
        throw new Error('目录文件超过 2MB');
      }
      const parsed = parseIndex(new TextDecoder().decode(bytes));
      await this.writeCache(new TextDecoder().decode(bytes));
      await this.writeMeta({
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
      });
      this.last = {
        entries: parsed.entries,
        source: this.source,
        url: target,
        fetchedAt: Date.now(),
        stale: false,
        ...(parsed.warnings.length ? { warnings: parsed.warnings } : {}),
      };
      return this.last;
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const message = raw === 'fetch failed' ? '网络请求失败' : raw;
      log.warn(`目录拉取失败：${target} ${raw}`);
      this.last = {
        ...previous,
        source: this.source,
        url: target,
        stale: true,
        error: message,
      };
      return this.last;
    }
  }

  private cacheFile(): string {
    return join(this.layout.pluginsCatalogRoot, 'index.json');
  }

  private metaFile(): string {
    return join(this.layout.pluginsCatalogRoot, 'meta.json');
  }

  private async readMeta(): Promise<CatalogMeta | null> {
    const text = await readFile(this.metaFile(), 'utf-8').catch(() => null);
    if (!text) return null;
    try {
      const value = JSON.parse(text) as Partial<CatalogMeta>;
      if (typeof value.url !== 'string') return null;
      return {
        url: value.url,
        fetchedAt: typeof value.fetchedAt === 'number' ? value.fetchedAt : null,
        etag: typeof value.etag === 'string' ? value.etag : null,
        lastModified:
          typeof value.lastModified === 'string' ? value.lastModified : null,
      };
    } catch {
      return null;
    }
  }

  private async writeMeta(
    next: { etag: string | null; lastModified: string | null } | null,
  ): Promise<void> {
    const meta: CatalogMeta = {
      url: this.url,
      fetchedAt: next ? Date.now() : null,
      etag: next?.etag ?? null,
      lastModified: next?.lastModified ?? null,
    };
    await writeAtomic(this.metaFile(), `${JSON.stringify(meta, null, 2)}\n`);
  }

  private async writeCache(text: string): Promise<void> {
    await writeAtomic(this.cacheFile(), text);
  }

  private async clearCache(): Promise<void> {
    await rm(this.cacheFile(), { force: true });
  }
}

/** 分支地址（GitHub raw / CDN）和 COS 加速域名显式刷新时穿透缓存。 */
function needsCacheBust(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return (
      host === 'raw.githubusercontent.com' ||
      host === 'cdn.jsdelivr.net' ||
      host.endsWith('.myqcloud.com')
    );
  } catch {
    return false;
  }
}

/** COS 镜像未发布目录时给出可操作的提示，而不是裸 403。 */
function httpError(status: number, source: PluginSource): string {
  if (source === 'cos' && (status === 403 || status === 404)) {
    return '镜像尚未发布插件目录，请切换到 GitHub 或稍后重试';
  }
  return `HTTP ${status}`;
}

function withCacheBust(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('v', String(Date.now()));
  return parsed.href;
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, text, 'utf-8');
  await rename(temp, file);
}

interface ParsedIndex {
  entries: CatalogEntry[];
  warnings: string[];
}

/** 解析并校验 index.json；0 条有效条目视为失败。 */
export function parseIndex(text: string): ParsedIndex {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('目录不是合法 JSON');
  }
  if (!isRecord(raw)) throw new Error('目录格式错误');
  if (raw['schemaVersion'] !== 1) {
    throw new Error(`不支持的目录版本：${String(raw['schemaVersion'])}`);
  }
  const list = raw['entries'];
  if (!Array.isArray(list)) throw new Error('目录缺少 entries');
  const entries: CatalogEntry[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const [index, value] of list.entries()) {
    const result = normalizeEntry(value);
    if (typeof result === 'string') {
      warnings.push(`条目 ${index}: ${result}`);
      continue;
    }
    if (seen.has(result.id)) {
      warnings.push(`条目 ${index}: id 重复：${result.id}`);
      continue;
    }
    seen.add(result.id);
    entries.push(result);
  }
  if (entries.length === 0 && list.length > 0) {
    throw new Error('目录没有有效条目');
  }
  return { entries, warnings };
}

function normalizeEntry(value: unknown): CatalogEntry | string {
  if (!isRecord(value)) return '不是对象';
  const id = value['id'];
  if (typeof id !== 'string' || !ID_RE.test(id)) return 'id 非法';
  if (isReservedPluginId(id)) return 'id 保留';
  const name = value['name'];
  if (typeof name !== 'string' || !name.trim()) return 'name 缺失';
  const description = value['description'];
  if (typeof description !== 'string') return 'description 缺失';
  const version = value['version'];
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    return 'version 非法';
  }
  const source = value['source'];
  if (typeof source !== 'string' || !isAllowedUrl(source, true)) {
    return 'source 必须是 https zip（本地开发允许回环 http）';
  }
  const sha256 = value['sha256'];
  if (typeof sha256 !== 'string' || !SHA_RE.test(sha256)) {
    return 'sha256 非法';
  }
  const repo = value['repo'];
  if (repo !== undefined && (typeof repo !== 'string' || !isHttps(repo))) {
    return 'repo 非法';
  }
  const icon = value['icon'];
  if (icon !== undefined && typeof icon !== 'string') return 'icon 非法';
  const readme = value['readme'];
  if (
    readme !== undefined &&
    (typeof readme !== 'string' || !isHttps(readme))
  ) {
    return 'readme 必须是 https 链接';
  }
  const category = value['category'];
  if (category !== undefined && typeof category !== 'string') {
    return 'category 非法';
  }
  const builtin = value['builtin'] === true;
  const tagsValue = value['tags'];
  if (
    tagsValue !== undefined &&
    (!Array.isArray(tagsValue) ||
      tagsValue.some((tag) => typeof tag !== 'string'))
  ) {
    return 'tags 非法';
  }
  const deprecated = value['deprecated'];
  if (deprecated !== undefined && typeof deprecated !== 'boolean') {
    return 'deprecated 非法';
  }
  return {
    id,
    name,
    ...(builtin ? { builtin: true } : {}),
    description,
    version,
    source,
    sha256,
    ...(typeof repo === 'string' ? { repo } : {}),
    ...(typeof icon === 'string' ? { icon } : {}),
    ...(typeof readme === 'string' ? { readme } : {}),
    ...(typeof category === 'string' ? { category } : {}),
    tags: Array.isArray(tagsValue)
      ? tagsValue.filter((tag): tag is string => typeof tag === 'string')
      : [],
    ...(deprecated ? { deprecated: true } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttps(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** 目录地址与插件包只接受 https；本地回环允许 http 便于开发与测试。 */
function isAllowedUrl(value: string | URL, requireZip: boolean): boolean {
  let url: URL;
  try {
    url = typeof value === 'string' ? new URL(value) : value;
  } catch {
    return false;
  }
  if (requireZip && !url.pathname.toLowerCase().endsWith('.zip')) {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopback(url.hostname);
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

/** 简单 semver 比较：负数 / 0 / 正数。 */
export function compareVersions(a: string, b: string): number {
  const [aMain = '', aPre] = a.split('-', 2);
  const [bMain = '', bPre] = b.split('-', 2);
  const aParts = aMain.split('.').map((part) => Number(part) || 0);
  const bParts = bMain.split('.').map((part) => Number(part) || 0);
  for (let index = 0; index < 3; index += 1) {
    const diff = (aParts[index] ?? 0) - (bParts[index] ?? 0);
    if (diff !== 0) return diff;
  }
  if (aPre && !bPre) return -1;
  if (!aPre && bPre) return 1;
  if (aPre && bPre) return aPre.localeCompare(bPre);
  return 0;
}
