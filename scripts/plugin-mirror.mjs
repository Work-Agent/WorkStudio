#!/usr/bin/env node
/**
 * 插件目录 → 腾讯云 COS 镜像。
 *
 * 输入是注册表生成的 index.json（默认 GitHub raw）。逐条下载最新 zip、校验
 * sha256、上传到 data/plugins/<id>/<version>/<文件名>，把条目 source 改写为
 * 镜像地址；全部成功后最后写 data/plugins/index.json。应用按条目 source 直接
 * 下载、不做 URL 改写，所以索引必须与镜像里的对象一一对应。
 *
 * 需要环境变量 COS_SECRET_ID / COS_SECRET_KEY；--dry-run 只下载校验并打印
 * 计划，不访问 COS。走代理时设置 HTTPS_PROXY / HTTP_PROXY（支持 socks5），
 * 与 sync-builtin-plugins.mjs 一致。
 */

import COS from 'cos-nodejs-sdk-v5';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ProxyAgent, Socks5ProxyAgent, fetch } from 'undici';

const BUCKET = 'esim-sdk-release-usa-1301618848';
const REGION = 'na-siliconvalley';
const PREFIX = 'data/plugins';
const DEFAULT_BASE =
  'https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/';
const DEFAULT_REGISTRY =
  'https://raw.githubusercontent.com/Work-Agent/PluginRegistry/main/index.json';

const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_README_BYTES = 256 * 1024;
const FETCH_TIMEOUT = 300_000;
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const README_CACHE = 'public, max-age=300';
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA_RE = /^[a-f0-9]{64}$/;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');
const base = normalizeBase(option('--base') ?? DEFAULT_BASE);
const registrySource =
  option('--registry') ??
  process.env['WS_PLUGIN_REGISTRY_URL'] ??
  DEFAULT_REGISTRY;

const dispatcher = createDispatcher();
const secretId = process.env.COS_SECRET_ID;
const secretKey = process.env.COS_SECRET_KEY;

try {
  await mirror();
} catch (error) {
  console.error(
    `[plugin-mirror] 失败：${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}

async function mirror() {
  const registry = await readRegistry(registrySource);
  const cos = dryRun ? null : client();
  const seen = new Set();
  const entries = [];

  for (const entry of registry.entries) {
    validateEntry(entry);
    if (seen.has(entry.id)) throw new Error(`id 重复：${entry.id}`);
    seen.add(entry.id);

    const key = `${PREFIX}/${entry.id}/${entry.version}/${fileNameOf(entry)}`;
    const url = `${base}${key}`;

    // key 带版本、注册表固定 sha256，已存在的对象就是同一份产物：先查再下载，
    // 定时同步时不必每天把所有包重新拉一遍。
    if (!dryRun && !force && (await head(cos, key))) {
      console.log(`跳过已存在 ${key}`);
    } else {
      const bytes = await download(entry.source, MAX_ZIP_BYTES);
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== entry.sha256) {
        throw new Error(
          `${entry.id}: sha256 不匹配（期望 ${entry.sha256}，实际 ${digest}）`,
        );
      }

      if (dryRun) {
        console.log(
          `[dry-run] ${entry.id}@${entry.version} ${(bytes.byteLength / 1048576).toFixed(1)} MB → ${url}`,
        );
      } else {
        await put(cos, key, bytes, 'application/zip', IMMUTABLE_CACHE);
        console.log(
          `上传 ${key}（${(bytes.byteLength / 1048576).toFixed(1)} MB）`,
        );
      }
    }

    const next = { ...entry, source: url };
    if (entry.readme !== undefined) {
      const readme = await mirrorReadme(cos, entry);
      if (readme) {
        next.readme = readme;
      } else {
        // README 拉不到时不保留 GitHub 原始链接：默认渠道没有代理，留着也是坏的。
        delete next.readme;
      }
    }
    entries.push(next);
  }

  const body = Buffer.from(
    `${JSON.stringify({ ...registry, entries }, null, 2)}\n`,
  );
  if (dryRun) {
    console.log(`[dry-run] 写入 ${PREFIX}/index.json（${entries.length} 条）`);
    return;
  }
  // 索引最后写：客户端看到条目时，对应的 zip 一定已经在桶里。
  await put(cos, `${PREFIX}/index.json`, body, 'application/json', 'no-store');
  console.log(`写入 ${PREFIX}/index.json（${entries.length} 条）`);
}

function normalizeBase(value) {
  const url = String(value).trim();
  if (!url.startsWith('https://')) {
    throw new Error(`镜像地址必须是 https：${url}`);
  }
  return url.endsWith('/') ? url : `${url}/`;
}

function client() {
  if (!secretId || !secretKey) {
    throw new Error('缺少 COS_SECRET_ID / COS_SECRET_KEY');
  }
  return new COS({
    SecretId: secretId,
    SecretKey: secretKey,
    Timeout: FETCH_TIMEOUT,
  });
}

function put(cos, key, body, contentType, cacheControl) {
  return new Promise((resolvePromise, reject) => {
    cos.putObject(
      {
        Bucket: BUCKET,
        Region: REGION,
        Key: key,
        Body: body,
        ACL: 'public-read',
        ContentType: contentType,
        CacheControl: cacheControl,
      },
      (error, data) => (error ? reject(error) : resolvePromise(data)),
    );
  });
}

/** 已存在的对象视为同一份产物：key 里带版本，注册表契约固定 sha256。 */
function head(cos, key) {
  return new Promise((resolvePromise, reject) => {
    cos.headObject(
      { Bucket: BUCKET, Region: REGION, Key: key },
      (error, data) => {
        if (error) {
          if (error.statusCode === 404) return resolvePromise(null);
          return reject(error);
        }
        resolvePromise(data);
      },
    );
  });
}

async function readRegistry(source) {
  const text = /^https?:\/\//i.test(source)
    ? await fetchText(source)
    : readFileSync(resolve(source), 'utf-8');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('注册表不是合法 JSON');
  }
  if (value?.schemaVersion !== 1) {
    throw new Error('注册表 schemaVersion 必须是 1');
  }
  if (!Array.isArray(value.entries)) throw new Error('注册表缺少 entries');
  return value;
}

async function fetchText(url) {
  const response = await request(url, 'application/vnd.github.raw');
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > MAX_INDEX_BYTES) {
    throw new Error(`${url}: 响应超过 ${MAX_INDEX_BYTES} 字节`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_INDEX_BYTES) {
    throw new Error(`${url}: 响应超过 ${MAX_INDEX_BYTES} 字节`);
  }
  return text;
}

async function download(url, maxBytes, accept = 'application/zip') {
  const response = await request(url, accept);
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > maxBytes) throw new Error(`${url}: 超过 ${maxBytes} 字节`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new Error(`${url}: 超过 ${maxBytes} 字节`);
  }
  return Buffer.from(bytes);
}

/**
 * README 不按版本镜像：注册表修文档（不改版本）后，下一次同步就能生效。
 * 拉取失败只丢 readme 字段，不让整次同步失败——插件本身仍然可用。
 */
async function mirrorReadme(cos, entry) {
  if (
    typeof entry.readme !== 'string' ||
    !entry.readme.startsWith('https://')
  ) {
    throw new Error(`${entry.id}: readme 必须是 https 链接`);
  }
  const key = `${PREFIX}/${entry.id}/README.md`;
  let bytes;
  try {
    bytes = await download(
      entry.readme,
      MAX_README_BYTES,
      'text/markdown, text/plain, */*',
    );
  } catch (error) {
    console.warn(
      `[plugin-mirror] ${entry.id}: README 拉取失败，镜像索引将省略 readme（${error instanceof Error ? error.message : String(error)}）`,
    );
    return null;
  }
  if (dryRun) {
    console.log(
      `[dry-run] README ${entry.id} ${bytes.byteLength} B → ${base}${key}`,
    );
    return `${base}${key}`;
  }
  await put(cos, key, bytes, 'text/markdown; charset=utf-8', README_CACHE);
  console.log(`上传 ${key}（${bytes.byteLength} B）`);
  return `${base}${key}`;
}

async function request(url, accept) {
  const init = {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
    headers: {
      'User-Agent': 'work-studio',
      Accept: accept,
    },
  };
  if (dispatcher && !isLoopback(url)) init.dispatcher = dispatcher;
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

function fileNameOf(entry) {
  let name = '';
  try {
    name = decodeURIComponent(new URL(entry.source).pathname.split('/').pop());
  } catch {
    name = '';
  }
  return /^[A-Za-z0-9._-]+\.zip$/i.test(name)
    ? name
    : `${entry.id}-${entry.version}.zip`;
}

function validateEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('注册表条目必须是对象');
  }
  if (typeof entry.id !== 'string' || !ID_RE.test(entry.id)) {
    throw new Error(`id 非法：${String(entry.id)}`);
  }
  if (typeof entry.version !== 'string' || !VERSION_RE.test(entry.version)) {
    throw new Error(`${entry.id}: version 非法`);
  }
  if (
    typeof entry.source !== 'string' ||
    !entry.source.startsWith('https://')
  ) {
    throw new Error(`${entry.id}: source 必须是 https`);
  }
  if (typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) {
    throw new Error(`${entry.id}: sha256 非法`);
  }
  if (
    entry.readme !== undefined &&
    (typeof entry.readme !== 'string' || !entry.readme.startsWith('https://'))
  ) {
    throw new Error(`${entry.id}: readme 必须是 https 链接`);
  }
}

function isLoopback(url) {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function createDispatcher() {
  const proxy =
    process.env['HTTPS_PROXY'] ??
    process.env['https_proxy'] ??
    process.env['HTTP_PROXY'] ??
    process.env['http_proxy'] ??
    systemProxy();
  if (!proxy) return undefined;
  try {
    return proxy.startsWith('socks')
      ? new Socks5ProxyAgent(proxy)
      : new ProxyAgent(proxy);
  } catch (error) {
    console.warn(
      `[plugin-mirror] 代理不可用：${proxy} ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** 系统代理：与同步内置插件一致，macOS 用 scutil 读取。 */
function systemProxy() {
  if (process.platform !== 'darwin') return undefined;
  try {
    const text = execFileSync('scutil', ['--proxy'], { encoding: 'utf-8' });
    if (!/HTTPEnable\s*:\s*1/.test(text)) return undefined;
    const host = text.match(/HTTPProxy\s*:\s*(\S+)/)?.[1];
    const port = text.match(/HTTPPort\s*:\s*(\d+)/)?.[1];
    return host && port ? `http://${host}:${port}` : undefined;
  } catch {
    return undefined;
  }
}

function option(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}
