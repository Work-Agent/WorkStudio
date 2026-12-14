import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('浏览器助手显示一行进度并能打开已保存网页', async () => {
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
    const guide = request.url === '/device/setup';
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
          : '<p>将设备接入平台，验证连接并查看上报数据。</p><a href="/device/setup" id="open-guide">设备接入指南</a>'
      }</article></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No fixture port');
  origin = `http://127.0.0.1:${address.port}`;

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
    await input.fill('在浏览器里找到设备接入指南，帮我把这页保存下来。');
    await assistant
      .getByRole('button', { name: '发送（Enter）', exact: true })
      .click();

    const guide = await windowByUrl(fixture.app, /\/device\/setup$/);
    await expect(
      guide.getByRole('heading', { name: '设备接入指南' }),
    ).toBeVisible();
    await expect(progress).toHaveCount(1);
    await expect(progress).toHaveText('正在浏览网页…');
    await expect(openSaved).toHaveCount(0);
    await expect(assistant.locator('body')).not.toContainText(
      /思考过程|browser_open|browser_click|PRIVATE_TEST_THOUGHT|#open-guide/,
    );

    const capture = async (name: string) => {
      const output = process.env['WORKSTUDIO_BROWSER_DEMO_DIR'];
      if (!output || process.platform !== 'darwin') return;
      const windowId = await fixture!.app.evaluate(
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
    };
    await capture('workstudio-browser-in-progress.png');

    allowSaving.resolve();
    await expect(openSaved).toHaveCount(1);
    await expect(openSaved).toBeVisible();
    await expect(assistant.getByText(finalReply)).toBeVisible();
    await expect(progress).toHaveCount(0);
    await expect(assistant.locator('body')).not.toContainText(
      /思考过程|browser_save|PRIVATE_TEST_THOUGHT|sites:\/\//,
    );
    expect(steps).toEqual(['open', 'click', 'save', 'answer']);

    const savedToggle = shell.getByTestId('saved-webpages-toggle');
    if ((await savedToggle.getAttribute('aria-expanded')) === 'false')
      await savedToggle.click();
    await expect(shell.getByTestId('snapshots-row')).toContainText(
      '设备接入指南',
    );
    await capture('workstudio-browser-saved.png');
    await openSaved.click();
    const editor = await windowByUrl(
      fixture.app,
      /^plugin:\/\/markdown-editor\/content/,
    );
    await expect(editor.locator('body')).toContainText('准备设备编号');
    await expect(editor.locator('body')).toContainText('检查数据上报');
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
