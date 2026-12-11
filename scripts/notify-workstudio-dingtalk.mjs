import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const MIRROR =
  'https://esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com/data';
const stableTag = /^v\d+\.\d+\.\d+$/;
const installers = [
  ['macOS（Apple 芯片）', 'WorkStudio-mac-arm64.dmg'],
  ['macOS（Intel）', 'WorkStudio-mac-x64.dmg'],
  ['Windows', 'WorkStudio-win-x64.exe'],
  ['Linux', 'WorkStudio-linux-x86_64.AppImage'],
];

function releaseHighlights(body = '') {
  const lines = body
    .replace(/<!--[^]*?-->/g, '')
    .replace(/```[^]*?```/g, '')
    .split(/\r?\n/)
    .filter(
      (line) =>
        /^[-*]\s+\S/.test(line) && !/^[-*]\s+\*\*Full Changelog/i.test(line),
    )
    .map((line) =>
      line
        .replace(/^[-*]\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\s+by @\S+ in https:\/\/\S+\s*$/, '')
        .replace(/[<>`*_[\]\\]/g, '')
        .trim()
        .slice(0, 140),
    )
    .filter(Boolean)
    .slice(0, 4);
  return lines.length
    ? ['**版本更新**', ...lines.map((line) => `- ${line}`)].join('\n')
    : '';
}

export async function announceRelease({
  repo,
  tag,
  mirror,
  preview = false,
  runId,
  githubToken,
  robot,
  fetcher = fetch,
  retryDelay = delay,
}) {
  if (!stableTag.test(tag) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('需要有效的仓库名称和正式发布版本。');
  }

  const api = `https://api.github.com/repos/${repo}`;
  const githubHeaders = {
    Accept: 'application/vnd.github+json',
    ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
  };
  const readJson = async (url, headers) => {
    const response = await fetcher(url, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error(
        `读取 ${new URL(url).hostname} 失败（HTTP ${response.status}）。`,
      );
    return response.json();
  };
  const receiptName = `workstudio-dingtalk-${tag}`;
  if (!preview && runId) {
    const { artifacts = [] } = await readJson(
      `${api}/actions/runs/${runId}/artifacts?name=${receiptName}`,
      githubHeaders,
    );
    if (
      artifacts.some(
        (artifact) => artifact.name === receiptName && !artifact.expired,
      )
    ) {
      return { alreadySent: true };
    }
  }

  let release;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      release = await readJson(`${api}/releases/latest`, githubHeaders);
      if (release.tag_name !== tag || release.draft || release.prerelease) {
        throw new Error(`GitHub 最新正式版本尚未更新到 ${tag}。`);
      }
      const published = new Set(
        release.assets
          ?.filter((asset) => asset.state === 'uploaded')
          .map((asset) => asset.name),
      );
      if (installers.some(([, file]) => !published.has(file))) {
        throw new Error('GitHub 正式安装包尚未齐备。');
      }
      if (mirror) {
        const manifest = await readJson(
          `${MIRROR}/latest.json?t=${Date.now()}`,
        );
        if (manifest.tag !== tag || manifest.version !== tag.slice(1)) {
          throw new Error(`COS 更新清单尚未更新到 ${tag}。`);
        }
        await Promise.all(
          installers.map(async ([, file]) => {
            const response = await fetcher(`${MIRROR}/${tag}/${file}`, {
              method: 'HEAD',
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) throw new Error(`COS 尚不可下载 ${file}。`);
          }),
        );
      }
      break;
    } catch (error) {
      if (attempt === 5) throw error;
      await retryDelay(4_000);
    }
  }

  const title = `Titan ${tag} 已发布`;
  const releaseUrl = `https://github.com/${repo}/releases/tag/${tag}`;
  const downloadBase = mirror
    ? `${MIRROR}/${tag}`
    : `https://github.com/${repo}/releases/download/${tag}`;
  const downloadLinks = installers
    .map(([name, file]) => `[${name}](${downloadBase}/${file})`)
    .join(' · ');
  const text = [
    `## ${title}`,
    '已安装 Titan（原 WorkStudio）的同事，可以在应用左下角点击「更新」。',
    `**首次安装**　${downloadLinks}`,
    releaseHighlights(release.body),
    `[GitHub 发布页与更新说明](${releaseUrl})`,
  ]
    .filter(Boolean)
    .join('\n\n');

  if (preview) return { title, text };
  const { appKey, appSecret, groupId, robotCode = appKey } = robot ?? {};
  if (!appKey || !appSecret || !groupId) {
    throw new Error(
      'WorkStudio 仓库需要钉钉机器人的 AppKey、AppSecret 和群会话 ID。',
    );
  }

  const post = async (path, payload, token) => {
    const response = await fetcher(`https://api.dingtalk.com/v1.0/${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-acs-dingtalk-access-token': token } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error(`钉钉 ${path} 返回 HTTP ${response.status}。`);
    return response.json();
  };

  const { accessToken } = await post('oauth2/accessToken', {
    appKey,
    appSecret,
  });
  if (!accessToken) throw new Error('钉钉未返回应用访问凭证。');
  const receipt = await post(
    'robot/groupMessages/send',
    {
      robotCode,
      openConversationId: groupId,
      msgKey: 'sampleMarkdown',
      msgParam: JSON.stringify({ title, text }),
    },
    accessToken,
  );
  if (!receipt.processQueryKey) throw new Error('钉钉未返回群消息发送回执。');
  return { title, text };
}

async function main() {
  const [tag, ...options] = process.argv.slice(2);
  const env = process.env;
  const preview = options.includes('--preview');
  const result = await announceRelease({
    repo: env.GITHUB_REPOSITORY ?? 'Work-Agent/WorkStudio',
    tag: tag ?? '',
    mirror: env.COS_MIRROR !== 'false',
    preview,
    runId: env.GITHUB_RUN_ID,
    githubToken: env.GH_TOKEN,
    robot: {
      appKey: env.DINGTALK_RELEASE_APP_KEY,
      appSecret: env.DINGTALK_RELEASE_APP_SECRET,
      groupId: env.DINGTALK_RELEASE_GROUP_ID,
      robotCode: env.DINGTALK_RELEASE_ROBOT_CODE || undefined,
    },
  });

  if (result.alreadySent) {
    console.log(`已通知过 ${tag}。`);
    return;
  }
  if (preview) {
    console.log(result.text);
    return;
  }
  if (env.DINGTALK_NOTICE_RECEIPT) {
    await mkdir(dirname(env.DINGTALK_NOTICE_RECEIPT), { recursive: true });
    await writeFile(
      env.DINGTALK_NOTICE_RECEIPT,
      JSON.stringify({ version: tag }),
    );
  }
  if (env.GITHUB_STEP_SUMMARY)
    await appendFile(env.GITHUB_STEP_SUMMARY, `${result.text}\n`);
  console.log(`钉钉已接受 ${tag} 的发布通知。`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
