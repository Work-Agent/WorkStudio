import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, test } from '@playwright/test';
import { openSettings } from '../support/commands.ts';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';

test('会话 Trace 标签页：执行图、默认折叠、搜索与图节点联动', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'titan-session-trace-'));
  const workspace = join(directory, '验收工作区');
  const workspaceData = join(directory, 'workspaces', 'fixtures');
  const sessions = join(workspaceData, 'sessions');
  mkdirSync(workspace);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(workspaceData, 'workspace.json'),
    JSON.stringify({
      path: workspace,
      name: '验收工作区',
      createdAt: 1,
      lastOpenedAt: 2,
    }),
  );

  const session = SessionManager.create(workspace, sessions);
  const file = session.getSessionFile()!;
  const base = new Date(2026, 11, 12, 10).getTime();
  // 通过 SessionManager 写入头与首条用户消息，再按原样追加其余 JSONL 条目。
  session.appendSessionInfo('Trace 测试会话');
  session.appendMessage({
    role: 'user',
    content: '查看执行图',
    timestamp: base + 1000,
  });
  const lines = readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim());
  const header = JSON.parse(lines[0] ?? '{}') as { id?: string };
  const last = JSON.parse(lines[lines.length - 1] ?? '{}') as { id?: string };
  const headerId = header.id ?? '';
  const lastId = last.id ?? headerId;
  const iso = (offset: number): string => new Date(base + offset).toISOString();
  const entries = [
    {
      type: 'message',
      id: 'm-system-1',
      parentId: lastId,
      timestamp: iso(500),
      message: {
        role: 'system',
        content: '',
        sections: {
          preamble: '你是测试助手，必须遵守仓库规范。',
          project_context:
            'AGENTS.md：修改后执行 pnpm verify；上下文注入 trace-context-token。',
        },
        toolsAdded: [
          {
            name: 'list_dir',
            description: '列出目录内容',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
            },
          },
        ],
      },
    },
    {
      type: 'model_change',
      id: 'm-model',
      parentId: 'm-system-1',
      timestamp: iso(1500),
      provider: 'anthropic',
      modelId: 'claude-sonnet-4',
    },
    {
      type: 'message',
      id: 'm-assistant',
      parentId: 'm-model',
      timestamp: iso(2000),
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        stopReason: 'toolUse',
        durationMs: 1200,
        usage: {
          input: 100,
          output: 50,
          cacheRead: 10,
          cacheWrite: 5,
          reasoning: 20,
          totalTokens: 165,
          cost: { total: 0.0123 },
        },
        content: [
          { type: 'thinking', thinking: '先看看文件' },
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'read_file',
            input: { path: 'README.md' },
          },
        ],
        timestamp: base + 2000,
      },
    },
    {
      type: 'message',
      id: 'm-tool',
      parentId: 'm-assistant',
      timestamp: iso(3500),
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read_file',
        isError: true,
        durationMs: 120,
        content: [{ type: 'text', text: 'ENOENT: file not found' }],
        timestamp: base + 3500,
      },
    },
    {
      type: 'message',
      id: 'm-system-2',
      parentId: 'm-tool',
      timestamp: iso(4000),
      message: {
        role: 'system',
        content: '',
        sections: {
          skills: '按需加载技能说明。',
        },
        toolsAdded: [
          {
            name: 'read_file',
            description: '读取文件内容',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
            },
          },
        ],
      },
    },
    {
      type: 'message',
      id: 'm-answer',
      parentId: 'm-system-2',
      timestamp: iso(5000),
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        stopReason: 'stop',
        durationMs: 800,
        usage: {
          input: 80,
          output: 40,
          totalTokens: 120,
          cost: { total: 0.008 },
        },
        content: [
          { type: 'text', text: '文件读取失败，但执行图已展示完整链路。' },
        ],
        timestamp: base + 5000,
      },
    },
    {
      type: 'message',
      id: 'm-branch',
      parentId: 'm-model',
      timestamp: iso(6000),
      message: {
        role: 'user',
        content: [{ type: 'text', text: '分支问题 search-branch-token' }],
        timestamp: base + 6000,
      },
    },
  ];
  appendFileSync(
    file,
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf-8',
  );

  // LLM HTTP 侧车：模拟两次 provider 调用，含凭证头与图片占位。
  const tracesDir = join(workspaceData, 'traces');
  mkdirSync(tracesDir, { recursive: true });
  const httpExchanges = [
    {
      id: 'http-1',
      timestamp: base + 2000,
      durationMs: 1200,
      provider: 'anthropic',
      api: 'anthropic-messages',
      model: 'claude-sonnet-4',
      baseUrl: 'https://api.anthropic.com',
      requestHeaders: {
        authorization: 'Bearer secret-token-value',
        'content-type': 'application/json',
      },
      requestBody: {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '检查图片和文件' },
              { type: 'image', data: 'QUJD', mimeType: 'image/png' },
            ],
          },
        ],
      },
      status: 200,
      responseHeaders: { 'content-type': 'text/event-stream' },
      stream: [
        {
          type: 'message_start',
          message: { id: 'msg-1', model: 'claude-sonnet-4' },
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'first-response-token' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 12 },
        },
      ],
      responseText: 'first-response-token',
      responseId: 'msg-1',
      stopReason: 'tool_use',
    },
    {
      id: 'http-2',
      timestamp: base + 5000,
      durationMs: 800,
      provider: 'anthropic',
      api: 'anthropic-messages',
      model: 'claude-sonnet-4',
      baseUrl: 'https://api.anthropic.com',
      requestBody: { messages: [{ role: 'user', content: '继续' }] },
      status: 429,
      responseHeaders: { 'retry-after': '5' },
      stream: [],
      responseText: 'second-response-token',
      error: 'rate limited',
    },
  ];
  writeFileSync(
    join(tracesDir, `${headerId}.http.jsonl`),
    `${httpExchanges.map((item) => JSON.stringify(item)).join('\n')}\n`,
    'utf-8',
  );

  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    fixture = await launchApp(directory);
    const shell = await shellWindow(fixture.app);
    await openSettings(shell, 'sessions');
    const settings = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/settings/,
    );
    await expect(settings.getByText('Trace 测试会话').first()).toBeVisible();

    await settings
      .getByRole('button', { name: 'Trace', exact: true })
      .first()
      .click();
    const trace = await windowByUrl(fixture.app, /^work:\/\/studio\/trace/);

    await expect(trace.getByTestId('trace-title')).toHaveText('Trace 测试会话');
    await expect(trace.getByTestId('trace-graph')).toBeVisible();
    await expect(trace.getByTestId('trace-graph-node')).toHaveCount(10);
    // 每个助手节点都带动态上下文标记（两轮上下文不同：2段·1工具 → 3段·2工具）。
    await expect(trace.getByTestId('trace-graph-context-node')).toHaveCount(2);
    await expect(trace.locator('[data-context-for-entry="5"]')).toContainText(
      '2段·1工具',
    );
    await expect(trace.locator('[data-context-for-entry="8"]')).toContainText(
      '3段·2工具',
    );
    // 点击图上的上下文徽标也定位到对应助手条目。
    await trace.locator('[data-context-for-entry="5"]').click();
    await expect(
      trace.locator('[data-testid="trace-row"][data-entry-index="5"]'),
    ).toHaveAttribute('data-selected', 'true');

    // 统一轨迹：时间线里只有原始条目与动态上下文节点，不再拆分模式或生成「为什么/做了什么」步骤。
    await expect(trace.getByTestId('trace-mode-analysis')).toHaveCount(0);
    await expect(trace.getByTestId('trace-mode-raw')).toHaveCount(0);
    await expect(trace.getByTestId('trace-step')).toHaveCount(0);
    const contextNodes = trace.getByTestId('trace-context-node');
    const rows = trace.getByTestId('trace-row');
    await expect(contextNodes).toHaveCount(2);
    await expect(rows).toHaveCount(8);
    await expect(trace.getByTestId('trace-detail')).toHaveCount(0);

    // 展开第一个上下文注入节点：2 段系统提示词 + 1 个工具，首次注入标记。
    const firstContext = trace.locator(
      '[data-testid="trace-context-node"][data-entry-index="3"]',
    );
    await expect(firstContext).toHaveAttribute('data-expanded', 'false');
    await expect(firstContext).toContainText('系统提示词 2 段 · 工具 1 个');
    await firstContext.locator('[role="button"]').first().click();
    await expect(firstContext).toHaveAttribute('data-expanded', 'true');
    await expect(firstContext.getByTestId('trace-context-diff')).toContainText(
      '首次注入：系统提示词 2 段 · 工具 1 个',
    );
    const projectSection = firstContext.getByTestId(
      'trace-context-section-project_context',
    );
    await projectSection.locator('summary').click();
    await expect(projectSection).toContainText('pnpm verify');
    await projectSection.locator('summary').click();
    await firstContext.locator('[role="button"]').first().click();
    await expect(firstContext).toHaveAttribute('data-expanded', 'false');

    // 第二个上下文节点：新增 skills 分区与 read_file 工具。
    const secondContext = trace.locator(
      '[data-testid="trace-context-node"][data-entry-index="7"]',
    );
    await expect(
      secondContext.getByTestId('trace-context-node-diff'),
    ).toContainText('较上一轮：系统提示词 +1 · 工具 +1');

    // 第一轮助手原始条目：只展示内容块，附带本轮生效的动态上下文。
    const firstAssistant = trace.locator(
      '[data-testid="trace-row"][data-entry-index="5"]',
    );
    await expect(firstAssistant).toHaveAttribute('data-expanded', 'false');
    await expect(
      firstAssistant.getByTestId('trace-entry-context-chip'),
    ).toContainText('上下文 2段·1工具');
    await expect(firstAssistant).toContainText('read_file');
    await firstAssistant.locator('[role="button"]').first().click();
    await expect(firstAssistant).toHaveAttribute('data-expanded', 'true');
    await expect(firstAssistant.getByTestId('trace-detail')).toContainText(
      '先看看文件',
    );
    await expect(firstAssistant.getByTestId('trace-detail')).toContainText(
      'read_file',
    );
    await expect(firstAssistant.getByTestId('trace-detail')).toContainText(
      '工具调用',
    );
    await expect(
      firstAssistant.getByTestId('trace-entry-context'),
    ).toContainText('本轮上下文（动态累积）');
    await expect(
      firstAssistant.getByTestId('trace-context-section-project_context'),
    ).toContainText('pnpm verify');
    await firstAssistant.locator('[role="button"]').first().click();
    await expect(firstAssistant).toHaveAttribute('data-expanded', 'false');

    // 第二轮助手条目：上下文动态变化（3 段 · 2 工具，带变化标记）。
    const secondAssistant = trace.locator(
      '[data-testid="trace-row"][data-entry-index="8"]',
    );
    await expect(
      secondAssistant.getByTestId('trace-entry-context-chip'),
    ).toContainText('上下文 3段·2工具 · 变');
    await secondAssistant.locator('[role="button"]').first().click();
    await expect(
      secondAssistant.getByTestId('trace-entry-context'),
    ).toContainText('较上一轮：系统提示词 +1 · 工具 +1');
    await expect(
      secondAssistant.getByTestId('trace-context-section-skills'),
    ).toContainText('按需加载技能说明');
    await secondAssistant.locator('[role="button"]').first().click();

    // 搜索：命中包含思考内容的助手条目。
    await trace.getByTestId('trace-search').fill('先看看文件');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('1 / 10');
    await expect(rows).toHaveCount(1);
    await expect(contextNodes).toHaveCount(0);

    // 搜索上下文内容：系统提示词命中上下文节点与两轮使用它的助手条目。
    await trace.getByTestId('trace-search').fill('trace-context-token');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('4 / 10');
    await expect(contextNodes).toHaveCount(2);
    await expect(rows).toHaveCount(2);

    // 类型筛选：关掉「错误」剩 9 条，重置筛选恢复。
    await trace.getByTestId('trace-search').fill('');
    await trace.getByTestId('trace-filter-error').click();
    await expect(trace.getByTestId('trace-match-count')).toHaveText('9 / 10');
    const resetFilter = trace.getByRole('button', { name: '重置筛选' });
    await expect(resetFilter).toBeVisible();
    await resetFilter.click();
    await expect(trace.getByTestId('trace-match-count')).toHaveText('10 / 10');
    await expect(trace.getByTestId('trace-filter-error')).toHaveAttribute(
      'data-active',
      'true',
    );

    // 搜索把节点过滤掉后点击图节点（第二轮助手）：清空筛选并定位到步骤。
    await trace.getByTestId('trace-search').fill('search-branch-token');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('1 / 10');
    await trace.locator('[data-graph-node="8"]').click({ force: true });
    await expect(trace.getByTestId('trace-search')).toHaveValue('');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('10 / 10');
    await expect(
      trace.locator('[data-testid="trace-row"][data-entry-index="8"]'),
    ).toHaveAttribute('data-selected', 'true');

    // 切换到 LLM HTTP 维度：两次调用，默认折叠，凭证脱敏。
    await trace.getByTestId('trace-dimension-http').click();
    await expect(trace.getByTestId('trace-match-count')).toHaveText('2 / 2');
    const httpRows = trace.getByTestId('trace-http-row');
    await expect(httpRows).toHaveCount(2);
    await expect(trace.getByTestId('trace-http-detail')).toHaveCount(0);
    const first = trace.locator(
      '[data-testid="trace-http-row"][data-http-index="1"]',
    );
    await first.locator('[role="button"]').click();
    await expect(first).toHaveAttribute('data-expanded', 'true');
    const detail = first.getByTestId('trace-http-detail');
    await expect(detail).toContainText('claude-sonnet-4');
    await expect(detail).toContainText('200');
    const responseBody = first.getByTestId('trace-http-response-body');
    await expect(responseBody).toContainText('"type": "message"');
    await expect(responseBody).toContainText('first-response-token');
    await expect(responseBody).toContainText('"stop_reason": "tool_use"');
    await expect(first.getByTestId('trace-http-response-stream')).toHaveCount(
      0,
    );
    await first.getByTestId('trace-http-view-stream').click();
    await expect(first.getByTestId('trace-http-response-stream')).toContainText(
      'content_block_delta',
    );
    await first.getByTestId('trace-http-view-body').click();
    await expect(first.getByTestId('trace-http-response-body')).toContainText(
      'first-response-token',
    );
    await expect(first.getByTestId('trace-http-request-headers')).toContainText(
      '[redacted]',
    );
    await expect(
      first.getByTestId('trace-http-request-headers'),
    ).not.toContainText('secret-token-value');
    await expect(first.getByTestId('trace-http-request-body')).toContainText(
      '[image base64 omitted: 4 chars]',
    );
    await trace.getByTestId('trace-search').fill('second-response-token');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('1 / 2');
    await expect(httpRows).toHaveCount(1);
    await expect(httpRows.first()).toContainText('429');

    await trace.getByTestId('trace-search').fill('');
    await trace.getByTestId('trace-dimension-entries').click();
    await expect(trace.getByTestId('trace-match-count')).toHaveText('10 / 10');
    await expect(trace.getByTestId('trace-step')).toHaveCount(0);
    await expect(contextNodes).toHaveCount(2);
    await expect(rows).toHaveCount(8);
  } finally {
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(directory, { recursive: true, force: true });
  }
});

test('会话 Trace 动态上下文：分区与工具增删改、无变化注入、多轮累积与压缩检查点', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'titan-session-context-'));
  const workspace = join(directory, '动态上下文工作区');
  const workspaceData = join(directory, 'workspaces', 'fixtures');
  const sessions = join(workspaceData, 'sessions');
  mkdirSync(workspace);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(workspaceData, 'workspace.json'),
    JSON.stringify({
      path: workspace,
      name: '动态上下文工作区',
      createdAt: 1,
      lastOpenedAt: 2,
    }),
  );

  const session = SessionManager.create(workspace, sessions);
  const file = session.getSessionFile()!;
  const base = new Date(2026, 11, 12, 10).getTime();
  session.appendSessionInfo('动态上下文测试会话');
  session.appendMessage({
    role: 'user',
    content: '检查动态上下文',
    timestamp: base + 1000,
  });
  const lines = readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim());
  const last = JSON.parse(lines[lines.length - 1] ?? '{}') as { id?: string };
  const lastId = last.id ?? '';
  const iso = (offset: number): string => new Date(base + offset).toISOString();

  const readFileTool = (
    description: string,
    withOffset: boolean,
  ): Record<string, unknown> => ({
    name: 'read_file',
    description,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        ...(withOffset ? { offset: { type: 'number' } } : {}),
      },
    },
  });
  const writeFileTool = {
    name: 'write_file',
    description: '写入文件内容（覆盖写入）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
    },
  };

  const entries = [
    // 首次注入：content 附加指令 + 两个分区 + 两个工具。
    {
      type: 'message',
      id: 'c-system-1',
      parentId: lastId,
      timestamp: iso(1000),
      message: {
        role: 'system',
        content: '你是测试助手。',
        sections: {
          preamble: '必须遵守仓库规范。',
          addendum: '当前时间：10:00',
        },
        toolsAdded: [
          readFileTool('读取文件内容', false),
          {
            name: 'list_dir',
            description: '列出目录内容',
            parameters: { type: 'object', properties: {} },
          },
        ],
      },
    },
    // 补丁：修改 addendum、新增 skills、移除 list_dir、新增 grep。
    {
      type: 'message',
      id: 'c-system-2',
      parentId: 'c-system-1',
      timestamp: iso(2000),
      message: {
        role: 'system',
        content: '',
        sections: {
          addendum: '当前时间：10:05',
          skills: '按需加载技能说明。',
        },
        toolsRemoved: [{ name: 'list_dir' }],
        toolsAdded: [
          {
            name: 'grep',
            description: '搜索文本内容',
            parameters: { type: 'object', properties: {} },
          },
        ],
      },
    },
    {
      type: 'message',
      id: 'c-assistant-1',
      parentId: 'c-system-2',
      timestamp: iso(2500),
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        stopReason: 'stop',
        content: [{ type: 'text', text: '第一轮：读取文件。' }],
        timestamp: base + 2500,
      },
    },
    // 补丁：删除 preamble、同名修改 read_file 工具定义。
    {
      type: 'message',
      id: 'c-system-3',
      parentId: 'c-assistant-1',
      timestamp: iso(3000),
      message: {
        role: 'system',
        content: '',
        sections: { preamble: null },
        toolsRemoved: [{ name: 'read_file' }],
        toolsAdded: [readFileTool('读取文件内容（支持偏移）', true)],
      },
    },
    // 重复注入相同内容：上下文无变化。
    {
      type: 'message',
      id: 'c-system-4',
      parentId: 'c-system-3',
      timestamp: iso(3500),
      message: {
        role: 'system',
        content: '',
        sections: { addendum: '当前时间：10:05' },
      },
    },
    {
      type: 'message',
      id: 'c-assistant-2',
      parentId: 'c-system-4',
      timestamp: iso(4000),
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        stopReason: 'stop',
        content: [{ type: 'text', text: '第二轮：上下文已删除 preamble。' }],
        timestamp: base + 4000,
      },
    },
    // 压缩：systemMessage 是完整检查点，整体替换旧上下文。
    {
      type: 'compaction',
      id: 'c-compaction',
      parentId: 'c-assistant-2',
      timestamp: iso(4500),
      summary: '压缩早期对话',
      firstKeptEntryId: lastId,
      tokensBefore: 50000,
      systemMessage: {
        role: 'system',
        content: '你是测试助手（压缩后）。',
        sections: {
          preamble: '压缩后的基础准则。',
          addendum: '当前时间：10:30',
          cwd: '/tmp/ws',
        },
        toolsAdded: [
          readFileTool('读取文件内容（支持偏移）', true),
          writeFileTool,
        ],
        timestamp: base + 4500,
      },
    },
    {
      type: 'message',
      id: 'c-assistant-3',
      parentId: 'c-compaction',
      timestamp: iso(5000),
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        stopReason: 'stop',
        content: [{ type: 'text', text: '第三轮：压缩后继续。' }],
        timestamp: base + 5000,
      },
    },
  ];
  appendFileSync(
    file,
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n{"type":"message", broken\n`,
    'utf-8',
  );

  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    fixture = await launchApp(directory);
    const shell = await shellWindow(fixture.app);
    await openSettings(shell, 'sessions');
    const settings = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/settings/,
    );
    await expect(
      settings.getByText('动态上下文测试会话').first(),
    ).toBeVisible();

    await settings
      .getByRole('button', { name: 'Trace', exact: true })
      .first()
      .click();
    const trace = await windowByUrl(fixture.app, /^work:\/\/studio\/trace/);

    await expect(trace.getByTestId('trace-title')).toHaveText(
      '动态上下文测试会话',
    );
    await expect(trace.getByTestId('trace-graph-node')).toHaveCount(11);
    // 三轮助手各带一个上下文徽标：4段·2工具 → 3段·2工具 → 4段·2工具。
    await expect(trace.getByTestId('trace-graph-context-node')).toHaveCount(3);
    await expect(trace.locator('[data-context-for-entry="5"]')).toContainText(
      '4段·2工具',
    );
    await expect(trace.locator('[data-context-for-entry="8"]')).toContainText(
      '3段·2工具',
    );
    await expect(trace.locator('[data-context-for-entry="10"]')).toContainText(
      '4段·2工具',
    );
    await expect(
      trace.locator('[data-context-for-entry="8"] title'),
    ).toHaveText('较上一轮：系统提示词 -1 · 工具 ~1');
    await expect(
      trace.locator('[data-context-for-entry="10"] title'),
    ).toHaveText('较上一轮：系统提示词 +2 ~2 -1 · 工具 +1 -1');

    // 5 个上下文节点（4 次系统注入 + 1 次压缩检查点）+ 6 条普通条目。
    const contextNodes = trace.getByTestId('trace-context-node');
    const rows = trace.getByTestId('trace-row');
    await expect(contextNodes).toHaveCount(5);
    await expect(rows).toHaveCount(6);

    // 首次注入：content 进入附加指令，与两个分区合并为 3 段。
    const initialNode = trace.locator(
      '[data-testid="trace-context-node"][data-entry-index="3"]',
    );
    await expect(initialNode).toContainText('系统提示词 3 段 · 工具 2 个');
    await expect(initialNode.getByTestId('trace-context-node-diff')).toHaveText(
      '首次注入：系统提示词 3 段 · 工具 2 个',
    );
    await initialNode.locator('[role="button"]').first().click();
    await expect(initialNode).toHaveAttribute('data-expanded', 'true');
    await expect(
      initialNode.getByTestId('trace-context-section-__instructions'),
    ).toContainText('你是测试助手。');
    await expect(initialNode.getByTestId('trace-context-tools')).toContainText(
      '2 个',
    );
    await expect(initialNode.getByTestId('trace-context-tools')).toContainText(
      'list_dir',
    );
    await initialNode.locator('[role="button"]').first().click();

    // 第二个上下文节点：新增 skills、修改 addendum、移除 list_dir、新增 grep。
    const patchNode = trace.locator(
      '[data-testid="trace-context-node"][data-entry-index="4"]',
    );
    await expect(patchNode).toContainText('系统提示词 4 段 · 工具 2 个');
    await expect(patchNode.getByTestId('trace-context-node-diff')).toHaveText(
      '较上一轮：系统提示词 +1 ~1 · 工具 +1 -1',
    );
    await patchNode.locator('[role="button"]').first().click();
    await expect(patchNode.getByTestId('trace-context-diff')).toContainText(
      '+skills ~addendum +工具:grep -工具:list_dir',
    );
    await expect(
      patchNode.getByTestId('trace-context-section-addendum'),
    ).toContainText('当前时间：10:05');
    await expect(
      patchNode.getByTestId('trace-context-section-skills'),
    ).toContainText('按需加载技能说明');
    await expect(
      patchNode.getByTestId('trace-context-section-__instructions'),
    ).toContainText('你是测试助手。');
    await expect(patchNode.getByTestId('trace-context-tools')).toContainText(
      '2 个',
    );
    await expect(patchNode.getByTestId('trace-context-tools')).toContainText(
      'grep',
    );
    await expect(
      patchNode.getByTestId('trace-context-tools'),
    ).not.toContainText('list_dir');
    await patchNode.locator('[role="button"]').first().click();

    // 第三个上下文节点：删除 preamble、同名修改 read_file 工具定义。
    const editNode = trace.locator(
      '[data-testid="trace-context-node"][data-entry-index="6"]',
    );
    await expect(editNode).toContainText('系统提示词 3 段 · 工具 2 个');
    await expect(editNode.getByTestId('trace-context-node-diff')).toHaveText(
      '较上一轮：系统提示词 -1 · 工具 ~1',
    );
    await editNode.locator('[role="button"]').first().click();
    await expect(editNode.getByTestId('trace-context-diff')).toContainText(
      '-preamble ~工具:read_file',
    );
    await expect(
      editNode.getByTestId('trace-context-section-preamble'),
    ).toHaveCount(0);
    await expect(editNode.getByTestId('trace-context-tools')).toContainText(
      '支持偏移',
    );
    await editNode.locator('[role="button"]').first().click();

    // 第四个上下文节点：重复注入相同内容，与上一轮一致。
    const noopNode = trace.locator(
      '[data-testid="trace-context-node"][data-entry-index="7"]',
    );
    await expect(noopNode.getByTestId('trace-context-node-diff')).toHaveCount(
      0,
    );
    await noopNode.locator('[role="button"]').first().click();
    await expect(noopNode.getByTestId('trace-context-diff')).toHaveCount(0);
    await expect(noopNode).toContainText('与上一轮一致');
    await noopNode.locator('[role="button"]').first().click();

    // 助手条目：第一轮无变化标记，第二轮因删除/修改上下文带「变」。
    const firstAssistant = trace.locator(
      '[data-testid="trace-row"][data-entry-index="5"]',
    );
    await expect(
      firstAssistant.getByTestId('trace-entry-context-chip'),
    ).toHaveText('上下文 4段·2工具');
    await firstAssistant.locator('[role="button"]').first().click();
    await expect(
      firstAssistant.getByTestId('trace-entry-context'),
    ).toContainText('按需加载技能说明');
    await firstAssistant.locator('[role="button"]').first().click();

    const secondAssistant = trace.locator(
      '[data-testid="trace-row"][data-entry-index="8"]',
    );
    await expect(
      secondAssistant.getByTestId('trace-entry-context-chip'),
    ).toHaveText('上下文 3段·2工具 · 变');
    await secondAssistant.locator('[role="button"]').first().click();
    await expect(
      secondAssistant.getByTestId('trace-entry-context'),
    ).toContainText('较上一轮：系统提示词 -1 · 工具 ~1');
    await expect(
      secondAssistant.getByTestId('trace-context-section-preamble'),
    ).toHaveCount(0);
    await secondAssistant.locator('[role="button"]').first().click();

    // 压缩检查点：整体替换上下文，清掉 skills/grep，带入 cwd/write_file。
    const compactionNode = trace.locator(
      '[data-testid="trace-context-node"][data-entry-index="9"]',
    );
    await expect(compactionNode).toContainText('上下文压缩');
    await expect(compactionNode).toContainText('压缩早期对话');
    await expect(compactionNode).toContainText('系统提示词 4 段 · 工具 2 个');
    await expect(
      compactionNode.getByTestId('trace-context-node-diff'),
    ).toHaveText('较上一轮：系统提示词 +2 ~2 -1 · 工具 +1 -1');
    await compactionNode.locator('[role="button"]').first().click();
    await expect(
      compactionNode.getByTestId('trace-context-diff'),
    ).toContainText(
      '+preamble +cwd ~__instructions ~addendum -skills +工具:write_file -工具:grep',
    );
    await expect(
      compactionNode.getByTestId('trace-context-section-__instructions'),
    ).toContainText('你是测试助手（压缩后）。');
    await expect(
      compactionNode.getByTestId('trace-context-section-cwd'),
    ).toContainText('/tmp/ws');
    await expect(
      compactionNode.getByTestId('trace-context-section-skills'),
    ).toHaveCount(0);
    await expect(
      compactionNode.getByTestId('trace-context-tools'),
    ).toContainText('write_file');
    await expect(
      compactionNode.getByTestId('trace-context-tools'),
    ).not.toContainText('grep');

    const thirdAssistant = trace.locator(
      '[data-testid="trace-row"][data-entry-index="10"]',
    );
    await expect(
      thirdAssistant.getByTestId('trace-entry-context-chip'),
    ).toHaveText('上下文 4段·2工具 · 变');
    await thirdAssistant.locator('[role="button"]').first().click();
    await expect(
      thirdAssistant.getByTestId('trace-entry-context'),
    ).toContainText('较上一轮：系统提示词 +2 ~2 -1 · 工具 +1 -1');
    await expect(
      thirdAssistant.getByTestId('trace-context-section-cwd'),
    ).toContainText('/tmp/ws');
    await thirdAssistant.locator('[role="button"]').first().click();

    // 搜索上下文内容：命中使用该内容的上下文节点与助手条目。
    await trace.getByTestId('trace-search').fill('写入文件');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('2 / 11');
    await expect(contextNodes).toHaveCount(1);
    await expect(rows).toHaveCount(1);
    await expect(
      trace.locator('[data-testid="trace-context-node"][data-entry-index="9"]'),
    ).toBeVisible();

    await trace.getByTestId('trace-search').fill('当前时间：10:05');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('5 / 11');
    await expect(contextNodes).toHaveCount(3);
    await expect(rows).toHaveCount(2);

    await trace.getByTestId('trace-search').fill('');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('11 / 11');
    await expect(contextNodes).toHaveCount(5);
    await expect(rows).toHaveCount(6);

    // 会话维度：逐行查看原始 JSONL，含解析失败行、原始/格式化切换、搜索与跳回轨迹。
    await trace.getByTestId('trace-dimension-jsonl').click();
    await expect(trace.getByTestId('trace-dimension-jsonl')).toHaveAttribute(
      'data-active',
      'true',
    );
    await expect(trace.getByTestId('trace-match-count')).toHaveText('12 / 12');
    const jsonlRows = trace.getByTestId('trace-jsonl-row');
    await expect(jsonlRows).toHaveCount(12);
    const systemLine = trace.locator(
      '[data-testid="trace-jsonl-row"][data-jsonl-line="4"]',
    );
    await expect(systemLine).toContainText('system');
    await expect(systemLine).toContainText('c-system-1');
    await systemLine.locator('button').first().click();
    await expect(systemLine).toHaveAttribute('data-expanded', 'true');
    await expect(systemLine.getByTestId('trace-jsonl-raw')).toContainText(
      'c-system-1',
    );
    await expect(systemLine.getByTestId('trace-jsonl-raw')).toContainText(
      'toolsAdded',
    );
    await systemLine.getByTestId('trace-jsonl-view-formatted').click();
    await expect(systemLine.getByTestId('trace-jsonl-formatted')).toContainText(
      '"role": "system"',
    );
    await systemLine.locator('button').first().click();

    // 解析失败的行也保留原文并标记。
    const brokenLine = trace.locator(
      '[data-testid="trace-jsonl-row"][data-jsonl-line="12"]',
    );
    await expect(brokenLine).toHaveAttribute('data-error', 'true');
    await expect(brokenLine).toContainText('不是合法的 JSON');
    await brokenLine.locator('button').first().click();
    await expect(
      brokenLine.getByTestId('trace-jsonl-view-formatted'),
    ).toBeDisabled();
    await expect(brokenLine.getByTestId('trace-jsonl-raw')).toHaveText(
      '{"type":"message", broken',
    );

    // 搜索原始 JSON 文本并跳回轨迹中的对应条目。
    await trace.getByTestId('trace-search').fill('写入文件');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('1 / 12');
    await expect(jsonlRows).toHaveCount(1);
    const writeLine = trace.locator(
      '[data-testid="trace-jsonl-row"][data-jsonl-line="10"]',
    );
    await expect(writeLine).toBeVisible();
    await writeLine.locator('button').first().click();
    await writeLine.getByTestId('trace-jsonl-goto-entry').click();
    await expect(trace.getByTestId('trace-dimension-entries')).toHaveAttribute(
      'data-active',
      'true',
    );
    await expect(
      trace.locator('[data-testid="trace-context-node"][data-entry-index="9"]'),
    ).toHaveAttribute('data-selected', 'true');

    // 实时刷新：Trace 已打开时继续追加 JSONL 与 HTTP 侧车，无需重开即可看到新内容。
    await trace.getByTestId('trace-search').fill('');
    await expect(trace.getByTestId('trace-match-count')).toHaveText('11 / 11');
    await expect(trace.getByTestId('trace-live')).toBeVisible();
    appendFileSync(
      file,
      `${JSON.stringify({
        type: 'message',
        id: 'c-live-user',
        parentId: 'c-assistant-3',
        timestamp: iso(6000),
        message: {
          role: 'user',
          content: '实时追加消息 live-append-token',
          timestamp: base + 6000,
        },
      })}\n`,
      'utf-8',
    );
    const headerId = (JSON.parse(lines[0] ?? '{}') as { id?: string }).id ?? '';
    const tracesDir = join(workspaceData, 'traces');
    mkdirSync(tracesDir, { recursive: true });
    writeFileSync(
      join(tracesDir, `${headerId}.http.jsonl`),
      `${JSON.stringify({
        id: 'http-live',
        timestamp: base + 6000,
        durationMs: 500,
        provider: 'anthropic',
        api: 'anthropic-messages',
        model: 'claude-live',
        baseUrl: 'https://api.anthropic.com',
        requestBody: {
          messages: [{ role: 'user', content: 'live-http-token' }],
        },
        status: 200,
        stream: [],
        responseText: 'live-response-token',
      })}\n`,
      'utf-8',
    );
    await expect(rows).toHaveCount(7);
    await expect(trace.getByTestId('trace-row').last()).toContainText(
      'live-append-token',
    );
    await trace.getByTestId('trace-dimension-http').click();
    await expect(trace.getByTestId('trace-http-row')).toHaveCount(1);
    await expect(trace.getByTestId('trace-http-row').first()).toContainText(
      'claude-live',
    );
  } finally {
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(directory, { recursive: true, force: true });
  }
});
