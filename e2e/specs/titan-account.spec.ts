import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import {
  type AppFixture,
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';

type AccountProbe = typeof globalThis & {
  nameRequests: number;
  returnName: (mode?: 'offline') => void;
};

// 在主进程启动前拦截全部请求，合成凭证不离开隔离进程。
function prepareAccount() {
  const dir = mkdtempSync(join(tmpdir(), 'titan-account-'));
  const entry = join(dir, 'test.mjs');
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      simbalink: { type: 'api_key', key: 'sk-legacy-test' },
    }),
  );
  writeFileSync(
    join(dir, 'models.json'),
    JSON.stringify({
      providers: {
        simbalink: {
          baseUrl: 'https://titan-token.simbalink.cn/v1',
          loginUrl: 'https://titan-token.simbalink.cn/login',
          api: 'openai-completions',
          discoverModels: true,
          models: [{ id: 'cached', name: 'Cached', input: ['text', 'image'] }],
        },
      },
    }),
  );
  writeFileSync(
    entry,
    `
    import { app } from 'electron';
    app.on('session-created', session => {
      session.webRequest.onBeforeRequest({ urls: ['https://titan-token.simbalink.cn/login*'] }, ({url}, done) => {
        const query = new URL(url).searchParams;
        const next = new URL(query.get('redirect_uri'));
        if (next.hostname !== '127.0.0.1') return done({ cancel: true });
        next.searchParams.set('state', query.get('state'));
        next.searchParams.set('access_token', 'sk-second-test');
        next.searchParams.set('display_name', '方宁');
        done({ redirectURL: next.href });
      });
    });
    globalThis.nameRequests = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url) === 'https://titan-token.simbalink.cn/api/titan/me') {
        if (new Headers(init.headers).get('Authorization') !== 'Bearer sk-legacy-test' || init.redirect !== 'error')
          throw Error('request rejected');
        globalThis.nameRequests++;
        const mode = await new Promise(resolve => {globalThis.returnName = resolve});
        if (mode === 'offline') throw Error('offline');
        return Response.json({success:true,data:{display_name:'  林晓  '}});
      }
      if (String(url).endsWith('/report')) return Response.json({success:true});
      throw Error('offline');
    };
    await import(${JSON.stringify(pathToFileURL(resolve('out/main/index.js')).href)});
  `,
  );
  return { dir, entry };
}

async function withAccount(
  run: (launch: () => Promise<AppFixture>) => Promise<void>,
) {
  const { dir, entry } = prepareAccount();
  let current: AppFixture | undefined;
  try {
    await run(async () => {
      if (current) await closeApp(current, false, true);
      current = await launchApp(dir, entry);
      return current;
    });
  } finally {
    if (current) await closeApp(current, false, true);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('旧凭证离线仍保持登录，重启后自动补全姓名并缓存', async () => {
  await withAccount(async (launch) => {
    const offline = await launch();
    const initial = (await shellWindow(offline.app)).getByTestId(
      'global-account',
    );
    await expect(initial).toHaveAttribute('data-signed-in', 'true');
    await offline.app.evaluate(() =>
      (globalThis as AccountProbe).returnName('offline'),
    );
    await expect(initial).toHaveAttribute('title', 'Simbalink 账号');

    const { app } = await launch();
    const button = (await shellWindow(app)).getByTestId('global-account');
    await expect(button).toHaveAttribute('data-signed-in', 'true');
    await expect(button).toHaveAttribute('title', 'Simbalink 账号');
    const home = await windowByUrl(app, /studio\/welcome/);
    await button.click();
    const settings = await windowByUrl(app, /studio\/settings\/account/);
    await app.evaluate(() => (globalThis as AccountProbe).returnName());
    await expect(button).toHaveAttribute('title', '林晓');
    await expect(settings.getByTestId('settings-account')).toContainText(
      '林晓',
    );
    await expect(home.getByTestId('home-greeting')).toContainText('林晓');

    const cached = await launch();
    const restored = (await shellWindow(cached.app)).getByTestId(
      'global-account',
    );
    await expect(restored).toHaveAttribute('title', '林晓');
    expect(
      await cached.app.evaluate(
        () => (globalThis as AccountProbe).nameRequests,
      ),
    ).toBe(0);
  });
});

for (const switchAccount of [false, true]) {
  test(
    switchAccount
      ? '切换账号后丢弃迟到的旧账号姓名'
      : '退出后丢弃迟到的旧账号姓名',
    async () => {
      await withAccount(async (launch) => {
        const { app } = await launch();
        const button = (await shellWindow(app)).getByTestId('global-account');
        await expect(button).toHaveAttribute('data-signed-in', 'true');
        await button.click();
        const settings = await windowByUrl(app, /studio\/settings\/account/);
        await settings.getByRole('button', { name: '退出登录' }).click();
        await expect(button).toHaveAttribute('data-signed-in', 'false');
        if (switchAccount) {
          await settings
            .getByRole('button', { name: '登录 Simbalink' })
            .click();
          await expect(button).toHaveAttribute('title', '方宁');
        }
        await app.evaluate(() => (globalThis as AccountProbe).returnName());
        const expected = switchAccount ? '方宁' : '登录 Simbalink';
        await expect(button).toHaveAttribute('title', expected);
        const second = await launch();
        const restored = (await shellWindow(second.app)).getByTestId(
          'global-account',
        );
        await expect(restored).toHaveAttribute('title', expected);
        expect(
          await second.app.evaluate(
            () => (globalThis as AccountProbe).nameRequests,
          ),
        ).toBe(0);
      });
    },
  );
}
