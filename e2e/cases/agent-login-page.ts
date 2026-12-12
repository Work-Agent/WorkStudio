import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineCase } from '../runner/contract.ts';

interface Provider {
  id: string;
  configured?: boolean;
  authType?: string;
}

interface CommandResult {
  ok: boolean;
  data?: unknown;
  error?: { message: string };
}

/** 页面登录：打开登录页 → 供应商 302 回本机回调 → 主进程写库。 */
export default defineCase({
  id: 'agent.login-page',
  title: '全局登录和欢迎页随本机登录回调更新',
  tags: ['ci', 'playwright-only'],
  async run(ctx) {
    const providerState = async (): Promise<Provider | undefined> => {
      const providers = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'providers'),
      )) as Provider[] | null;
      return providers?.find((item) => item.id === 'simbalink');
    };

    const config = (await ctx.evaluate(() =>
      window.workStudio.subscribe('agent', 'modelsConfig'),
    )) as { providers: Record<string, Record<string, unknown>> };
    const original = config.providers['simbalink'];
    if (!original || (await providerState())?.configured) {
      throw new Error('登录回归需要隔离的未登录 Simbalink 配置');
    }
    const saveProvider = async (
      provider: Record<string, unknown>,
    ): Promise<void> => {
      const result = await ctx.evaluate(
        (value) =>
          window.workStudio.command('agent', 'providers', 'save', {
            providerId: 'simbalink',
            config: value,
          }),
        provider,
      );
      if (!result.ok) throw new Error(result.error.message);
    };
    const server = createServer((request, response) => {
      if (request.url?.startsWith('/login?')) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<title>测试登录</title>');
      } else if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'e2e-model' }] }));
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const otherDirectory = mkdtempSync(join(tmpdir(), 'work-studio-login-'));
    let otherWorkspace: string | null = null;
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('测试登录端口不可用');
      const origin = `http://127.0.0.1:${address.port}`;
      await saveProvider({
        ...original,
        loginUrl: origin + '/login',
        baseUrl: origin + '/v1',
      });

      const welcome = await ctx.waitForPage(
        /^(work:\/\/studio\/welcome|.*pages\/welcome\/index\.html)/,
      );
      await welcome.expect.visible('[data-testid="welcome-login-simbalink"]');
      otherWorkspace = await ctx.evaluate(async (path) => {
        const result = await window.workStudio.command(
          'workspace',
          'registry',
          'open',
          { path },
        );
        if (!result.ok) throw new Error(result.error.message);
        return (result.data as { id: string }).id;
      }, otherDirectory);
      await ctx.evaluate(async (id) => {
        const result = await window.workStudio.command(
          'shell',
          `${id}/views`,
          'open',
          {
            id: 'welcome',
            type: 'page',
            title: '欢迎',
            url: 'work://studio/welcome?login-test=second',
          },
        );
        if (!result.ok) throw new Error(result.error.message);
      }, otherWorkspace);
      const otherWelcome = await ctx.waitForPage(
        /^work:\/\/studio\/welcome\?login-test=second$/,
      );
      await otherWelcome.expect.visible(
        '[data-testid="welcome-login-simbalink"]',
      );
      await ctx.expect.attribute('global-account', 'data-signed-in', 'false');
      await ctx.expect.text('[data-testid="global-account"]', '登录');
      await ctx.clickTestId('global-account');
      const account = await ctx.waitForPage(
        /^work:\/\/studio\/settings\/account/,
      );
      await account.expect.visible('[data-testid="settings-account"]');
      await ctx.expect.poll(
        () =>
          account.evaluate(() => {
            const login = document.querySelector<HTMLButtonElement>(
              '[data-testid="settings-account"] button:not(:disabled)',
            );
            if (login?.textContent !== '登录 Simbalink') return false;
            login.click();
            return true;
          }),
        '账号设置没有可用的登录按钮',
      );

      const page = await ctx.waitForPage(
        new RegExp(`^http://127[.]0[.]0[.]1:${address.port}/login`),
      );
      const url = new URL(page.url());
      const redirectUri = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state');
      if (!redirectUri || !state) {
        throw new Error(`登录页缺少回调参数：${url.href}`);
      }

      // 模拟供应商登录成功后 302 回本机。
      const callback = new URL(redirectUri);
      callback.searchParams.set('state', state);
      callback.searchParams.set('access_token', 'e2e-page-token');
      callback.searchParams.set('display_name', '林晓');
      const response = await fetch(callback, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`回调失败：${response.status}`);

      await ctx.expect.poll(async () => {
        const provider = await providerState();
        return provider?.configured === true;
      }, '回调后供应商仍未写入凭证');
      await account.expect.text('[data-testid="settings-account"]', '已登录');
      await ctx.expect.attribute('global-account', 'data-signed-in', 'true');
      await ctx.expect.text('[data-testid="global-account"]', '账号');
      await ctx.expect.poll(
        async () =>
          (await ctx.windowUrls()).every(
            (url) => !url.startsWith(origin + '/login'),
          ),
        '凭证保存后授权页仍然打开',
      );
      await ctx.expect.text('resource-url-bar', '设置 · 账号');
      await ctx.expect.poll(
        () =>
          welcome.evaluate(
            () =>
              !document.querySelector(
                '[data-testid="welcome-login-simbalink"]',
              ),
          ),
        '登录后欢迎页仍提示登录',
      );
      await ctx.expect.poll(
        () =>
          otherWelcome.evaluate(
            () =>
              !document.querySelector(
                '[data-testid="welcome-login-simbalink"]',
              ),
          ),
        '第二个窗口没有同步登录状态',
      );

      for (const view of [welcome, otherWelcome]) {
        await view.expect.text('[data-testid="home-greeting"]', '林晓');
      }
      // 清理
      await account.evaluate(() => {
        const exit = [
          ...document.querySelectorAll<HTMLButtonElement>(
            '[data-testid="settings-account"] button',
          ),
        ].find((button) => button.textContent === '退出登录');
        if (!exit) throw new Error('账号设置未提供退出登录');
        exit.click();
      });
      await account.expect.text('[data-testid="settings-account"]', '未登录');
      await ctx.expect.attribute('global-account', 'data-signed-in', 'false');
      await welcome.expect.visible('[data-testid="welcome-login-simbalink"]');
      await otherWelcome.expect.visible(
        '[data-testid="welcome-login-simbalink"]',
      );

      for (const view of [welcome, otherWelcome]) {
        await ctx.expect.poll(
          () =>
            view.evaluate(() =>
              /^(凌晨|上午|中午|下午|晚上)好$/.test(
                document.querySelector('[data-testid="home-greeting"]')
                  ?.textContent ?? '',
              ),
            ),
          '注销后姓名未移除',
        );
      }

      // 没声明 loginUrl 的供应商不能走页面登录。
      const builtin = (await ctx.evaluate(() =>
        window.workStudio.command('agent', 'providers', 'openLogin', {
          providerId: 'anthropic',
        }),
      )) as CommandResult;
      if (builtin.ok || !/没有登录页/.test(builtin.error?.message ?? '')) {
        throw new Error(
          `内置供应商不应走页面登录：${builtin.ok ? 'ok' : builtin.error?.message}`,
        );
      }
    } finally {
      server.close();
      await saveProvider(original);
      if (otherWorkspace) {
        await ctx.evaluate(async (id) => {
          await window.workStudio.command('shell', 'windows', 'close', { id });
          await window.workStudio.command('workspace', 'registry', 'remove', {
            id,
          });
        }, otherWorkspace);
      }
      rmSync(otherDirectory, { recursive: true, force: true });
    }
  },
});
