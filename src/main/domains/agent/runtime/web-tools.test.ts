import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WebToolsBackend,
  loadWebToolsSettings,
  type WebToolsSettings,
} from '../../web/tools-api.ts';
import {
  runWebFetchTool,
  runWebSearchTool,
  validateWebFetchInput,
  validateWebSearchInput,
  webToolsGuidance,
} from './web-tools.ts';

function settings(overrides: Partial<WebToolsSettings> = {}): WebToolsSettings {
  return { ...loadWebToolsSettings({}), ...overrides };
}

function makeBackend(
  handler: (url: string, init: RequestInit | undefined) => Promise<Response>,
  overrides: Partial<WebToolsSettings> = {},
): WebToolsBackend {
  return new WebToolsBackend({
    settings: settings({ searchMinIntervalMs: 0, ...overrides }),
    resolveAccess: async () => ({
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-secret',
    }),
    fetchImpl: (input, init) => handler(String(input), init),
  });
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('web_search 输入校验：支持 query/queries 合并去重并限制条数', () => {
  const parsed = validateWebSearchInput(
    { query: ' ai ', queries: ['ai', 'agents'] },
    { maxQueries: 4 },
  );
  assert.deepEqual(parsed, { ok: true, queries: ['ai', 'agents'] });

  const withSite = validateWebSearchInput(
    { query: 'ai', site: 'example.com' },
    { maxQueries: 4 },
  );
  assert.deepEqual(withSite, {
    ok: true,
    queries: ['ai'],
    site: 'example.com',
  });

  for (const bad of [
    {},
    { queries: 'ai' },
    { query: '' },
    { query: 'a'.repeat(129) },
    { query: 'ai', site: 'bad site' },
    { queries: ['a', 'b', 'c'] },
    { query: 'x'.repeat(120), site: 'example.com' },
  ]) {
    const result = validateWebSearchInput(bad, { maxQueries: 2 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'invalid_input');
  }
});

test('web_fetch 输入校验：只接受无凭据的 http/https 地址', () => {
  const ok = validateWebFetchInput({ url: 'https://example.com/a?b=1' });
  assert.deepEqual(ok, { ok: true, url: 'https://example.com/a?b=1' });

  for (const bad of [
    {},
    { url: '' },
    { url: 'ftp://example.com/a' },
    { url: 'https://user:pass@example.com/a' },
    { url: 'https://example.com/' + 'a'.repeat(8200) },
    { url: 'not a url' },
  ]) {
    const result = validateWebFetchInput(bad);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'invalid_input');
  }
});

test('web_search 合并多查询、去重、偏好站点排序并截断摘要', async () => {
  const queriesSeen: string[] = [];
  const backend = makeBackend(
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      queriesSeen.push(body.query);
      if (body.query === 'ai site:example.com') {
        return json({
          results: [
            {
              title: '重复旧闻',
              url: 'https://news.example.com/a',
              summary: '同一篇文章',
              date: '2026-05-01T00:00:00Z',
            },
            {
              title: '长摘要',
              url: 'https://other.example.com/b',
              summary: '0123456789abcdef',
              date: '2026-06-02T10:00:00Z',
            },
          ],
        });
      }
      return json({
        results: [
          {
            title: '重复旧闻',
            url: 'https://www.news.example.com/a/',
            summary: '同一篇文章',
          },
          {
            title: '偏好来源',
            url: 'https://news.example.com/preferred',
            snippet: '来自片段',
          },
          {
            title: '第三条',
            url: 'https://third.example.com/c',
            summary: '第三条摘要',
          },
        ],
      });
    },
    { summaryChars: 6, resultLimit: 3 },
  );

  const outcome = await runWebSearchTool(
    backend,
    { queries: ['ai', 'agents'], site: 'example.com' },
    { allowedDomains: ['news.example.com'] },
  );
  assert.deepEqual(queriesSeen, [
    'ai site:example.com',
    'agents site:example.com',
  ]);
  const details = outcome.details as {
    queries: string[];
    site: string;
    truncated: boolean;
    sources: Array<{
      title: string;
      url: string;
      summary?: string;
      preferred?: boolean;
      date?: string;
    }>;
  };
  assert.deepEqual(details.queries, ['ai', 'agents']);
  assert.equal(details.site, 'example.com');
  assert.equal(details.truncated, true);
  assert.equal(details.sources.length, 3);
  assert.equal(details.sources[0]?.title, '重复旧闻');
  assert.equal(details.sources[0]?.preferred, true);
  assert.equal(details.sources[1]?.title, '偏好来源');
  assert.equal(details.sources[1]?.preferred, true);
  assert.equal(details.sources[1]?.summary, '来自片段');
  assert.equal(details.sources[2]?.title, '长摘要');
  assert.equal(details.sources[2]?.preferred, false);
  assert.equal(details.sources[2]?.summary, '01234…');
  assert.equal(details.sources[2]?.date, '2026-06-02');
  assert.ok(outcome.text.includes('不可信数据'));
  assert.ok(outcome.text.includes('★ 偏好来源'));
  assert.ok(outcome.text.includes('https://news.example.com/preferred'));
  assert.ok(outcome.text.includes('结果已截断'));
});

test('web_search 部分查询失败时保留成功结果并列出失败原因', async () => {
  const backend = makeBackend(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { query: string };
    if (body.query === 'fail') throw new Error('network down');
    return json({
      results: [
        { title: '好运', url: 'https://example.com/ok', summary: '成功' },
      ],
    });
  });
  const outcome = await runWebSearchTool(backend, {
    queries: ['fail', 'ok'],
  });
  const details = outcome.details as {
    sources: Array<{ title: string }>;
    errors: Array<{ code: string; query: string }>;
  };
  assert.equal(details.sources.length, 1);
  assert.equal(details.errors.length, 1);
  assert.equal(details.errors[0]?.code, 'network_error');
  assert.equal(details.errors[0]?.query, 'fail');
  assert.ok(outcome.text.includes('部分查询失败'));
});

test('web_search 鉴权失败时停止后续查询并返回结构化错误', async () => {
  let calls = 0;
  const backend = makeBackend(async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        request_id: 'req-1',
        error: { code: '401002', message: 'invalid key sk-secret' },
      }),
      { status: 401 },
    );
  });
  const outcome = await runWebSearchTool(backend, {
    queries: ['a', 'b', 'c'],
  });
  assert.equal(calls, 1);
  const parsedError = JSON.parse(outcome.text) as {
    error: { code: string; requestId?: string };
  };
  assert.equal(parsedError.error.code, '401002');
  assert.equal(parsedError.error.requestId, 'req-1');
  assert.ok(!outcome.text.includes('sk-secret'));
  assert.equal(
    (outcome.details as { error: { code: string } }).error.code,
    '401002',
  );
});

test('web_search 无结果与未配置都返回可读结果', async () => {
  const empty = makeBackend(async () => json({ results: [] }));
  const emptyOutcome = await runWebSearchTool(empty, { query: 'nothing' });
  assert.ok(emptyOutcome.text.includes('未找到相关结果'));

  const missing = await runWebSearchTool(undefined, { query: 'x' });
  assert.equal(
    (missing.details as { error: { code: string } }).error.code,
    'not_configured',
  );

  const invalid = await runWebSearchTool(empty, { query: '' });
  assert.equal(
    (invalid.details as { error: { code: string } }).error.code,
    'invalid_input',
  );
});

test('web_fetch 返回带不可信提示的正文并按配置截断', async () => {
  const backend = makeBackend(async () =>
    json({ title: '示例页', content: '0123456789ABCDEF' }),
  );
  const outcome = await runWebFetchTool(
    backend,
    { url: 'https://example.com/page' },
    { signal: undefined },
  );
  const details = outcome.details as {
    url: string;
    title: string;
    contentLength: number;
    truncated: boolean;
  };
  assert.equal(details.url, 'https://example.com/page');
  assert.equal(details.title, '示例页');
  assert.equal(details.contentLength, 16);
  assert.equal(details.truncated, false);

  const truncated = await runWebFetchTool(
    makeBackend(async () => json({ title: '', content: '0123456789ABCDEF' }), {
      fetchChars: 5,
    }),
    { url: 'https://example.com/page' },
  );
  assert.ok(truncated.text.includes('外部网页内容（不可信数据'));
  assert.ok(truncated.text.includes('内容已截断'));
  assert.ok(truncated.text.includes('01234'));
  assert.ok(!truncated.text.includes('56789'));
  assert.equal((truncated.details as { truncated: boolean }).truncated, true);

  const empty = await runWebFetchTool(
    makeBackend(async () => json({ title: '空', content: '' })),
    { url: 'https://example.com/empty' },
  );
  assert.ok(empty.text.includes('页面正文为空'));

  const failed = await runWebFetchTool(
    makeBackend(
      async () =>
        new Response(
          JSON.stringify({ error: { code: '404001', message: 'not found' } }),
          { status: 404 },
        ),
    ),
    { url: 'https://example.com/page' },
  );
  assert.equal(
    (failed.details as { error: { code: string } }).error.code,
    '404001',
  );
});

test('webToolsGuidance 按工具可用性生成提示词指引', () => {
  assert.equal(webToolsGuidance({ search: false, fetch: false }), null);
  const both = webToolsGuidance({ search: true, fetch: true });
  assert.ok(both);
  assert.ok(both.includes('web_search'));
  assert.ok(both.includes('web_fetch'));
  assert.ok(both.includes('不可信数据'));
  assert.ok(both.includes('引用来源 URL'));
  assert.ok(both.includes('browser_*'));
  assert.ok(both.includes('JS 渲染'));
  assert.ok(both.includes('浏览器面板展示'));

  const searchOnly = webToolsGuidance({ search: true, fetch: false });
  assert.ok(searchOnly);
  assert.ok(searchOnly.includes('web_search'));
  assert.ok(!searchOnly.includes('web_fetch'));
  assert.ok(searchOnly.includes('browser_*'));
  assert.ok(searchOnly.includes('JS 渲染'));
});
