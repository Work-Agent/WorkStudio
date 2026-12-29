import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';

const model = 'browser-test-model';
const provider = 'browser-test';
const finalReply = '已将设备接入指南保存到「已保存网页」。';
const hiddenReasoning = 'PRIVATE_TEST_THOUGHT';

function streamReply(
  response: ServerResponse,
  reply: { name: string; args: object; id: string } | string,
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta: object, finish_reason: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({
        id: 'local-browser-demo',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`,
    );
  send({ role: 'assistant', reasoning_content: hiddenReasoning });
  if (typeof reply === 'string') {
    send({ content: reply });
    send({}, 'stop');
  } else {
    send({
      tool_calls: [
        {
          index: 0,
          id: reply.id,
          type: 'function',
          function: { name: reply.name, arguments: JSON.stringify(reply.args) },
        },
      ],
    });
    send({}, 'tool_calls');
  }
  response.end('data: [DONE]\n\n');
}

function configureModel(directory: string, origin: string) {
  const workspace = join(directory, '客户交付');
  const metadata = join(directory, 'workspaces', 'delivery');
  mkdirSync(workspace);
  mkdirSync(metadata, { recursive: true });
  writeFileSync(
    join(metadata, 'workspace.json'),
    JSON.stringify({ name: '客户交付', path: workspace }),
  );
  writeFileSync(
    join(directory, 'windows.json'),
    JSON.stringify({ workspaceId: 'delivery' }),
  );
  writeFileSync(join(workspace, '交付验收记录.md'), '# 交付验收记录');
  writeFileSync(join(workspace, '终端交付计划.csv'), '城市,数量\n杭州,200\n');
  writeFileSync(
    join(directory, 'models.json'),
    JSON.stringify({
      providers: {
        [provider]: {
          baseUrl: origin + '/v1',
          api: 'openai-completions',
          models: [{ id: model, name: '本地演示模型', reasoning: true }],
        },
      },
    }),
  );
  writeFileSync(
    join(directory, 'auth.json'),
    JSON.stringify({
      [provider]: { type: 'api_key', key: 'local-fixture-key' },
    }),
  );
  writeFileSync(
    join(directory, 'settings.json'),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      workspaceStudio: { updateMode: 'manual', proxy: { type: 'direct' } },
    }),
  );
}

async function capture(
  fixture: Awaited<ReturnType<typeof launchApp>>,
  name: string,
) {
  const output = process.env['WORKSTUDIO_BROWSER_DEMO_DIR'];
  if (!output || process.platform !== 'darwin') return;
  const windowId = await fixture.app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.getMediaSourceId().split(':')[1],
  );
  if (!windowId) throw new Error('No WorkStudio window');
  execFileSync('/usr/sbin/screencapture', [
    '-x',
    '-o',
    '-l',
    windowId,
    join(output, name),
  ]);
}

test('助手逐步展示网页操作，完成后可打开只读快照', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ws-assistant-browser-'));
  const steps: string[] = [];
  const allowSaving = Promise.withResolvers<void>();
  let origin: string;
  let tabId = '';
  const server = createServer(async (request, response) => {
    if (request.url === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{
          role: string;
          content: string;
          tool_call_id?: string;
        }>;
      };
      const tool = input.messages
        .filter((entry) => entry.role === 'tool')
        .at(-1);
      if (!tool) {
        steps.push('open');
        streamReply(response, {
          name: 'browser_open',
          id: 'call_open',
          args: { url: origin + '/' },
        });
      } else if (tool.tool_call_id === 'call_open') {
        tabId = /id=(browser-[0-9]+)/.exec(tool.content)?.[1] ?? '';
        if (!tabId) return response.writeHead(400).end();
        steps.push('click');
        streamReply(response, {
          name: 'browser_click',
          id: 'call_click',
          args: { id: tabId, selector: '#open-guide' },
        });
      } else if (tool.tool_call_id === 'call_click') {
        await allowSaving.promise;
        steps.push('save');
        streamReply(response, {
          name: 'browser_save',
          id: 'call_save',
          args: { id: tabId },
        });
      } else if (
        tool.tool_call_id === 'call_save' &&
        tool.content.includes('sites://')
      ) {
        steps.push('answer');
        streamReply(response, finalReply);
      } else {
        response.writeHead(400).end();
      }
      return;
    }
    const guide = request.url === encodeURI('/产品文档/设备集成/setup');
    const title = guide ? '设备接入指南' : '设备文档';
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
      <style>body {margin:0;background:#fff;color:#243139;font:15px/1.65 system-ui}
      article{max-width:540px;margin:40px auto;padding:0 28px}
      header{color:#287767;font-size:13px;font-weight:600}
      h1{font-size:29px;line-height:1.3;margin:19px 0 6px}
      h2{font-size:16px;margin-bottom:2px}
      p{margin:0 0 12px;color:#4a5b66}
      section{padding:13px 0 7px;border-bottom:1px solid #dfe6e6}
      a{display:inline-block;margin-top:12px;color:#176e61}</style></head>
      <body><article><header>设备文档 / 设备集成</header><h1>${title}</h1>${
        guide
          ? '<p>注册设备、完成连接验证并查看第一条上报数据。</p><section><h2>接入前准备</h2><p>准备设备编号，确认设备已联网。</p></section><section><h2>注册并验证设备</h2><p>在控制台添加设备，完成连接测试。</p></section><section><h2>检查数据上报</h2><p>在设备详情中查看最近一条上报记录。</p></section>'
          : '<p>将设备接入平台，验证连接并查看上报数据。</p><a href="/产品文档/设备集成/setup" id="open-guide">设备接入指南</a>'
      }</article></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No fixture port');
  origin = `http://127.0.0.1:${address.port}`;

  configureModel(directory, origin);

  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    fixture = await launchApp(directory);
    const shell = await shellWindow(fixture.app);
    const assistant = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/assistant$/,
    );
    const progress = assistant.getByTestId('assistant-progress');
    const openSaved = assistant.getByRole('button', {
      name: '打开已保存网页',
      exact: true,
    });
    const input = assistant.locator('textarea');
    await expect(input).toBeEnabled();
    const home = await windowByUrl(fixture.app, /studio\/welcome$/);
    await expect(home.getByText('交付验收记录.md')).toBeVisible();
    await capture(fixture, 'workstudio-home.png');
    await input.fill('在浏览器里找到设备接入指南，帮我把这页保存下来。');
    await assistant
      .getByRole('button', { name: '发送（Enter）', exact: true })
      .click();

    const guide = await windowByUrl(fixture.app, /\/setup$/);
    await expect(
      guide.getByRole('heading', { name: '设备接入指南' }),
    ).toBeVisible();
    await expect(assistant.getByTestId('browser-steps')).toContainText(
      '点击「设备接入指南」',
    );
    await expect(shell.getByRole('button', { name: '停止操作' })).toBeVisible();
    await expect(progress).toHaveCount(1);
    await expect(progress).toHaveText('正在浏览网页…');
    await expect(openSaved).toHaveCount(0);
    await expect(assistant.locator('body')).not.toContainText(
      /思考过程|browser_open|browser_click|PRIVATE_TEST_THOUGHT|#open-guide/,
    );

    await capture(fixture, 'workstudio-browser-in-progress.png');

    allowSaving.resolve();
    await expect(openSaved).toHaveCount(1);
    await expect(openSaved).toBeVisible();
    await expect(openSaved).toContainText('设备接入指南');
    await expect(openSaved).toContainText('网页快照');
    await expect(assistant.getByText(finalReply)).toBeVisible();
    await expect(progress).toHaveCount(0);
    await expect(assistant.locator('body')).not.toContainText(
      /思考过程|browser_save|PRIVATE_TEST_THOUGHT|sites:\/\//,
    );
    await expect(assistant.getByTestId('browser-history')).not.toHaveAttribute(
      'open',
      '',
    );
    await expect(assistant.getByTestId('browser-history')).toContainText(
      '3 步',
    );
    expect(steps).toEqual(['open', 'click', 'save', 'answer']);

    const savedToggle = shell.getByTestId('saved-webpages-toggle');
    if ((await savedToggle.getAttribute('aria-expanded')) === 'false')
      await savedToggle.click();
    await expect(shell.getByTestId('snapshots-row')).toContainText(
      '设备接入指南',
    );
    const folders = shell.getByTestId('snapshots-folder');
    await expect(folders).toHaveText(['产品文档', '设备集成']);
    await folders.first().click();
    await expect(shell.getByTestId('snapshots-row')).toHaveCount(0);
    await folders.first().click();
    await expect(shell.getByTestId('snapshots-row')).toBeVisible();
    await capture(fixture, 'workstudio-browser-saved.png');
    await openSaved.click();
    const editor = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/snapshot\?/,
    );
    await expect(editor.locator('body')).toContainText('准备设备编号');
    await expect(editor.locator('body')).toContainText('检查数据上报');
    await expect(editor.getByText('只读快照')).toBeVisible();
    await expect(shell.getByTestId('snapshots-row')).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(editor.getByTestId('snapshot-body')).not.toContainText(
      '可访问性结构',
    );
    await capture(fixture, 'workstudio-snapshot.png');
    await shell.evaluate(() =>
      window.workStudio.command('shell', 'appearance', 'set', {
        source: 'light',
      }),
    );
    await expect
      .poll(() =>
        editor.evaluate(
          () => getComputedStyle(document.documentElement).colorScheme,
        ),
      )
      .toBe('light');
    await capture(fixture, 'workstudio-snapshot-light.png');
    await editor.getByTestId('snapshot-compare').click();
    await expect(input).toHaveValue(/读取所附网页快照/);
    await expect(
      assistant
        .locator('[data-file-name="设备接入指南"]')
        .filter({ has: assistant.getByRole('button') }),
    ).toBeVisible();
    await input.fill('保留手动草稿');
    await assistant.getByRole('button', { name: '与实时网页对比' }).click();
    await expect(input).toHaveValue('保留手动草稿');
    await editor.getByTestId('snapshot-open-live').click();
    await expect(shell.getByTestId('resource-url-bar')).toContainText('/setup');
    await expect(shell.getByTestId('snapshots-row')).not.toHaveAttribute(
      'aria-current',
      'page',
    );
    await assistant.reload();
    await expect(openSaved).toHaveCount(1);
    await expect(assistant.getByText(finalReply)).toBeVisible();
  } finally {
    allowSaving.resolve();
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(directory, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
  }
});

test('真实网页输入、高亮、上传授权与表单提交相互独立', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-agent-web-confirm-'));
  const file = join(dir, '客户交付', '终端交付计划.csv');
  let origin = '';
  const upload = {
    name: 'browser_upload',
    args: { selector: '#file', files: [file] },
  };
  const queue = [
    { name: 'browser_open', args: { url: '' } },
    { name: 'browser_type', args: { selector: '#city', text: '杭州' } },
    { name: 'browser_click', args: { selector: '#search' } },
    { name: 'browser_highlight', args: { selector: '#result' } },
    '已核对杭州的发货计划。',
    upload,
    '已取消文件选择。',
    upload,
    '目标已变化。',
    upload,
    { name: 'browser_click', args: { selector: '#submit' } },
    '本次操作已结束。',
    upload,
    '已取消原任务的文件选择。',
    upload,
  ];
  const beforeClick = Promise.withResolvers<void>();
  const afterClick = Promise.withResolvers<void>();
  let seq = 0;
  const toolResults: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const reply = JSON.parse(raw).messages.at(-1);
      if (reply.role === 'tool') toolResults.push(String(reply.content));
      if (seq === 2) await beforeClick.promise;
      if (seq === 3) await afterClick.promise;
      const action = queue[seq++];
      if (!action) return res.writeHead(400).end();
      if (typeof action === 'string') streamReply(res, action);
      else
        streamReply(res, {
          ...action,
          args:
            action.name === 'browser_open'
              ? { url: origin + '/delivery' }
              : action.args,
          id: 'web-action-' + seq,
        });
      return;
    }
    // 本地模型可在网站返回首屏之前立即给出输入指令。
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.write('<!doctype html><title>交付系统</title>');
    if (req.url === '/delivery')
      await new Promise((resolve) => setTimeout(resolve, 300));
    res.end(`
   <style>
   body{margin:0;font:14px/1.6 system-ui;background:#f4f7fa;color:#20354b}
   header{background:#19324a;color:white;padding:16px 24px;font-size:16px;font-weight:600}
   main{padding:20px 24px}section{background:white;border-radius:8px;border:1px solid #dfe6ef;margin:16px 0;padding:18px}
   input,button{font:inherit;border-radius:5px;padding:6px 12px;border:1px solid #ccd7df;margin:0 6px}
   button{background:#087a79;color:white;border-color:#087a79}table{width:100%;border-collapse:collapse;text-align:left}
   th,td{padding:13px 10px;border-bottom:1px solid #e7edf2}th{background:#f3f7f9}
   </style><header>远航交付系统</header><main>交付管理　／　发货计划
   <h2>终端发货清单</h2><section><label>交付地<input id="city"></label><button id="search" onclick="document.querySelector('#result').hidden=false">查询</button></section>
   <section><table><tr><th>发货单号</th><th>交付地</th><th>计划发货日</th><th>数量</th></tr>
   <tr hidden id="result"><td>FH-1217-02</td><td>杭州</td><td>2026-12-17</td><td>200 台</td></tr></table></section>
   <section><h3>导入发货计划</h3><form onsubmit="event.preventDefault();document.title='已提交'">
   <input type=file id="file"><button id="submit">提交导入</button></form></section></main>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未启动本地测试站点');
  origin = 'http://127.0.0.1:' + addr.port;
  configureModel(dir, origin);
  const f = await launchApp(dir);
  try {
    const shell = await shellWindow(f.app);
    await shell.evaluate(() =>
      window.workStudio.command('shell', 'appearance', 'set', {
        source: 'light',
      }),
    );
    await expect
      .poll(() =>
        shell.evaluate(
          () => getComputedStyle(document.documentElement).colorScheme,
        ),
      )
      .toBe('light');
    const assistant = await windowByUrl(f.app, /^work:\/\/studio\/assistant$/);
    const send = async (text: string) => {
      await assistant.locator('textarea').fill(text);
      await assistant
        .getByRole('button', { name: '发送（Enter）', exact: true })
        .click();
    };
    const pending = assistant.getByTestId('permission-card');
    const permit = pending.locator('[data-permission=once]');
    const deny = pending.locator('[data-permission-deny]');
    await send('查看交付系统里的杭州发货计划，标出需要核对的订单。');
    const page = await windowByUrl(f.app, /\/delivery$/);
    await expect.poll(() => toolResults.length).toBeGreaterThanOrEqual(2);
    expect(toolResults[1]).toContain('typed: #city');
    await expect(page.locator('#city')).toHaveValue('杭州');
    beforeClick.resolve();
    await page
      .locator('[data-titan-marker="click"]')
      .waitFor({ state: 'attached' });
    await expect(assistant.getByTestId('browser-steps')).toContainText(
      '点击「查询」',
    );
    await capture(f, 'workstudio-query.png');
    await expect(page.locator('#result')).toBeVisible();
    afterClick.resolve();
    await expect(
      page.locator('[data-titan-marker="highlight"]'),
    ).toBeAttached();
    await expect(assistant.getByText('已核对杭州的发货计划。')).toBeVisible();
    await capture(f, 'workstudio-highlight.png');
    await shell.getByRole('button', { name: '取消高亮' }).click();
    await expect(page.locator('[data-titan-marker]')).toHaveCount(0);
    await send('请把终端交付计划上传到交付系统。');
    await expect(pending).toContainText(origin);
    await expect(pending).toContainText('终端交付计划.csv');
    await expect(pending.locator('[data-permission]')).toHaveCount(3);
    await expect(pending.locator('[data-permission="session"]')).toContainText(
      '本会话始终允许',
    );
    await expect(pending.locator('[data-permission="always"]')).toContainText(
      '始终允许',
    );
    await expect(page.locator('#file')).toHaveValue('');
    await expect(shell.getByTestId('web-activity')).toContainText('等待确认');
    await capture(f, 'workstudio-file-permission.png');
    await deny.click();
    await expect(assistant.getByText('已取消文件选择。')).toBeVisible();
    await expect(page.locator('#file')).toHaveValue('');
    await send('重新打开上传操作。');
    await expect(pending).toBeVisible();
    await page
      .locator('#file')
      .evaluate((el) => el.replaceWith(el.cloneNode()));
    await permit.click();
    await expect(assistant.getByText('目标已变化。')).toBeVisible();
    expect(toolResults.at(-1)).toContain('页面或操作目标已变化');
    await expect(page.locator('#file')).toHaveValue('');
    await send('上传计划，提交前再次确认。');
    await expect(pending).toContainText('终端交付计划.csv');
    await permit.click();
    await expect(page.locator('#file')).toHaveValue(/终端交付计划\.csv$/);
    await expect(pending).toContainText('提交导入');
    await expect(page).toHaveTitle('交付系统');
    await deny.click();
    await expect(assistant.getByText('本次操作已结束。')).toBeVisible();
    expect(toolResults.at(-2)).toContain('server receipt unverified');
    expect(toolResults.at(-1)).toContain('未获得本次操作授权');
    await expect(page).toHaveTitle('交付系统');
    await page.locator('#file').setInputFiles([]);
    await send('打开上传选项，稍后再决定。');
    await expect(pending).toBeVisible();
    await shell.getByTestId('workspace-new-task').click();
    await expect(pending).toHaveCount(0);
    await expect(page.locator('[data-titan-marker]')).toHaveCount(0);
    await expect(page.locator('#file')).toHaveValue('');
    await expect.poll(() => toolResults.at(-1)).toContain('未获得本次操作授权');
    await expect.poll(() => seq).toBe(queue.length - 1);
    await send('查看上传选项，等待我确认。');
    await expect(pending).toBeVisible();
    await f.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.isVisible())
        ?.setContentSize(960, 680);
    });
    await expect.poll(() => shell.evaluate(() => innerWidth)).toBe(960);
    await expect(permit).toBeInViewport();
    await expect(deny).toBeInViewport();
    await expect(
      shell.getByRole('button', { name: '停止操作' }),
    ).toBeInViewport();
    await expect(page.locator('#file')).toBeInViewport();
    await capture(f, 'workstudio-narrow.png');
    await shell.getByRole('button', { name: '停止操作' }).click();
    await expect(pending).toHaveCount(0);
    await expect(page.locator('[data-titan-marker]')).toHaveCount(0);
    await expect(page.locator('#file')).toHaveValue('');
    await expect(assistant.getByTestId('assistant-progress')).toHaveCount(0);
  } finally {
    beforeClick.resolve();
    afterClick.resolve();
    await closeApp(f, true, true);
    server.closeAllConnections();
    server.close();
  }
});

test('网页操作确认支持本会话允许和全部允许设置', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ws-agent-web-grants-'));
  let origin = '';
  const queue: Array<{ name: string; args: Record<string, unknown> } | string> =
    [
      { name: 'browser_open', args: { url: '' } },
      {
        name: 'browser_click',
        args: { selector: '#save', submit: true },
      },
      '第一次已保存。',
      {
        name: 'browser_click',
        args: { selector: '#save', submit: true },
      },
      '第二次已保存。',
      {
        name: 'browser_click',
        args: { selector: '#save', submit: true },
      },
      '第三次已保存。',
      {
        name: 'browser_click',
        args: { selector: '#save', submit: true },
      },
      '第四次已保存。',
    ];
  let seq = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const action = queue[seq++];
      if (!action) return res.writeHead(400).end();
      if (typeof action === 'string') streamReply(res, action);
      else
        streamReply(res, {
          ...action,
          args:
            action.name === 'browser_open'
              ? { url: origin + '/write' }
              : action.args,
          id: 'grant-action-' + seq,
        });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>写入测试</title>
      <button id="save" type="button">保存</button>
      <div id="count">0</div>
      <script>
        let n = 0;
        document.getElementById('save').addEventListener('click', () => {
          n += 1;
          document.getElementById('count').textContent = String(n);
        });
      </script>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未启动本地测试站点');
  origin = 'http://127.0.0.1:' + addr.port;
  configureModel(directory, origin);
  const f = await launchApp(directory);
  try {
    const shell = await shellWindow(f.app);
    const assistant = await windowByUrl(f.app, /^work:\/\/studio\/assistant$/);
    const send = async (text: string) => {
      await assistant.locator('textarea').fill(text);
      await assistant
        .getByRole('button', { name: '发送（Enter）', exact: true })
        .click();
    };
    const pending = assistant.getByTestId('permission-card');

    await send('保存一次');
    const page = await windowByUrl(f.app, /\/write$/);
    await expect(pending).toBeVisible();
    await pending.locator('[data-permission="session"]').click();
    await expect(assistant.getByText('第一次已保存。')).toBeVisible();
    await expect(page.locator('#count')).toHaveText('1');
    await expect(pending).toHaveCount(0);

    // 同一会话内再次写入：不再弹确认卡。
    await send('再保存一次');
    await expect(assistant.getByText('第二次已保存。')).toBeVisible();
    await expect(page.locator('#count')).toHaveText('2');
    await expect(pending).toHaveCount(0);

    // 新会话不继承旧会话的「本会话始终允许」，选择「始终允许」写入设置。
    await shell.getByTestId('workspace-new-task').click();
    await assistant.locator('textarea').waitFor({ state: 'visible' });
    await send('新会话保存');
    await expect(pending).toBeVisible();
    await pending.locator('[data-permission="always"]').click();
    await expect(assistant.getByText('第三次已保存。')).toBeVisible();
    await expect(page.locator('#count')).toHaveText('3');
    const preferences = await shell.evaluate(async () => {
      return (await window.workStudio.subscribe('settings', 'preferences')) as {
        webActionConfirm?: boolean;
      };
    });
    expect(preferences.webActionConfirm).toBe(false);

    // 设置里的全部允许生效：后续写入直接执行。
    await send('全部允许后再保存');
    await expect(assistant.getByText('第四次已保存。')).toBeVisible();
    await expect(page.locator('#count')).toHaveText('4');
    await expect(pending).toHaveCount(0);
  } finally {
    await closeApp(f, true, true);
    server.closeAllConnections();
    server.close();
  }
});

test('已保存网页和助手定位指定单据，工具之间换单后阻止输入和点击', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-agent-record-'));
  const results: string[] = [];
  const next = Promise.withResolvers<void>();
  let redirect = false;
  const queue: Array<{ name: string; args: Record<string, unknown> }> = [];
  let seq = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const reply = JSON.parse(raw).messages.at(-1);
      if (reply.role === 'tool') results.push(String(reply.content));
      if (seq === 3) await next.promise;
      const action = queue[seq++];
      streamReply(
        res,
        action ? { ...action, id: 'record-' + seq } : '核对结束。',
      );
      return;
    }
    if (redirect && req.url === '/detail?id=B') {
      res.writeHead(302, { location: '/detail?id=A' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>核对单据</title><article>
      <h1></h1><input id="note"><button id="check">核对</button><output></output>
      <script>
        const current = () => location.hash.slice(1) || new URLSearchParams(location.search).get('id');
        const show = () => {
          document.querySelector('h1').textContent = '当前单据 ' + current();
          document.querySelector('input').value = '';
          document.querySelector('output').textContent = '';
        };
        show();
        window.onhashchange = show;
        const record = (action) => sessionStorage.events = (sessionStorage.events || '') + current() + ':' + action + ';';
        document.querySelector('input').oninput = () => record('input');
        document.querySelector('button').onclick = () => {
          record('click');
          document.querySelector('output').textContent = current() + '/' + document.querySelector('input').value;
        };
      </script></article>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未启动本地单据站点');
  const origin = 'http://127.0.0.1:' + addr.port;
  configureModel(dir, origin);
  const fixture = await launchApp(dir);
  try {
    const shell = await shellWindow(fixture.app);
    const assistant = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/assistant$/,
    );
    const command = (action: string, args: Record<string, string>) =>
      shell.evaluate(
        async ({ action, args }) => {
          const result =
            action === 'open'
              ? await window.workStudio.command(
                  'browser',
                  `${window.workStudio.workspaceId}/tabs`,
                  action,
                  args,
                )
              : await window.workStudio.command('web', 'web', action, args);
          if (!result.ok) throw new Error(result.error.message);
          return result.data as { id: string; url: string; ref: string };
        },
        { action, args },
      );
    const url = (id: string) => origin + '/detail?id=' + id;
    await command('open', { url: url('B') });
    const page = await windowByUrl(fixture.app, /\/detail\?id=B$/);
    const current = (id: string) =>
      expect(page.locator('h1')).toHaveText('当前单据 ' + id);
    await current('B');
    const { ref } = await command('captureActive', {});
    await command('open', { url: url('A') });
    await current('A');
    const first = await command('captureActive', {});
    expect(first.ref).not.toBe(ref);
    expect((await command('doc', { ref })).url).toBe(url('B'));
    expect((await command('doc', { ref: first.ref })).url).toBe(url('A'));
    const opened = await command('openLive', { ref });
    expect(opened.url).toBe(url('B'));
    expect(page.url()).toBe(url('B'));
    await command('open', { url: url('B') + '#D' });
    await current('D');
    const hash = await command('captureActive', {});
    expect(hash.ref).not.toBe(ref);
    await command('openLive', { ref: first.ref });
    await current('A');
    await command('recrawl', { ref: hash.ref, url: url('B') + '#D' });
    expect((await command('doc', { ref: hash.ref })).url).toBe(url('B') + '#D');
    expect((await command('doc', { ref })).url).toBe(url('B'));
    await current('A');

    const click = { name: 'browser_click', args: { selector: '#check' } };
    const type = {
      name: 'browser_type',
      args: { selector: '#note', text: '仅写入乙单' },
    };
    queue.push(
      { name: 'browser_open', args: { ref } },
      type,
      click,
      type,
      click,
      { name: 'browser_open', args: { ref: hash.ref } },
      type,
      { name: 'browser_click', args: { selector: '#check', submit: true } },
      { name: 'browser_open', args: { ref } },
      type,
    );
    await assistant.locator('textarea').fill('打开已保存的乙单并核对备注');
    await assistant
      .getByRole('button', { name: '发送（Enter）', exact: true })
      .click();
    await expect.poll(() => results.length).toBe(3);
    expect(results[0]).toContain(url('B'));
    expect(await page.locator('output').textContent()).toBe('B/仅写入乙单');
    // 同一标签、同一套控件，用户在两次工具调用之间已切换到另一张单据。
    await page.evaluate(() => {
      location.hash = 'C';
    });
    await current('C');
    next.resolve();
    const pending = assistant.getByTestId('permission-card');
    await expect(pending).toBeVisible();
    expect(results[3]).toContain('目标已变化');
    expect(results[4]).toContain('目标已变化');
    await current('D');
    expect(results[5]).toContain(url('B') + '#D');
    await expect(page.locator('#note')).toHaveValue('仅写入乙单');
    // 确认卡弹出后换单，旧确认不能应用到另一个单据。
    await page.goto(url('E'));
    await current('E');
    redirect = true;
    await pending.locator('[data-permission=once]').click();
    await expect(assistant.getByText('核对结束。')).toBeVisible();
    expect(results[7]).toContain('目标已变化');
    expect(results[8]).toContain('未到达保存的单据');
    expect(results[9]).toContain('目标已变化');
    await current('A');
    await expect(page.locator('#note')).toHaveValue('');
    await expect(page.locator('output')).toBeEmpty();
    expect(await page.evaluate(() => sessionStorage.events)).toBe(
      'B:input;B:click;D:input;',
    );
    await expect(command('recrawl', { ref, url: url('B') })).rejects.toThrow(
      /未到达保存的单据/,
    );
    expect((await command('doc', { ref })).url).toBe(url('B'));
  } finally {
    next.resolve();
    await closeApp(fixture, true, true);
    server.closeAllConnections();
    server.close();
  }
});

test('助手重放同网址的菜单单据，页面内容换单后不再操作旧目标', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-agent-menu-record-'));
  let ref = '';
  const results: string[] = [];
  const resume = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const reply = JSON.parse(raw).messages.at(-1);
      if (reply.role === 'tool') results.push(String(reply.content));
      if (results.length === 2) await resume.promise;
      const action = [
        { name: 'browser_open', args: { ref } },
        { name: 'browser_click', args: { selector: '#check' } },
        { name: 'browser_type', args: { selector: '#memo', text: '甲单备注' } },
      ][results.length];
      streamReply(
        res,
        action ? { ...action, id: 'menu-' + results.length } : '操作已停止。',
      );
      return;
    }
    if (req.url !== '/portal') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>单据工作台</title>
      <nav><button role="menuitem" onclick="show('单据甲')">单据甲</button>
      <button role="menuitem" id="b" onclick="show('单据乙')">单据乙</button></nav>
      <article><h1>工作台</h1><p>单据处理记录和备注</p><input id="memo">
      <button id="check" onclick="document.body.dataset.last = document.querySelector('h1').textContent">核对</button></article>
      <script>function show(name){ document.querySelector('h1').textContent = name; }</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未启动菜单测试站点');
  const origin = 'http://127.0.0.1:' + addr.port;
  configureModel(dir, origin);
  const fixture = await launchApp(dir);
  try {
    const shell = await shellWindow(fixture.app);
    const assistant = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/assistant$/,
    );
    await shell.evaluate(async (url) => {
      const result = await window.workStudio.command('web', 'web', 'crawl', {
        url,
        max: 3,
      });
      if (!result.ok) throw new Error(result.error.message);
    }, origin + '/portal');
    await expect
      .poll(
        () =>
          shell.evaluate(async () => {
            const data = (await window.workStudio.subscribe('web', 'web')) as {
              crawl?: { status: string };
            };
            return data.crawl?.status;
          }),
        { timeout: 30000 },
      )
      .toBe('done');
    ref = await shell.evaluate(async () => {
      const result = await window.workStudio.command('web', 'web', 'list', {});
      if (!result.ok) throw new Error(result.error.message);
      return (
        (result.data as { title: string; ref: string }[]).find(
          (item) => item.title === '单据甲',
        )?.ref ?? ''
      );
    });
    expect(ref).toBeTruthy();
    await assistant.locator('textarea').fill('打开保存的单据甲并核对。');
    await assistant
      .getByRole('button', { name: '发送（Enter）', exact: true })
      .click();
    await expect.poll(() => results.length).toBe(2);
    expect(results[0]).toContain('state=saved');
    expect(results[1]).toContain('clicked:');
    const page = await windowByUrl(fixture.app, /\/portal$/);
    await expect(page.locator('body')).toHaveAttribute('data-last', '单据甲');
    await page.locator('#b').click();
    await expect(page.locator('h1')).toHaveText('单据乙');
    expect(page.url()).toBe(origin + '/portal');
    resume.resolve();
    await expect(assistant.getByText('操作已停止。')).toBeVisible();
    expect(results[2]).toContain('目标已变化');
    await expect(page.locator('#memo')).toHaveValue('');
  } finally {
    resume.resolve();
    await closeApp(fixture, true, true);
    server.closeAllConnections();
    server.close();
  }
});
