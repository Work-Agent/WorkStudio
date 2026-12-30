import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import {
  WebToolsBackend,
  WebToolsError,
  loadWebToolsSettings,
  toolsEndpoint,
  type WebToolsSettings,
} from './tools-api.ts';

function settings(overrides: Partial<WebToolsSettings> = {}): WebToolsSettings {
  return { ...loadWebToolsSettings({}), ...overrides };
}

function okJson(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('toolsEndpoint 兼容带或不带 /v1 的网关地址', () => {
  assert.equal(
    toolsEndpoint('https://gateway.example.com', 'search'),
    'https://gateway.example.com/v1/tools/search',
  );
  assert.equal(
    toolsEndpoint('https://gateway.example.com/v1', 'fetch'),
    'https://gateway.example.com/v1/tools/fetch',
  );
  assert.equal(
    toolsEndpoint('https://gateway.example.com/v1/', 'search'),
    'https://gateway.example.com/v1/tools/search',
  );
  assert.throws(
    () => toolsEndpoint('ftp://gateway.example.com', 'search'),
    (error: unknown) =>
      error instanceof WebToolsError && error.code === 'invalid_config',
  );
});

test('loadWebToolsSettings 解析部署配置开关与数值上限', () => {
  const defaults = loadWebToolsSettings({});
  assert.equal(defaults.searchEnabled, true);
  assert.equal(defaults.fetchEnabled, true);
  assert.equal(defaults.maxQueries, 4);
  assert.equal(defaults.resultLimit, 8);

  const custom = loadWebToolsSettings({
    WS_WEB_TOOLS_SEARCH: 'off',
    WS_WEB_TOOLS_FETCH: '0',
    WS_WEB_TOOLS_MAX_QUERIES: '999',
    WS_WEB_TOOLS_RESULT_LIMIT: 'bad',
    WS_WEB_TOOLS_FETCH_CHARS: '100',
  });
  assert.equal(custom.searchEnabled, false);
  assert.equal(custom.fetchEnabled, false);
  assert.equal(custom.maxQueries, 10);
  assert.equal(custom.resultLimit, 8);
  assert.equal(custom.fetchChars, 1000);
});

test('availability 在没有凭据、凭据解析失败或开关关闭时为 false', async () => {
  const noAccess = new WebToolsBackend({ resolveAccess: async () => null });
  assert.deepEqual(await noAccess.availability(), {
    search: false,
    fetch: false,
  });

  const throwing = new WebToolsBackend({
    resolveAccess: async () => {
      throw new Error('vault unavailable');
    },
  });
  assert.deepEqual(await throwing.availability(), {
    search: false,
    fetch: false,
  });

  const searchOnly = new WebToolsBackend({
    settings: settings({ fetchEnabled: false }),
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-test',
    }),
  });
  assert.deepEqual(await searchOnly.availability(), {
    search: true,
    fetch: false,
  });
});

test('search 发送正确请求并解析结果，密钥只在请求头', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const backend = new WebToolsBackend({
    settings: settings({ resultLimit: 6, searchMinIntervalMs: 0 }),
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: 'sk-secret',
    }),
    fetchImpl: async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return okJson({
        results: [
          {
            title: ' 标题 ',
            url: 'https://example.com/a',
            snippet: '片段',
            summary: '摘要',
            date: '2026-06-01T08:00:00Z',
            site_name: 'Example',
            rerank_score: 0.9,
          },
        ],
      });
    },
  });
  const response = await backend.search('hello');
  assert.equal(capturedUrl, 'https://gateway.example.com/v1/tools/search');
  assert.equal(capturedInit?.method, 'POST');
  assert.equal(capturedInit?.redirect, 'error');
  const headers = capturedInit?.headers as Record<string, string>;
  assert.equal(headers['Authorization'], 'Bearer sk-secret');
  assert.equal(headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
    query: 'hello',
    count: 6,
    need_content: false,
  });
  assert.equal(response.items.length, 1);
  assert.equal(response.items[0]?.title, '标题');
  assert.equal(response.items[0]?.siteName, 'Example');
  assert.equal(response.items[0]?.date, '2026-06-01T08:00:00Z');
});

test('resolveHeaders 提供的额外请求头会随请求发送，且不能覆盖鉴权头', async () => {
  let capturedHeaders: Record<string, string> = {};
  const backend = new WebToolsBackend({
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    resolveHeaders: () => ({
      'X-Titan-Client': 'desktop',
      Authorization: 'Bearer injected',
    }),
    fetchImpl: async (_input, init) => {
      capturedHeaders = init?.headers as Record<string, string>;
      return okJson({
        results: [{ title: 'T', url: 'https://example.com' }],
      });
    },
  });
  await backend.search('hello');
  assert.equal(capturedHeaders['X-Titan-Client'], 'desktop');
  assert.equal(capturedHeaders['Authorization'], 'Bearer sk-secret');
  assert.equal(capturedHeaders['Content-Type'], 'application/json');
});

test('resolveHeaders 返回空或抛错时不附带来源标记，也不影响请求', async () => {
  const seen: Record<string, string>[] = [];
  const backend = new WebToolsBackend({
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    resolveHeaders: () => {
      throw new Error('reports unavailable');
    },
    fetchImpl: async (_input, init) => {
      seen.push(init?.headers as Record<string, string>);
      return okJson({
        results: [{ title: 'T', url: 'https://example.com' }],
      });
    },
  });
  await backend.search('hello');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.['X-Titan-Client'], undefined);
  assert.equal(seen[0]?.['Authorization'], 'Bearer sk-secret');
});

test('上游错误按 error.code 映射，保留 request_id 且不回显原文与密钥', async () => {
  const upstream = new Response(
    JSON.stringify({
      request_id: 'req-123',
      error: {
        code: '403006',
        message: 'raw upstream secret detail sk-secret',
        type: 'plugin',
      },
    }),
    { status: 403, headers: { 'content-type': 'application/json' } },
  );
  const backend = new WebToolsBackend({
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: async () => upstream,
  });
  await assert.rejects(
    () => backend.search('hello'),
    (error: unknown) => {
      assert.ok(error instanceof WebToolsError);
      assert.equal(error.code, '403006');
      assert.equal(error.retryable, false);
      assert.equal(error.requestId, 'req-123');
      assert.ok(!error.message.includes('sk-secret'));
      assert.ok(!error.message.includes('raw upstream'));
      return true;
    },
  );
});

test('网络错误不泄露密钥，超时与取消分别归类', async () => {
  const network = new WebToolsBackend({
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: async () => {
      throw new Error('connect failed with Bearer sk-secret');
    },
  });
  await assert.rejects(
    () => network.search('hello'),
    (error: unknown) =>
      error instanceof WebToolsError &&
      error.code === 'network_error' &&
      error.retryable &&
      !error.message.includes('sk-secret'),
  );

  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      );
    });
  const timeoutBackend = new WebToolsBackend({
    settings: settings({ searchTimeoutMs: 20, searchMinIntervalMs: 0 }),
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: hangingFetch,
  });
  await assert.rejects(
    () => timeoutBackend.search('hello'),
    (error: unknown) =>
      error instanceof WebToolsError &&
      error.code === 'timeout' &&
      error.retryable,
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => timeoutBackend.search('hello', { signal: controller.signal }),
    (error: unknown) =>
      error instanceof WebToolsError && error.code === 'cancelled',
  );
});

test('fetchPage 不跟随重定向，并校验响应格式与大小', async () => {
  let redirectMode: RequestRedirect | undefined;
  const redirectBackend = new WebToolsBackend({
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: async (_input, init) => {
      redirectMode = init?.redirect;
      throw new TypeError('unexpected redirect');
    },
  });
  await assert.rejects(
    () => redirectBackend.fetchPage('https://example.com/a'),
    (error: unknown) =>
      error instanceof WebToolsError && error.code === 'redirect_blocked',
  );
  assert.equal(redirectMode, 'error');

  const badShape = new WebToolsBackend({
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: async () => okJson({ title: 'T', content: null }),
  });
  await assert.rejects(
    () => badShape.fetchPage('https://example.com/a'),
    (error: unknown) =>
      error instanceof WebToolsError && error.code === 'invalid_response',
  );

  const tooLarge = new WebToolsBackend({
    settings: settings({ maxResponseBytes: 64 * 1024 }),
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: async () => new Response('x'.repeat(70 * 1024), { status: 200 }),
  });
  await assert.rejects(
    () => tooLarge.fetchPage('https://example.com/a'),
    (error: unknown) =>
      error instanceof WebToolsError && error.code === 'invalid_response',
  );
});

test('真实 HTTP：请求走网关、透传鉴权并拒绝跟随重定向', async () => {
  const seen: Array<{ url?: string; auth?: string; body: string }> = [];
  let mode: 'ok' | 'redirect' = 'ok';
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += String(chunk);
    });
    request.on('end', () => {
      seen.push({
        url: request.url,
        auth: request.headers.authorization,
        body,
      });
      if (mode === 'redirect') {
        response.writeHead(302, { location: 'http://127.0.0.1/elsewhere' });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      if (request.url === '/v1/tools/search') {
        response.end(
          JSON.stringify({
            results: [
              {
                title: '真实结果',
                url: 'https://example.com/r',
                summary: '摘要',
              },
            ],
          }),
        );
      } else {
        response.end(JSON.stringify({ title: '真实页面', content: '# 正文' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  try {
    const backend = new WebToolsBackend({
      settings: settings({ searchMinIntervalMs: 0 }),
      resolveAccess: async () => ({ baseUrl, apiKey: 'sk-real' }),
    });
    const search = await backend.search('真实查询');
    assert.equal(search.items[0]?.title, '真实结果');
    const page = await backend.fetchPage('https://example.com/page');
    assert.equal(page.content, '# 正文');
    assert.equal(seen[0]?.url, '/v1/tools/search');
    assert.equal(seen[0]?.auth, 'Bearer sk-real');
    assert.deepEqual(JSON.parse(seen[0]?.body ?? '{}'), {
      query: '真实查询',
      count: 8,
      need_content: false,
    });
    assert.deepEqual(JSON.parse(seen[1]?.body ?? '{}'), {
      url: 'https://example.com/page',
    });

    mode = 'redirect';
    await assert.rejects(
      () => backend.fetchPage('https://example.com/page'),
      (error: unknown) =>
        error instanceof WebToolsError && error.code === 'redirect_blocked',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('多个搜索调用串行且保持最小间隔', async () => {
  const starts: number[] = [];
  const backend = new WebToolsBackend({
    settings: settings({ searchMinIntervalMs: 40 }),
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: async () => {
      starts.push(Date.now());
      return okJson({ results: [] });
    },
  });
  await Promise.all([backend.search('a'), backend.search('b')]);
  assert.equal(starts.length, 2);
  assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) >= 30);
});
