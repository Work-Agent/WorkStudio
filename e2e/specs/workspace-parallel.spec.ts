import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { closeApp, launchApp } from '../support/fixtures.ts';

function reply(
  res: ServerResponse,
  step: string,
  args?: object,
  callId = step,
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const delta = args
    ? {
        tool_calls: [
          {
            id: callId,
            index: 0,
            type: 'function',
            function: { name: step, arguments: JSON.stringify(args) },
          },
        ],
      }
    : { content: step };
  for (const [content, finish_reason] of [
    [{ role: 'assistant' }, null],
    [delta, null],
    [{}, args ? 'tool_calls' : 'stop'],
  ]) {
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'test',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'parallel',
          choices: [{ index: 0, delta: content, finish_reason }],
        }) +
        '\n\n',
    );
  }
  res.end('data: [DONE]\n\n');
}

test('两个工作区同时执行 Agent，隔离同名文件、同站点登录、快照、授权和回复', async () => {
  const root = mkdtempSync(join(tmpdir(), 'titan-parallel-'));
  const [a, b] = ['CMP 管理平台', 'eSIM 管理平台'].map((name, i) => {
    const path = join(root, name),
      id = createHash('sha1').update(path).digest('hex').slice(0, 12);
    mkdirSync(path);
    mkdirSync(join(root, 'workspaces', id), { recursive: true });
    writeFileSync(
      join(root, 'workspaces', id, 'workspace.json'),
      JSON.stringify({ path, name }),
    );
    writeFileSync(join(path, 'test.txt'), 'private-' + i);
    return { id, name, path };
  }) as [
    { id: string; name: string; path: string },
    { id: string; name: string; path: string },
  ];
  const barrier = Promise.withResolvers<void>();
  const started = new Set<number>();
  const pending = new Set<number>();
  const finish = Promise.withResolvers<void>();
  const results = [new Map<string, string>(), new Map<string, string>()];
  let origin = '';
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.setHeader('Content-Type', 'text/html;charset=utf-8');
      return res.end(`<!doctype html><title>测试系统</title><main><h1>测试订单</h1><p id="info"></p><button id="save" onclick="document.body.dataset.result='ok'">提交订单</button></main>
   <script>if(location.search){localStorage.account=location.search.slice(1);document.cookie='account='+localStorage.account+'; path=/'}
   document.querySelector('#info').textContent='account-'+localStorage.account+' · '+document.cookie</script>`);
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages: { role: string; content: string; tool_call_id?: string }[];
    };
    const index = JSON.stringify(
      messages.filter((m) => m.role === 'user'),
    ).includes('eSIM')
      ? 1
      : 0;
    if (JSON.stringify(messages.at(-1)).includes('并行中止')) {
      pending.add(index);
      await finish.promise;
      if (!res.destroyed)
        reply(res, index ? 'eSIM 持续执行成功' : 'CMP 不应返回');
      return;
    }
    const last = messages.findLast((m) => m.role === 'tool');
    if (!last) {
      started.add(index);
      await barrier.promise;
      return reply(res, 'read', { ref: 'test.txt' });
    }
    results[index]!.set(last.tool_call_id!, last.content);
    switch (last.tool_call_id) {
      case 'read':
        return reply(
          res,
          'read',
          { ref: join(index ? a.path : b.path, 'test.txt') },
          'other',
        );
      case 'other':
        return reply(res, 'browser_open', { url: origin + '/order' });
      case 'browser_open':
        return reply(res, 'browser_save', {});
      case 'browser_save':
        return reply(res, 'browser_click', { selector: '#save', submit: true });
      default:
        return reply(res, index ? 'eSIM 测试已结束' : 'CMP 测试已结束');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无测试端口');
  origin = 'http://127.0.0.1:' + address.port;
  const write = (name: string, v: unknown) =>
    writeFileSync(join(root, name + '.json'), JSON.stringify(v));
  write('windows', { workspaceId: a.id });
  const legacy = join(
    root,
    'workspaces',
    b.id,
    'sites',
    'legacy.example',
    'saved.md',
  );
  mkdirSync(join(legacy, '..'), { recursive: true });
  writeFileSync(legacy, 'B 的历史记录');
  mkdirSync(join(root, 'web-cache'));
  write('web-cache/' + 'a'.repeat(40), {
    title: '历史记录',
    url: 'https://legacy.example/saved',
    capturedAt: 1,
    markdown: 'B 的历史记录',
    fileRef: pathToFileURL(legacy).href,
  });
  write('models', {
    providers: {
      fixture: {
        baseUrl: origin + '/v1',
        api: 'openai-completions',
        models: [{ id: 'parallel', name: '本地并行测试' }],
      },
    },
  });
  write('auth', { fixture: { type: 'api_key', key: 'fixture' } });
  write('settings', {
    defaultProvider: 'fixture',
    defaultModel: 'parallel',
    workspaceStudio: { updateMode: 'manual', proxy: { type: 'direct' } },
  });
  const fixture = await launchApp(root);
  const { app } = fixture;
  try {
    const pageFor = async (ws: string, type: string) => {
      let found: Page | undefined;
      await expect
        .poll(async () => {
          for (const p of app.windows()) {
            if (
              p.url() === 'work://studio/' + type &&
              (await p.evaluate(() => window.workStudio.workspaceId)) === ws
            ) {
              found = p;
              return true;
            }
          }
          return false;
        })
        .toBe(true);
      return found!;
    };
    const shellA = await pageFor(a.id, 'shell'),
      menuA = await pageFor(a.id, 'overlay');
    await shellA.getByTestId('workspace-select').click();
    await menuA.getByTestId('workspace-window-' + b.id).click();
    const shellB = await pageFor(b.id, 'shell'),
      menuB = await pageFor(b.id, 'overlay');
    const nativeCount = () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    await expect.poll(nativeCount).toBe(2);
    await shellB.getByTestId('workspace-select').click();
    await menuB.getByText('浏览器环境', { exact: false }).first().click();
    await menuB.getByRole('button', { name: /独立浏览器环境/ }).click();
    await expect(menuB.getByTestId('workspace-menu')).toHaveCount(0);
    expect(
      JSON.parse(
        readFileSync(join(root, 'workspaces', b.id, 'workspace.json'), 'utf8'),
      ).isolatedBrowser,
    ).toBe(true);
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.setSize(780, 760);
    });
    await expect.poll(() => shellB.evaluate(() => window.innerWidth)).toBe(780);
    await expect(shellB.getByTestId('workspace-name')).toHaveText(b.name);
    await expect(shellB.getByTestId('workspace-search-input')).toBeHidden();
    await shellB.getByTestId('sidebar-toggle').click();
    await expect(shellB.getByTestId('workspace-search-input')).toBeVisible();
    await expect(shellA.getByTestId('workspace-search-input')).toBeHidden();
    await shellB.getByTestId('sidebar-toggle').click();
    await expect(shellB.getByTestId('workspace-search-input')).toBeHidden();
    const assistantA = await pageFor(a.id, 'assistant'),
      assistantB = await pageFor(b.id, 'assistant');
    const skills = async (p: Page) =>
      p.evaluate(
        async () =>
          (
            (await window.workStudio.subscribe('agent', 'skills')) as {
              active: string[];
            }
          ).active,
      );
    const original = await skills(shellB);
    const changed = await shellA.evaluate(() =>
      window.workStudio.command('agent', 'skills', 'setActive', {
        names: ['only-in-A'],
      }),
    );
    expect(changed.ok).toBe(true);
    expect(await skills(shellA)).toEqual(['only-in-A']);
    expect(await skills(shellB)).toEqual(original);
    for (const [i, page] of [shellA, shellB].entries()) {
      const result = await page.evaluate(
        (url) =>
          window.workStudio.command(
            'browser',
            window.workStudio.workspaceId + '/tabs',
            'open',
            { url },
          ),
        origin + '/login?' + i,
      );
      expect(result.ok).toBe(true);
      await expect
        .poll(() =>
          app.windows().some((tab) => tab.url() === origin + '/login?' + i),
        )
        .toBe(true);
      const tab = app
        .windows()
        .find((tab) => tab.url() === origin + '/login?' + i)!;
      await expect(tab.locator('#info')).toContainText('account=' + i);
    }
    const refused = await shellB.evaluate(() =>
      window.workStudio.command('workspace', 'registry', 'setBrowser', {
        isolated: false,
      }),
    );
    expect(refused.ok).toBe(false);
    const send = async (p: Page, text: string) => {
      await p.locator('textarea').fill(text);
      await p
        .getByRole('button', { name: '发送（Enter）', exact: true })
        .click();
    };
    await send(assistantA, 'CMP 套餐订购回归测试');
    await send(assistantB, 'eSIM 卡激活流程测试');
    await expect.poll(() => started.size).toBe(2);
    await expect(shellA.getByTestId('workspace-activity')).toContainText(
      '2 运行中',
    );
    barrier.resolve();
    const cardA = assistantA.getByTestId('permission-card'),
      cardB = assistantB.getByTestId('permission-card');
    await expect(cardA).toBeVisible({ timeout: 18000 });
    await expect(cardB).toBeVisible();
    await expect(shellB.getByTestId('workspace-activity')).toContainText(
      '2 待确认',
    );
    const blocked = await shellB.evaluate(
      (other) =>
        window.workStudio.command('agent', other + '/sessions', 'abort', {}),
      a.id,
    );
    expect(blocked.ok).toBe(false);
    await shellB.getByTestId('workspace-activity').click();
    await expect(
      menuB.getByTestId('workspace-menu').getByText('待确认'),
    ).toHaveCount(2);
    await menuB.getByRole('button', { name: /CMP 管理平台/ }).click();
    const activeId = () =>
      app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
        const view = BrowserWindow.getFocusedWindow()
          ?.contentView.children.at(-1)
          ?.children.find(
            (v): v is Electron.WebContentsView =>
              v instanceof WebContentsView &&
              v.webContents.getURL() === 'work://studio/shell',
          );
        return view?.webContents.executeJavaScript(
          'window.workStudio.workspaceId',
        );
      });
    await expect.poll(activeId).toBe(a.id);
    await expect.poll(nativeCount).toBe(2);
    await cardA.locator('[data-permission=once]').click();
    await expect(assistantA.getByText('CMP 测试已结束')).toBeVisible();
    await expect(cardB).toBeVisible();
    await expect(shellB.getByTestId('workspace-activity')).toContainText(
      '1 待确认',
    );
    await cardB.locator('[data-permission-deny]').click();
    await expect(assistantB.getByText('eSIM 测试已结束')).toBeVisible();
    await expect(assistantA.locator('body')).not.toContainText(
      'eSIM 测试已结束',
    );
    await expect(assistantB.locator('body')).not.toContainText(
      'CMP 测试已结束',
    );
    for (const [i, p] of [shellA, shellB].entries()) {
      expect(results[i]!.get('read')).toContain('private-' + i);
      expect(results[i]!.get('read')).not.toContain('private-' + (1 - i));
      expect(results[i]!.get('other')).toContain('路径不在工作区');
      const saved = await p.evaluate(async () => {
        const result = await window.workStudio.command(
          'web',
          'web',
          'list',
          {},
        );
        if (!result.ok) throw new Error(result.error.message);
        return result.data as { ref: string }[];
      });
      expect(saved).toHaveLength(1 + i);
      expect(
        saved.some((item) => item.ref === pathToFileURL(legacy).href),
      ).toBe(i === 1);
      const path = fileURLToPath(saved[0]!.ref);
      expect(path).toContain(
        join('workspaces', i === 0 ? a.id : b.id, 'sites'),
      );
      const doc = readFileSync(path, 'utf8');
      expect(doc).toContain('account-' + i);
      expect(doc).toContain('account=' + i);
      expect(doc).not.toContain('account-' + (1 - i));
    }
    const rejected = await shellA.evaluate(
      ({ url, ref }) =>
        window.workStudio.command('web', 'web', 'save', { url, ref }),
      {
        url: origin + '/order',
        ref: pathToFileURL(join(b.path, 'test.txt')).href,
      },
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok)
      expect(rejected.error.message).toContain('路径不在工作区');
    expect(readFileSync(join(b.path, 'test.txt'), 'utf8')).toBe('private-1');
    const pages = app.windows().filter((p) => p.url() === origin + '/order');
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      const { account, submitted } = await page.evaluate(() => ({
        account: localStorage.account,
        submitted: document.body.dataset.result,
      }));
      expect(submitted).toBe(account === '0' ? 'ok' : undefined);
    }
    await shellA.getByTestId('workspace-select').click();
    await menuA.getByTestId('workspace-window-' + b.id).click();
    expect(await nativeCount()).toBe(2);
    await expect.poll(activeId).toBe(b.id);
    await send(assistantA, 'CMP 并行中止');
    await send(assistantB, 'eSIM 并行中止');
    await expect.poll(() => pending.size).toBe(2);
    await expect(shellA.getByTestId('workspace-activity')).toContainText(
      '2 运行中',
    );
    const abort = await shellA.evaluate(() =>
      window.workStudio.command(
        'agent',
        window.workStudio.workspaceId + '/sessions',
        'abort',
        {},
      ),
    );
    expect(abort.ok).toBe(true);
    await expect(shellB.getByTestId('workspace-activity')).toContainText(
      '1 运行中',
    );
    await app.evaluate(async ({ BrowserWindow, WebContentsView }, ws) => {
      for (const win of BrowserWindow.getAllWindows()) {
        const view = win.contentView.children
          .at(-1)
          ?.children.find(
            (v): v is Electron.WebContentsView =>
              v instanceof WebContentsView &&
              v.webContents.getURL() === 'work://studio/shell',
          );
        if (
          (await view?.webContents.executeJavaScript(
            'window.workStudio.workspaceId',
          )) === ws
        ) {
          win.close();
          return;
        }
      }
    }, b.id);
    await expect.poll(nativeCount).toBe(1);
    await expect(shellA.getByTestId('workspace-activity')).toContainText(
      '1 运行中',
    );
    finish.resolve();
    await expect(assistantB.getByText('eSIM 持续执行成功')).toBeVisible();
    await expect(assistantA.locator('body')).not.toContainText('CMP 不应返回');
    await shellA.getByTestId('workspace-select').click();
    await menuA.getByTestId('workspace-window-' + b.id).click();
    await expect.poll(nativeCount).toBe(2);
    await expect.poll(activeId).toBe(b.id);
    await expect(assistantB.getByText('eSIM 持续执行成功')).toBeVisible();
  } finally {
    finish.resolve();
    barrier.resolve();
    await closeApp(fixture, true, true);
    server.closeAllConnections();
    server.close();
  }
});
