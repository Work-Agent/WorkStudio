import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { closeApp, launchApp, windowByUrl } from '../support/fixtures.ts';

test('助手只将明确标记的下一步填入草稿，点击不会发送', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ws-assistant-next-steps-'));
  const provider = 'next-steps-fixture';
  const model = 'next-steps-model';
  const fence = '```';
  const options = [
    { label: '提取设备编号', prompt: '请提取设备编号，并高亮原文。' },
    { label: '整理验收明细', prompt: '请把验收明细整理为表格。' },
  ];
  const finishReply = Promise.withResolvers<void>();
  const requests: Array<{ system: string; draft: string }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{
        role: string;
        content: string | Array<{ type: 'text'; text: string }>;
      }>;
    };
    const textOf = (role: string): string => {
      const content = messages.findLast(
        (entry) => entry.role === role,
      )?.content;
      return typeof content === 'string'
        ? content
        : (content?.map((part) => part.text).join('') ?? '');
    };
    requests.push({
      system: textOf('system'),
      draft: textOf('user'),
    });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: object, finish_reason: string | null = null) =>
      response.write(
        'data: ' +
          JSON.stringify({
            id: 'next-steps-response',
            object: 'chat.completion.chunk',
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      );
    send({ role: 'assistant' });
    if (requests.length === 1) {
      send({ content: '验收操作步骤\n\n1. 检查清单\n2. 核对数量\n\n' });
      send({
        content: fence + 'workstudio-next-steps\n' + JSON.stringify(options),
      });
      await finishReply.promise;
      send({ content: '\n' + fence });
    } else {
      send({
        content: [
          '收到补充要求。',
          '',
          fence + 'workstudio-next-steps',
          'invalid-json',
          fence,
        ].join('\n'),
      });
    }
    send({}, 'stop');
    response.end('data: [DONE]\n\n');
  });

  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('No fixture port');
    writeFileSync(
      join(directory, 'models.json'),
      JSON.stringify({
        providers: {
          [provider]: {
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            api: 'openai-completions',
            models: [{ id: model, name: '本地建议测试模型' }],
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

    fixture = await launchApp(directory);
    const assistant = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/assistant$/,
    );
    const progress = assistant.getByTestId('assistant-progress');
    const input = assistant.locator('textarea');
    const send = assistant.getByTitle('发送（Enter）');
    const group = assistant.getByRole('group', { name: '可选下一步' });
    const first = group.getByRole('button', { name: options[0]!.label });
    const second = group.getByRole('button', { name: options[1]!.label });
    await input.fill('整理验收资料。');
    await send.click();
    await expect(assistant.getByText('验收操作步骤')).toBeVisible();
    await expect(assistant.getByRole('listitem')).toHaveText([
      '检查清单',
      '核对数量',
    ]);
    await expect(
      assistant.getByRole('button', { name: '检查清单' }),
    ).toHaveCount(0);
    await expect(progress).toBeVisible();
    await expect(group).toHaveCount(0);
    await expect(assistant.locator('body')).not.toContainText(
      'workstudio-next-steps',
    );
    expect(requests[0]?.system).toContain('workstudio-next-steps');

    finishReply.resolve();
    await expect(group.getByRole('button')).toHaveCount(2);
    await expect(progress).toHaveCount(0);
    await first.click();
    await expect(input).toHaveValue(options[0]!.prompt);
    await expect(input).toBeFocused();
    await second.press('Enter');
    await expect(input).toHaveValue(options[1]!.prompt);
    await input.fill('只处理昨天的材料。');
    await first.click();
    const draft = '只处理昨天的材料。\n\n' + options[0]!.prompt;
    await expect(input).toHaveValue(draft);
    expect(requests).toHaveLength(1);

    await send.click();
    await expect(assistant.getByText('收到补充要求。')).toBeVisible();
    await expect(progress).toHaveCount(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.draft).toBe(draft);
    await expect(group).toHaveCount(1);
    await expect(assistant.locator('body')).not.toContainText('invalid-json');
    await assistant.reload();
    await expect(group.getByRole('button')).toHaveCount(2);
  } finally {
    finishReply.resolve();
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(directory, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
  }
});
