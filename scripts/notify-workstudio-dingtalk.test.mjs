import assert from 'node:assert/strict';
import { test } from 'node:test';
import { announceRelease } from './notify-workstudio-dingtalk.mjs';

const repo = 'Work-Agent/WorkStudio';
const tag = 'v0.6.13';
const options = {
  repo,
  tag,
  mirror: true,
  runId: '123',
  retryDelay: async () => {},
  robot: {
    appKey: 'fake-app',
    appSecret: 'fake-secret',
    groupId: 'fake-group',
  },
};
const installNames = [
  'WorkStudio-mac-arm64.dmg',
  'WorkStudio-mac-x64.dmg',
  'WorkStudio-win-x64.exe',
  'WorkStudio-linux-x86_64.AppImage',
];

function fixture({
  alreadySent = false,
  cosTag = tag,
  unavailable = '',
  releaseTag = tag,
} = {}) {
  const calls = [];
  const fetcher = async (address, init = {}) => {
    const url = new URL(address);
    calls.push({
      url,
      method: init.method,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (url.pathname.includes('/artifacts')) {
      return Response.json({
        artifacts: alreadySent
          ? [{ name: `workstudio-dingtalk-${tag}`, expired: false }]
          : [],
      });
    }
    if (url.pathname.endsWith('/releases/latest')) {
      return Response.json({
        tag_name: releaseTag,
        draft: false,
        prerelease: false,
        body: '## 更新\n- 工作区支持同一窗口内切换',
        assets: installNames.map((name) => ({ name, state: 'uploaded' })),
      });
    }
    if (url.pathname.endsWith('/latest.json')) {
      return Response.json({ tag: cosTag, version: cosTag.slice(1) });
    }
    if (init.method === 'HEAD') {
      return new Response(null, {
        status: url.pathname.endsWith(unavailable) && unavailable ? 404 : 200,
      });
    }
    if (url.pathname.endsWith('/oauth2/accessToken')) {
      return Response.json({ accessToken: 'fake-token' });
    }
    if (url.pathname.endsWith('/robot/groupMessages/send')) {
      assert.equal(init.headers['x-acs-dingtalk-access-token'], 'fake-token');
      return Response.json({ processQueryKey: 'fixture-receipt' });
    }
    throw new Error(`Unexpected endpoint: ${url.pathname}`);
  };
  return { calls, fetcher };
}

test('待 GitHub 和 COS 可下载后向配置的群发送发版消息', async () => {
  const { calls, fetcher } = fixture();
  const notice = await announceRelease({ ...options, fetcher });
  assert.equal(notice.title, `WorkStudio ${tag} 已发布`);
  assert.match(notice.text, /工作区支持同一窗口内切换/);
  assert.match(notice.text, /点击「更新」/);
  assert.equal(calls.filter(({ method }) => method === 'HEAD').length, 4);
  const message = calls.at(-1);
  assert.match(message.url.pathname, /\/robot\/groupMessages\/send$/);
  assert.equal(message.body.openConversationId, 'fake-group');
  assert.equal(message.body.robotCode, 'fake-app');
  assert.match(
    JSON.parse(message.body.msgParam).text,
    /\/data\/v0\.6\.13\/WorkStudio-win-x64\.exe/,
  );
});

test('预览和同一次发布的重复执行都不发送群消息', async () => {
  const preview = fixture();
  const notice = await announceRelease({
    ...options,
    fetcher: preview.fetcher,
    preview: true,
    mirror: false,
  });
  assert.match(notice.text, /\/releases\/download\/v0\.6\.13\//);
  assert.equal(
    preview.calls.some(({ method }) => method === 'POST'),
    false,
  );

  const retry = fixture({ alreadySent: true });
  assert.deepEqual(
    await announceRelease({ ...options, fetcher: retry.fetcher }),
    { alreadySent: true },
  );
  assert.equal(retry.calls.length, 1);
});

test('COS 清单未同步或安装包未公开时不发送', async () => {
  for (const config of [
    { cosTag: 'v0.6.12' },
    { unavailable: installNames[1] },
    { releaseTag: 'v0.6.14' },
  ]) {
    const { calls, fetcher } = fixture(config);
    await assert.rejects(
      announceRelease({ ...options, fetcher }),
      /尚未更新|尚不可下载/,
    );
    assert.equal(
      calls.some(({ method }) => method === 'POST'),
      false,
    );
  }
});
