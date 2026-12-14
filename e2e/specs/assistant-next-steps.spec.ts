import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { closeApp, launchApp, windowByUrl } from '../support/fixtures.ts';

test('助手首轮自动命名，保留手动标题，Tab 填入与点击即发', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ws-assistant-next-steps-'));
  const provider = 'next-steps-fixture';
  const model = 'next-steps-model';
  const fence = '```';
  const automaticTitle = '核对验收单设备编号';
  const manualTitle = '人工命名的验收任务';
  const options = [
    { label: '提取设备编号', prompt: '请提取设备编号，并高亮原文。' },
    { label: '整理验收明细', prompt: '请把验收明细整理为表格。' },
  ];
  const finishReply = Promise.withResolvers<void>();
  const finishManualReply = Promise.withResolvers<void>();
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
        content:
          fence +
          'workstudio-next-steps\n' +
          JSON.stringify({ title: automaticTitle, steps: options }),
      });
      await finishReply.promise;
      send({ content: '\n' + fence });
    } else if (requests.length === 2) {
      send({
        content: [
          '收到补充要求。',
          '',
          fence + 'workstudio-next-steps',
          'invalid-json',
          fence,
        ].join('\n'),
      });
    } else if (requests.length === 3) {
      send({
        content: [
          '这次复核完成。',
          '',
          fence + 'workstudio-next-steps',
          JSON.stringify({ title: '追问生成的标题', steps: [] }),
          fence,
        ].join('\n'),
      });
    } else {
      send({ content: '正在核对新的验收材料。' });
      await finishManualReply.promise;
      send({
        content: [
          '',
          '',
          fence + 'workstudio-next-steps',
          JSON.stringify({ title: '应保留手动名称', steps: [] }),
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
    const shell = await windowByUrl(fixture.app, /^work:\/\/studio\/shell$/);
    const overlay = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/overlay$/,
    );
    const recent = shell.getByRole('region', { name: 'AI 任务' });
    const input = assistant.locator('textarea');
    const send = assistant.getByRole('button', {
      name: '发送（Enter）',
      exact: true,
    });
    const group = assistant.getByRole('group', { name: '可选下一步' });
    const preview = assistant.getByTestId('assistant-next-step-preview');
    const temporaryTab = assistant.getByTitle('新任务', { exact: true });
    const automaticTab = assistant.getByTitle(automaticTitle, { exact: true });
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
    await expect(temporaryTab).toBeVisible();
    await expect(
      assistant.getByText(automaticTitle, { exact: true }),
    ).toHaveCount(0);
    await expect(group).toHaveCount(0);
    await expect(preview).toHaveCount(0);
    await expect(assistant.locator('body')).not.toContainText(
      'workstudio-next-steps',
    );
    expect(requests[0]?.system).toContain('workstudio-next-steps');

    finishReply.resolve();
    await expect(automaticTab).toBeVisible();
    await expect(
      recent.getByRole('button', { name: automaticTitle, exact: true }),
    ).toBeVisible();
    await expect(group.getByRole('button')).toHaveCount(2);
    await expect(progress).toHaveCount(0);
    await expect(preview).toContainText(options[0]!.prompt);
    await expect(preview).toContainText('Tab 填入');
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();
    await input.fill('先核对型号');
    await expect(preview).toHaveCount(0);
    await input.fill('/mo');
    await input.press('Tab');
    const removeCommand = assistant.getByRole('button', {
      name: '移除命令',
      exact: true,
    });
    await expect(removeCommand).toBeVisible();
    await expect(preview).toHaveCount(0);
    await removeCommand.click();
    await expect(preview).toBeVisible();
    await input.press('Escape');
    await expect(preview).toHaveCount(0);
    await expect(group.getByRole('button')).toHaveCount(2);

    await assistant.reload();
    await expect(preview).toBeVisible();
    await input.press('Shift+Tab');
    await expect(input).toHaveValue('');
    await input.press('Tab');
    await expect(input).toHaveValue(options[0]!.prompt);
    await expect(input).toBeFocused();
    await expect(preview).toHaveCount(0);
    expect(requests).toHaveLength(1);

    // 点击建议直接发送：只发这条建议，Tab 填入的草稿原样留在输入框。
    await second.click();
    await expect(assistant.getByText('收到补充要求。')).toBeVisible();
    await expect(progress).toHaveCount(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.draft).toBe(options[1]!.prompt);
    await expect(input).toHaveValue(options[0]!.prompt);
    await expect(group).toHaveCount(1);
    await expect(preview).toHaveCount(0);
    await expect(assistant.locator('body')).not.toContainText('invalid-json');
    await input.fill('再复核一次。');
    await send.click();
    await expect(assistant.getByText('这次复核完成。')).toBeVisible();
    await expect(progress).toHaveCount(0);
    await expect(automaticTab).toBeVisible();
    await expect(assistant.locator('body')).not.toContainText('追问生成的标题');
    await assistant.reload();
    await expect(group.getByRole('button')).toHaveCount(2);
    await expect(automaticTab).toBeVisible();
    const sidebarName = '从最近任务修改标题';
    await recent
      .getByRole('button', { name: automaticTitle, exact: true })
      .hover();
    await recent
      .getByRole('button', { name: '重命名 ' + automaticTitle })
      .click();
    const rename = overlay.getByRole('textbox');
    await expect(rename).toHaveValue(automaticTitle);
    await rename.fill(sidebarName);
    await rename.press('Enter');
    await expect(
      assistant.getByTitle(sidebarName, { exact: true }),
    ).toBeVisible();
    await expect(
      recent.getByRole('button', { name: sidebarName, exact: true }),
    ).toBeVisible();

    await assistant
      .getByRole('button', { name: '新建会话', exact: true })
      .click();
    await expect(assistant.getByText('今天想先处理什么？')).toBeVisible();
    await input.fill('帮我核对另一份供应商验收单。');
    await send.click();
    await expect(assistant.getByText('正在核对新的验收材料。')).toBeVisible();
    await temporaryTab.getByText('新任务', { exact: true }).dblclick();
    await expect(
      overlay.getByText('重命名任务', { exact: true }),
    ).toBeVisible();
    await expect(rename).toHaveValue('新任务');
    await rename.fill(manualTitle);
    await rename.press('Enter');
    const manualTab = assistant.getByTitle(manualTitle, { exact: true });
    await expect(manualTab).toBeVisible();
    finishManualReply.resolve();
    await expect(progress).toHaveCount(0);
    await expect(manualTab).toBeVisible();
    await expect(assistant.locator('body')).not.toContainText('应保留手动名称');
    expect(requests).toHaveLength(4);

    // 空状态示例同样点击即发。
    const example = '梳理今天需要我跟进的工作';
    await assistant
      .getByRole('button', { name: '新建会话', exact: true })
      .click();
    await expect(assistant.getByText('今天想先处理什么？')).toBeVisible();
    await assistant.getByRole('button', { name: example, exact: true }).click();
    await expect(assistant.getByText('正在核对新的验收材料。')).toBeVisible();
    expect(requests).toHaveLength(5);
    expect(requests[4]?.draft).toBe(example);
  } finally {
    finishReply.resolve();
    finishManualReply.resolve();
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(directory, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
  }
});
