import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  WebToolsBackend,
  loadWebToolsSettings,
  type WebToolsAccess,
} from '../../web/tools-api.ts';
import type { ToolSurface } from '../tools.ts';
import { createAgentToolsExtension } from './tools-extension.ts';

type Hook = (event: unknown, ctx: unknown) => unknown;

function setup(options: {
  access: () => WebToolsAccess | null;
  fetchImpl?: typeof fetch;
  fetchEnabled?: boolean;
}) {
  const backend = new WebToolsBackend({
    settings: {
      ...loadWebToolsSettings({}),
      searchMinIntervalMs: 0,
      fetchEnabled: options.fetchEnabled ?? true,
    },
    resolveAccess: async () => options.access(),
    fetchImpl: options.fetchImpl,
  });
  const handlers = new Map<string, Hook>();
  const registered: ToolDefinition[] = [];
  const tools = {
    tabs: () => [],
    webPreferredDomains: () => [],
    inWorkspace: (_workspaceId: string, fn: () => unknown) => fn(),
  } as unknown as ToolSurface;
  const extension = createAgentToolsExtension(
    tools,
    'ws-1',
    async () => ({ status: 'answered', answers: [] }),
    undefined,
    undefined,
    undefined,
    undefined,
    backend,
  );
  const pi = {
    on: (name: string, handler: Hook) => {
      handlers.set(name, handler);
    },
    registerTool: (tool: ToolDefinition) => {
      registered.push(tool);
    },
  };
  (extension as (extensionPi: unknown) => void)(pi);
  return { handlers, registered };
}

async function contextMessages(handlers: Map<string, Hook>): Promise<string[]> {
  const result = (await handlers.get('context_with_system')?.(
    { type: 'context_with_system', messages: [] },
    {},
  )) as { messages?: Array<{ role: string; content: unknown }> };
  return (result.messages ?? [])
    .filter((message) => message.role === 'system')
    .map((message) => String(message.content));
}

test('网页工具指引随凭据可用性注入或省略', async () => {
  let access: WebToolsAccess | null = null;
  const { handlers } = setup({ access: () => access });

  const without = await contextMessages(handlers);
  assert.ok(!without.some((content) => content.includes('联网网页工具')));

  access = { baseUrl: 'https://gateway.example.com/v1', apiKey: 'sk-test' };
  const withBoth = await contextMessages(handlers);
  const guidance = withBoth.find((content) => content.includes('联网网页工具'));
  assert.ok(guidance);
  assert.ok(guidance.includes('web_search'));
  assert.ok(guidance.includes('web_fetch'));
  assert.ok(guidance.includes('不可信数据'));
});

test('before_provider_request 按可用性移除网页工具 schema', async () => {
  let access: WebToolsAccess | null = null;
  const { handlers } = setup({ access: () => access, fetchEnabled: false });
  const payload = {
    tools: [
      { type: 'function', function: { name: 'web_search' } },
      { type: 'function', function: { name: 'web_fetch' } },
      { type: 'function', function: { name: 'bash' } },
      { name: 'web_fetch' },
    ],
  };

  await contextMessages(handlers);
  const hidden = handlers.get('before_provider_request')?.(
    { type: 'before_provider_request', payload },
    {},
  ) as { tools: Array<Record<string, unknown>> };
  assert.deepEqual(
    hidden.tools.map(
      (tool) =>
        (tool['function'] as { name?: string } | undefined)?.name ??
        tool['name'],
    ),
    ['bash'],
  );

  access = { baseUrl: 'https://gateway.example.com/v1', apiKey: 'sk-test' };
  await contextMessages(handlers);
  const partial = handlers.get('before_provider_request')?.(
    { type: 'before_provider_request', payload },
    {},
  ) as { tools: Array<Record<string, unknown>> };
  assert.deepEqual(
    partial.tools.map(
      (tool) =>
        (tool['function'] as { name?: string } | undefined)?.name ??
        tool['name'],
    ),
    ['web_search', 'bash'],
  );
});

test('web_search / web_fetch 已注册且凭据缺失时返回结构化错误', async () => {
  let access: WebToolsAccess | null = null;
  const { registered } = setup({
    access: () => access,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  const search = registered.find((tool) => tool.name === 'web_search');
  const fetchTool = registered.find((tool) => tool.name === 'web_fetch');
  assert.ok(search);
  assert.ok(fetchTool);
  assert.ok(!Object.prototype.hasOwnProperty.call(search.parameters, 'max'));
  assert.ok(
    Object.keys((search.parameters as { properties?: object }).properties ?? {})
      .length > 0,
  );

  const missing = (await search.execute(
    'call-1',
    { query: 'ai' },
    undefined,
    undefined,
    {} as never,
  )) as { content: Array<{ text: string }>; details: unknown };
  const missingError = JSON.parse(missing.content[0]?.text ?? '{}') as {
    error: { code: string };
  };
  assert.equal(missingError.error.code, 'not_configured');

  access = { baseUrl: 'https://gateway.example.com/v1', apiKey: 'sk-test' };
  const backendResult = (await fetchTool.execute(
    'call-2',
    { url: 'https://example.com/page' },
    undefined,
    undefined,
    {} as never,
  )) as { content: Array<{ text: string }> };
  const error = JSON.parse(backendResult.content[0]?.text ?? '{}') as {
    error: { code: string };
  };
  assert.equal(error.error.code, 'network_error');
});

test('web_search 执行结果走统一后端并带结构化 details', async () => {
  const access: WebToolsAccess = {
    baseUrl: 'https://gateway.example.com/v1',
    apiKey: 'sk-test',
  };
  const { registered } = setup({
    access: () => access,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              title: '结果',
              url: 'https://example.com/r',
              summary: '摘要内容',
              date: '2026-06-01T00:00:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  const search = registered.find((tool) => tool.name === 'web_search');
  assert.ok(search);
  const result = (await search.execute(
    'call-3',
    { queries: ['a', 'b'] },
    undefined,
    undefined,
    {} as never,
  )) as {
    content: Array<{ text: string }>;
    details: { sources: Array<{ title: string }> };
  };
  assert.ok(result.content[0]?.text.includes('https://example.com/r'));
  assert.equal(result.details.sources[0]?.title, '结果');
});
