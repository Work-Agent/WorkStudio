import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

/**
 * 网页标签的导航归属：
 *   ① 页面内链接 → 留在本视图（不离开应用）
 *   ② target=_blank / window.open → 浏览器面临时标签（不落系统浏览器）
 */
export default defineCase({
  id: 'browser.links',
  title: '网页内跳转留在应用内，新窗口开临时标签',
  tags: ['dev', 'ci'],
  async run(ctx) {
    const page = (name: string) =>
      `<html><body><h1 id="page">${name}</h1>` +
      `<a id="same" href="/same">same</a>` +
      `<a id="blank" href="/popup" target="_blank">blank</a>` +
      `</body></html>`;
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      const path = (req.url ?? '/').split('?')[0];
      res.end(page(path === '/' ? 'HOME' : path.slice(1).toUpperCase()));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('no address');
    }
    const origin = `http://127.0.0.1:${address.port}`;

    try {
      const workspace = await ctx.legacyBridge.peek<{ id: string }>(
        '/workspaces/current',
      );
      if (!workspace) throw new Error('workspace not ready');
      await ctx.legacyBridge.call(
        `/workspaces/${workspace.id}/sites/web/open`,
        {
          url: `${origin}/`,
        },
      );

      const home = await ctx.waitForPage(new RegExp(String(address.port)));
      await home.expect.text('#page', 'HOME');

      // ① 同视图跳转：地址变化但页面仍在应用内
      await home.evaluate(() => document.getElementById('same')?.click());
      await ctx.expect.poll(
        async () => (await home.evaluate(() => location.pathname)) === '/same',
        '页面内链接应在本视图内导航',
      );
      await home.expect.text('#page', 'SAME');

      // ② 新窗口：落到浏览器面的临时标签，原标签保持不动
      await home.evaluate(() => document.getElementById('blank')?.click());
      const popup = await ctx.waitForPage(/\/popup/);
      await popup.expect.text('#page', 'POPUP');
      const activeWeb = async (url: string) =>
        ctx.evaluate(async (target) => {
          const ws = window.workStudio.workspaceId;
          const views = (await window.workStudio.subscribe(
            'shell',
            `${ws}/views`,
          )) as Array<{ id: string; active: boolean; url: string }>;
          const browser = (await window.workStudio.subscribe(
            'browser',
            `${ws}/tabs`,
          )) as { activeId: string };
          const active = views.filter((view) => view.active);
          return (
            active.length === 1 &&
            active[0]?.url === target &&
            active[0]?.id === browser.activeId
          );
        }, url);
      await ctx.expect.poll(
        () => activeWeb(`${origin}/popup`),
        '新网页与标签栏没有同步激活',
      );
      await ctx.expect.poll(
        async () => (await home.evaluate(() => location.pathname)) === '/same',
        '新窗口不应替换原标签',
      );
      const tabs =
        await ctx.legacyBridge.peek<Array<{ id: string; active: boolean }>>(
          '/views',
        );
      const popupId = tabs?.find((tab) => tab.active)?.id;
      if (!popupId) throw new Error('找不到新标签');
      await ctx.legacyBridge.call(`/views/${popupId}/close`);
      await ctx.expect.poll(
        () => activeWeb(`${origin}/same`),
        '关闭新网页后没有回到来源标签',
      );
    } finally {
      server.close();
    }
  },
});
