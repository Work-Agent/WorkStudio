import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

export default defineCase({
  id: 'browser.open',
  title: '打开临时浏览器视图',
  tags: ['dev', 'ci'],
  async run(ctx) {
    const slow = Promise.withResolvers<void>();
    const server = createServer(async (req, res) => {
      if (req.url === '/pending?id=1') await slow.promise;
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/redir') {
        res.writeHead(302, { location: '/target' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<html><head><title>E2E Browser</title></head><body><h1>${
          path === '/' ? 'E2E Browser' : path
        }</h1></body></html>`,
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('no address');
    }
    const url = `http://127.0.0.1:${address.port}/`;

    try {
      const workspace = await ctx.legacyBridge.peek<{ id: string }>(
        '/workspaces/current',
      );
      if (!workspace) throw new Error('workspace not ready');
      await ctx.legacyBridge.call(
        `/workspaces/${workspace.id}/sites/web/open`,
        {
          url,
        },
      );

      const page = await ctx.waitForPage(new RegExp(String(address.port)));
      await page.expect.text('h1', 'E2E Browser');
      await ctx.expect.poll(
        async () =>
          (await page.evaluate(() => typeof window.__e2eBridge)) ===
          'undefined',
        '浏览器页不应暴露 workStudio bridge',
      );

      // 同一地址 / 同一页面（仅 query/hash 差异）/ 重定向来源重复打开时复用标签。
      const origin = `http://127.0.0.1:${address.port}`;
      const openTab = (path: string, background = false) =>
        ctx.evaluate(
          async (input) => {
            const { base, path, background } = input as {
              base: string;
              path: string;
              background: boolean;
            };
            const wsid = window.workStudio.workspaceId;
            if (!wsid) throw new Error('窗口未绑定工作区');
            const result = await window.workStudio.command(
              'browser',
              `${wsid}/tabs`,
              'open',
              { url: base + path, background },
            );
            if (!result.ok) throw new Error(result.error.message);
            return (result.data as { id: string }).id;
          },
          { base: origin, path, background },
        );
      const tabs = () =>
        ctx.evaluate(async () => {
          const wsid = window.workStudio.workspaceId;
          if (!wsid) return [];
          const state = (await window.workStudio.subscribe(
            'browser',
            `${wsid}/tabs`,
          )) as { tabs?: Array<{ id: string; url: string }> } | null;
          return (state?.tabs ?? []).map((tab) => ({
            id: tab.id,
            url: tab.url,
          }));
        });

      const initial = await tabs();
      const rootId = await openTab('/');
      if ((await tabs()).length !== initial.length) {
        throw new Error('重复打开根地址不应新增标签');
      }
      if ((await tabs()).every((tab) => tab.id !== rootId)) {
        throw new Error('复用的根标签不在标签列表里');
      }

      const sameFirst = await openTab('/same');
      const sameSecond = await openTab('/same');
      const sameHash = await openTab('/same#part');
      if (sameFirst !== sameSecond || sameFirst !== sameHash) {
        throw new Error('同一 URL（含 hash 差异）应复用同一个标签');
      }
      const readUrl = (id: string) =>
        ctx.evaluate(async (id) => {
          const result = await window.workStudio.command(
            'browser',
            `${window.workStudio.workspaceId}/tabs`,
            'evaluate',
            { id: id as string, script: 'location.href' },
          );
          if (!result.ok) throw new Error(result.error.message);
          return result.data as string;
        }, id);
      await ctx.expect.poll(
        async () => (await readUrl(sameHash)) === origin + '/same#part',
        '复用标签后网页没有切到请求的 hash',
      );
      const afterSame = await tabs();
      if (afterSame.filter((tab) => tab.url.includes('/same')).length !== 1) {
        throw new Error('同一 URL 打开了多个标签');
      }

      const pageFirst = await openTab('/page?filter=a');
      const pageSecond = await openTab('/page?filter=b');
      if (pageFirst !== pageSecond) {
        throw new Error('同一路径不同 query 应复用同一个页面标签');
      }
      await ctx.expect.poll(
        async () =>
          (await tabs()).some(
            (tab) => tab.id === pageFirst && tab.url.endsWith('/page?filter=b'),
          ),
        '复用的页面标签没有导航到新 query',
      );
      if (
        (await tabs()).filter((tab) => tab.url.includes('/page?')).length !== 1
      ) {
        throw new Error('同一页面的不同 query 打开了多个标签');
      }

      const redirFirst = await openTab('/redir');
      const redirSecond = await openTab('/redir');
      if (redirFirst !== redirSecond) {
        throw new Error('重定向入口重复打开应复用同一个标签');
      }
      const redirected = await openTab('/redir?background', true);
      await ctx.expect.poll(
        async () =>
          (await readUrl(redirected)) === origin + '/target' &&
          (await tabs()).some(
            (tab) => tab.id === redirected && tab.url === origin + '/target',
          ),
        '后台重定向后标签地址与实际文档不一致',
      );

      const concurrent = await ctx.evaluate(async (base) => {
        const wsid = window.workStudio.workspaceId;
        if (!wsid) throw new Error('窗口未绑定工作区');
        const open = async () => {
          const result = await window.workStudio.command(
            'browser',
            `${wsid}/tabs`,
            'open',
            { url: `${String(base)}/concurrent` },
          );
          if (!result.ok) throw new Error(result.error.message);
          return (result.data as { id: string }).id;
        };
        return Promise.all([open(), open()]);
      }, origin);
      if (concurrent[0] !== concurrent[1]) {
        throw new Error('并发打开同一地址应只创建一个标签');
      }
      await ctx.expect.poll(
        async () =>
          (await tabs()).filter((tab) => tab.url.includes('/concurrent'))
            .length === 1,
        '并发打开同一地址产生了重复标签',
      );

      // 已有同路径标签时，并发的两张单据也不能相互覆盖。
      const records = await ctx.evaluate(async (base) => {
        return Promise.all(
          ['?id=1', '?id=2'].map(async (suffix) => {
            const result = await window.workStudio.command(
              'browser',
              `${window.workStudio.workspaceId}/tabs`,
              'open',
              { url: String(base) + '/page' + suffix },
            );
            if (!result.ok) throw new Error(result.error.message);
            return (result.data as { id: string }).id;
          }),
        );
      }, origin);
      if (records[0] === records[1])
        throw new Error('并发打开不同单据共用了标签');
      await ctx.expect.poll(async () => {
        const urls = await Promise.all(records.map(readUrl));
        if (
          urls[0] === origin + '/page?id=1' &&
          urls[1] === origin + '/page?id=2'
        )
          return true;
        throw new Error(JSON.stringify({ records, urls }));
      }, '并发标签的实际文档与请求的单据不一致');

      // 首张单据尚未返回任何内容，第二张单据不能打断它的导航。
      const loading = await openTab('/pending?id=1');
      const ready = await openTab('/pending?id=2');
      if (loading === ready) throw new Error('新单据覆盖了仍在加载的标签');
      slow.resolve();
      await ctx.expect.poll(
        async () =>
          (await readUrl(loading)) === origin + '/pending?id=1' &&
          (await readUrl(ready)) === origin + '/pending?id=2',
        '慢页面返回后两张单据的实际地址不正确',
      );
    } finally {
      slow.resolve();
      const origin = `http://127.0.0.1:${address.port}`;
      server.close();
      const open =
        (await ctx.legacyBridge.peek<Array<{ id: string; url?: string }>>(
          '/views',
        )) ?? [];
      for (const item of open) {
        if (!item.url?.startsWith(origin)) continue;
        await ctx.legacyBridge
          .call(`/views/${item.id}/close`)
          .catch(() => undefined);
      }
    }
  },
});
