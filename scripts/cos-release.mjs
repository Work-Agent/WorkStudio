#!/usr/bin/env node
/**
 * 腾讯云 COS 更新镜像发布。
 *
 * upload   上传某平台安装包与 electron-updater feed（latest*.yml）到 data/<tag>/，
 *          并写 data/<tag>/assets-<platform>.json
 * manifest 汇总各平台片段，生成 data/latest.json（客户端检查更新的入口），
 *          并把安装包复制到 data/latest/ 供首次下载使用固定地址
 *
 * 安装包与 feed 一起发布：客户端用 generic provider 指向 data/<tag>/，
 * 由 electron-updater 直接下载并静默替换，与 GitHub 源的更新方式一致。
 *
 * 除自更新用的格式外，同时镜像手动安装用的包（mac dmg、linux deb/rpm），
 * 让中国大陆用户首次下载不必访问 GitHub。
 *
 * 需要环境变量 COS_SECRET_ID / COS_SECRET_KEY。对象以公有读写入，
 * 客户端无需签名即可下载。
 */

import COS from 'cos-nodejs-sdk-v5';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';

const BUCKET = 'proxy-1301618848';
const REGION = 'ap-hongkong';
const PREFIX = 'data';

/**
 * 镜像上传走的全球加速域名：跨境分片由就近 POP 经腾讯骨干回源，
 * 绕开公网 transit 的丢包抽签。下载与清单读取仍走默认域名，不产生加速流量费；
 * 客户端 feed 里的文件名不含域名，不受影响。设为空字符串可回退默认域名。
 */
const UPLOAD_DOMAIN =
  process.env.COS_UPLOAD_DOMAIN ?? `${BUCKET}.cos.accelerate.myqcloud.com`;

/** 构建平台目录名 → 清单键前缀（与客户端 process.platform 对齐）。 */
const PLATFORM_KEYS = { mac: 'darwin', win: 'win32', linux: 'linux' };
const PLATFORMS = Object.keys(PLATFORM_KEYS);
/**
 * 每个平台要镜像的安装包格式，第 0 项是应用内更新用的（写入清单 assets）。
 *
 * macOS 用 zip：Squirrel.Mac 只认 zip，dmg 供手动首次安装；
 * Linux 用 AppImage：deb / rpm 没有自更新入口，同样只供手动安装。
 */
const INSTALLER_EXT = {
  mac: ['.zip', '.dmg'],
  win: ['.exe'],
  linux: ['.AppImage', '.deb', '.rpm'],
};
const ARCHES = {
  arm64: 'arm64',
  x64: 'x64',
  x86_64: 'x64',
  amd64: 'x64',
  ia32: 'ia32',
};

/**
 * 分片大小与并发数。
 *
 * 跨境链路按单条 TCP 连接限速（实测约 0.2MB/s），单流 putObject 传一个大包
 * 要半小时以上；拆成 4MB 分片、多路并发后，吞吐由并发数决定而不是单连接上限。
 *
 * 并发数不是越大越好：分片失败时 SDK 会把进度回滚并重传，流数一多每条的可用
 * 带宽就被摊薄，4MB 分片迟迟传不完触发超时，表现为进度在 95% 附近反复跳动、
 * 速度长期 0.0MB/s。4 路是实测能稳定走完的取值。
 *
 * 分片不能开太大：链路抖动时限速会跌到 0.05MB/s 量级，分片越大单次传输越容易
 * 超过请求超时，导致反复重传却永远传不完。
 */
const SLICE_SIZE = 4 * 1024 * 1024;
const UPLOAD_CONCURRENCY = Number(process.env.COS_UPLOAD_CONCURRENCY ?? 4);

const secretId = process.env.COS_SECRET_ID;
const secretKey = process.env.COS_SECRET_KEY;

function usage() {
  console.error(`用法：
  node scripts/cos-release.mjs upload --tag v0.3.5 --platform mac --files dist/WorkStudio-mac-arm64.dmg ...
  node scripts/cos-release.mjs manifest --tag v0.3.5`);
  process.exit(1);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { files: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === '--files') {
      while (rest[index + 1] && !rest[index + 1].startsWith('--')) {
        options.files.push(rest[(index += 1)]);
      }
      continue;
    }
    if (flag.startsWith('--')) options[flag.slice(2)] = rest[(index += 1)];
  }
  return { command, options };
}

/**
 * 单请求超时（毫秒）。
 *
 * 跨境链路掉速时连接常常半死：TCP 不回 RST，分片既传不完也不报错。单请求
 * 超时必须短到能及时掐断重试——4MB 分片在 0.05MB/s 下需要 80 秒，120 秒留出
 * 余量；设到十分钟会让每个卡死分片占住一路并发十分钟，表现为进度长期停在
 * 97%~99%、速度 0.0MB/s。
 */
const REQUEST_TIMEOUT = Number(process.env.COS_REQUEST_TIMEOUT ?? 120 * 1000);
/** 单分片重试次数（SDK 默认 2，即最多 3 次）；跨境抖动时由它扛住单次断连。 */
const CHUNK_RETRY_TIMES = 4;
/**
 * 无进展多久后放弃当前进程（毫秒）。
 *
 * 必须大于单请求超时：一个分片最迟在超时后重试，进度迟早会动；超过这个窗口
 * 仍未前进，说明链路已经废了，主动退出交给上层换新进程续传，比干等到 job
 * 超时更可控。
 */
const STALL_TIMEOUT = Number(process.env.COS_STALL_TIMEOUT ?? 5 * 60 * 1000);

function client(domain) {
  if (!secretId || !secretKey) {
    console.error('缺少 COS_SECRET_ID / COS_SECRET_KEY');
    process.exit(1);
  }
  return new COS({
    SecretId: secretId,
    SecretKey: secretKey,
    Timeout: REQUEST_TIMEOUT,
    ChunkRetryTimes: CHUNK_RETRY_TIMES,
    ...(domain ? { Domain: domain } : {}),
  });
}

function put(cos, key, body, contentType, cacheControl) {
  return new Promise((resolve, reject) => {
    cos.putObject(
      {
        Bucket: BUCKET,
        Region: REGION,
        Key: key,
        Body: body,
        ACL: 'public-read',
        ContentType: contentType,
        ...(cacheControl ? { CacheControl: cacheControl } : {}),
      },
      (error, data) => (error ? reject(error) : resolve(data)),
    );
  });
}

function get(cos, key) {
  return new Promise((resolve, reject) => {
    cos.getObject(
      { Bucket: BUCKET, Region: REGION, Key: key },
      (error, data) => {
        if (error) {
          if (error.statusCode === 404) return resolve(null);
          return reject(error);
        }
        resolve(data.Body);
      },
    );
  });
}

/**
 * 大文件走分片并发上传，单分片失败由 SDK 按 ChunkRetryTimes 重试。
 *
 * 整个文件失败后的重试放在调用方：每次重试都是新进程，SDK 从本地缓存读取
 * UploadId、列出已上传分片、只补剩余的，等同于断点续传；同一进程内重试则
 * 因 UploadId 仍被标记为占用而会从头开始。
 */
function putFile(cos, key, filePath) {
  let lastLog = 0;
  let lastPercent = -1;
  let lastAdvance = Date.now();
  return new Promise((resolve, reject) => {
    // 看门狗：跨境链路半死不活时 SDK 可能长时间原地重传而不报错，
    // 表现为进度停在 90% 以上几十分钟。这里直接退出进程，
    // 由上层的平台级重试换新进程续传，避免整个 job 被拖到超时。
    const watchdog = setInterval(() => {
      if (Date.now() - lastAdvance < STALL_TIMEOUT) return;
      console.error(
        `  ${key} 超过 ${STALL_TIMEOUT / 60000} 分钟无进展，退出等待重试`,
      );
      process.exit(2);
    }, 30000);
    cos.uploadFile(
      {
        Bucket: BUCKET,
        Region: REGION,
        Key: key,
        FilePath: filePath,
        ACL: 'public-read',
        ContentType: 'application/octet-stream',
        SliceSize: SLICE_SIZE,
        AsyncLimit: UPLOAD_CONCURRENCY,
        onProgress({ percent, speed }) {
          if (percent > lastPercent) {
            lastPercent = percent;
            lastAdvance = Date.now();
          }
          const now = Date.now();
          if (now - lastLog < 10000) return;
          lastLog = now;
          console.log(
            `  ${key} ${(percent * 100).toFixed(0)}% ${(speed / 1048576).toFixed(1)}MB/s`,
          );
        },
      },
      (error, data) => {
        clearInterval(watchdog);
        return error ? reject(error) : resolve(data);
      },
    );
  });
}

/** 流式计算 sha256，避免把上百 MB 的安装包整个读进内存。 */
function sha256Of(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/** 从安装包文件名解析架构：WorkStudio-mac-arm64.zip → arm64。 */
function archOf(name) {
  const match =
    /^WorkStudio-[a-z]+-(.+)\.(?:zip|dmg|exe|AppImage|deb|rpm)$/.exec(name);
  return match ? (ARCHES[match[1]] ?? null) : null;
}

async function upload(cos, options) {
  const { tag, platform } = options;
  if (!tag || !PLATFORMS.includes(platform)) usage();
  if (options.files.length === 0) {
    console.error('没有可上传的安装包');
    process.exit(1);
  }
  const exts = INSTALLER_EXT[platform];
  const updateExt = exts[0];
  const assets = {};
  const downloads = [];
  const tasks = [];
  for (const file of options.files) {
    const name = basename(file);
    const arch = archOf(name);
    if (!exts.some((ext) => name.endsWith(ext)) || !arch) {
      console.log(`跳过 ${name}`);
      continue;
    }
    tasks.push(async () => {
      const info = await stat(file);
      const key = `${PREFIX}/${tag}/${name}`;
      // 跨境上传可能持续很久，先打印开始行，避免看起来像卡住。
      console.log(`开始上传 ${key}（${(info.size / 1048576).toFixed(1)} MB）`);
      await putFile(cos, key, file);
      const sha256 = await sha256Of(file);
      downloads.push({ name, size: info.size, sha256 });
      // 清单里的 assets 只放自更新用的格式，重复的 dmg / deb 覆盖同一架构会串味。
      if (name.endsWith(updateExt)) {
        assets[`${PLATFORM_KEYS[platform]}-${arch}`] = {
          name,
          size: info.size,
          sha256,
        };
      }
      console.log(`上传完成 ${key}`);
    });
  }
  // 逐个上传：同一时刻只保留一份文件的分片流，避免多文件抢带宽把每一条都拖到超时。
  for (const task of tasks) await task();
  if (Object.keys(assets).length === 0) {
    console.error(`没有匹配 ${platform} ${exts.join(' / ')} 的安装包`);
    process.exit(1);
  }
  // feed 必须晚于安装包写入：electron-updater 看到 yml 就会去下载其中的文件。
  for (const file of options.files) {
    const name = basename(file);
    if (!/^latest(-[a-z]+)?\.yml$/.test(name)) continue;
    await put(
      cos,
      `${PREFIX}/${tag}/${name}`,
      await readFile(file),
      'application/yaml',
    );
    console.log(`写入 ${PREFIX}/${tag}/${name}`);
  }
  const fragment = { tag, version: tag.replace(/^v/, ''), assets, downloads };
  await put(
    cos,
    `${PREFIX}/${tag}/assets-${platform}.json`,
    Buffer.from(`${JSON.stringify(fragment, null, 2)}\n`),
    'application/json',
  );
  console.log(`写入 ${PREFIX}/${tag}/assets-${platform}.json`);
  for (const [key, value] of Object.entries(assets)) {
    console.log(`  ${key} → ${value.name}`);
  }
}

/** 版本比较：a 高于 b 返回正数；无法解析时视为可覆盖。 */
function compareVersion(a, b) {
  const parse = (text) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text).trim());
    return match
      ? [Number(match[1]), Number(match[2]), Number(match[3])]
      : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return 1;
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

async function manifest(cos, options) {
  const { tag } = options;
  if (!tag) usage();
  const version = tag.replace(/^v/, '');
  const assets = {};
  const downloads = [];
  for (const platform of PLATFORMS) {
    const body = await get(cos, `${PREFIX}/${tag}/assets-${platform}.json`);
    if (!body) {
      console.error(`缺少平台清单：${PREFIX}/${tag}/assets-${platform}.json`);
      process.exit(1);
    }
    const fragment = JSON.parse(body.toString());
    Object.assign(assets, fragment.assets ?? {});
    downloads.push(...(fragment.downloads ?? []));
  }
  downloads.sort((a, b) => a.name.localeCompare(b.name));
  // 补发旧 tag 时不能把最新清单指回旧版本，否则镜像用户收不到新版本。
  const existing = await get(cos, `${PREFIX}/latest.json`);
  if (existing) {
    try {
      const current = JSON.parse(existing.toString());
      if (
        typeof current.version === 'string' &&
        compareVersion(version, current.version) < 0
      ) {
        console.log(
          `最新清单已是 ${current.version}，跳过写入 ${PREFIX}/latest.json`,
        );
        return;
      }
    } catch {
      // 旧清单损坏时直接覆盖。
    }
  }
  const value = {
    version,
    tag,
    publishedAt: new Date().toISOString(),
    assets,
    downloads,
  };
  await put(
    cos,
    `${PREFIX}/latest.json`,
    Buffer.from(`${JSON.stringify(value, null, 2)}\n`),
    'application/json',
    'no-store',
  );
  console.log(`写入 ${PREFIX}/latest.json`);
  // 首次安装用的固定地址：内容随每次发版覆盖，文档与下载页不必跟着 tag 改。
  for (const file of downloads) {
    await copyTo(
      cos,
      `${PREFIX}/${tag}/${file.name}`,
      `${PREFIX}/latest/${file.name}`,
    );
    console.log(`更新固定地址 ${PREFIX}/latest/${file.name}`);
  }
  console.log(JSON.stringify(value, null, 2));
}

/** 桶内复制，避免把安装包再传一遍；目标保持公有读。 */
function copyTo(cos, source, key) {
  return new Promise((resolve, reject) => {
    cos.putObjectCopy(
      {
        Bucket: BUCKET,
        Region: REGION,
        Key: key,
        CopySource: `${BUCKET}.cos.${REGION}.myqcloud.com/${source}`,
        ACL: 'public-read',
      },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

const { command, options } = parseArgs(process.argv.slice(2));
const cos = client();
// 上传（安装包与 feed）走加速域名；清单读取与桶内复制走默认域名。
const uploadCos = UPLOAD_DOMAIN ? client(UPLOAD_DOMAIN) : cos;
try {
  if (command === 'upload') {
    try {
      await upload(uploadCos, options);
    } catch (error) {
      // 加速域名未开通或刚提交还没生效时，请求会在第一个分片上直接失败，
      // 没有写入任何对象；回退默认域名重跑即可，不必让整个镜像失败。
      const code = error?.error?.Code ?? error?.code;
      if (!UPLOAD_DOMAIN || code !== 'BucketAccelerateNotEnabled') throw error;
      console.warn('全球加速未生效，回退默认域名上传');
      await upload(cos, options);
    }
  } else if (command === 'manifest') await manifest(cos, options);
  else usage();
} catch (error) {
  console.error(error?.error?.Message ?? error?.message ?? String(error));
  process.exit(1);
}
