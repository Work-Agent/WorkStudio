import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

interface ViewInfo {
  id: string;
  title: string;
  url?: string;
}

interface TabInfo {
  id: string;
  url: string;
  active: boolean;
}

/**
 * 网页跳转：服务端 302 与客户端跳转（SPA 首屏之后才去统一登录）都跟随到底，
 * 地址栏与标签停在最终文档上，历史回退回到上一条真正浏览过的地址。
 */
export default defineCase({
  id: 'browser.redirect',
  title: '302 与客户端跳转后地址停在最终文档，回退可用',
  tags: ['dev', 'ci'],
  async run(ctx) {
    let sso = '';
    const ssoServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>统一登录</title></head><body>' +
          '<article><h1>统一登录</h1></article></body></html>',
      );
    });
    const appServer = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      // 站内 302：浏览器应停在最终文档，而不是跳转的中转地址。
      if (path === '/hop') {
        res.writeHead(302, { location: '/landing' }).end();
        return;
      }
      const title = path === '/spa' ? '运维平台' : '落地页';
      const jump =
        path === '/spa'
          ? `<script>location.href = ${JSON.stringify(`${sso}/login`)}</script>`
          : '';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>${title}</title></head><body>` +
          `<article><h1>${title}</h1><p>正文内容。</p></article>${jump}</body></html>`,
      );
    });
    await new Promise<void>((resolve) =>
      appServer.listen(0, '127.0.0.1', resolve),
    );
    const address = appServer.address();
    if (!address || typeof address === 'string') {
      appServer.close();
      ssoServer.close();
      throw new Error('no address');
    }
    const origin = `http://127.0.0.1:${address.port}`;

    const views = async (): Promise<ViewInfo[]> =>
      (await ctx.legacyBridge.peek<ViewInfo[]>('/views')) ?? [];
    const activeTab = async (): Promise<TabInfo | null> =>
      ctx.evaluate(async () => {
        const snapshot = (await window.workStudio.subscribe(
          'browser',
          `${String(window.workStudio.workspaceId)}/tabs`,
        )) as { tabs?: TabInfo[] } | null;
        return (snapshot?.tabs ?? []).find((tab) => tab.active) ?? null;
      });
    const navigate = async (id: string, url: string): Promise<void> => {
      await ctx.evaluate(
        async (input) => {
          const target = input as { id: string; url: string };
          const result = await window.workStudio.command(
            'browser',
            `${String(window.workStudio.workspaceId)}/tabs`,
            'navigate',
            target,
          );
          if (!result.ok) throw new Error(result.error.message);
        },
        { id, url },
      );
    };
    const goBack = async (id: string): Promise<void> => {
      await ctx.evaluate(async (viewId) => {
        const result = await window.workStudio.command(
          'shell',
          `${String(window.workStudio.workspaceId)}/views`,
          'goBack',
          { id: viewId },
        );
        if (!result.ok) throw new Error(result.error.message);
      }, id);
    };

    try {
      sso = await new Promise<string>((resolve) => {
        ssoServer.listen(0, '127.0.0.1', () => {
          const bound = ssoServer.address();
          if (!bound || typeof bound === 'string') {
            resolve('');
            return;
          }
          resolve(`http://127.0.0.1:${bound.port}`);
        });
      });
      if (!sso) throw new Error('统一登录服务没有启动');
      const loginUrl = `${sso}/login`;

      // ① 客户端跳转：首屏之后才去统一登录，地址要跟到登录页。
      const workspace = await ctx.legacyBridge.peek<{ id: string }>(
        '/workspaces/current',
      );
      if (!workspace) throw new Error('workspace not ready');
      await ctx.legacyBridge.call(
        `/workspaces/${workspace.id}/sites/web/open`,
        { url: `${origin}/spa` },
      );
      const login = await ctx.waitForPage(/\/login/, { text: '统一登录' });
      await login.expect.text('h1', '统一登录');
      await ctx.expect.poll(
        async () => (await views()).some((view) => view.url === loginUrl),
        '客户端跳转后视图地址没有跟到统一登录',
      );
      await ctx.expect.poll(
        async () => (await activeTab())?.url === loginUrl,
        '客户端跳转后标签地址没有跟到统一登录',
      );

      // ② 服务端 302：地址停在最终文档，而不是 /hop。
      const startedFrom = (await views()).find((view) => view.url === loginUrl);
      if (!startedFrom) throw new Error('没有打开网页视图');
      const tab = await activeTab();
      if (!tab) throw new Error('没有激活的标签');
      await navigate(tab.id, `${origin}/hop`);
      await ctx.expect.poll(
        async () =>
          (await views()).some((view) => view.url === `${origin}/landing`),
        '302 之后地址没有停在最终文档',
      );

      // ③ 后退：回到上一条历史（统一登录页）。
      await goBack(startedFrom.id);
      await ctx.expect.poll(
        async () =>
          (await views()).some(
            (view) => view.id === startedFrom.id && view.url === loginUrl,
          ),
        '后退没有回到统一登录页',
      );
    } finally {
      ssoServer.close();
      appServer.close();
      // 只关这次开的网页，不动别的用例留下的视图。
      for (const view of await views().catch(() => [])) {
        if (!view.url) continue;
        if (view.url.startsWith(origin) || view.url.startsWith(sso)) {
          await ctx.legacyBridge.call(`/views/${view.id}/close`).catch(() => {
            /* 视图可能已经不在 */
          });
        }
      }
    }
  },
});
