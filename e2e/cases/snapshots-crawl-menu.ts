import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

const MENU =
  '<aside>' +
  '<div role="menuitem" id="toggle" aria-expanded="false">分组</div>' +
  '<ul role="menu" id="sub" style="display:none">' +
  '<li role="menuitem" id="a">子页甲</li>' +
  '<li role="menuitem" id="b">子页乙</li>' +
  '</ul>' +
  '<div role="menuitem" id="plain">概览</div>' +
  // 没有 role 的自定义菜单行：真实后台常见，只靠 cursor:pointer 认。
  '<div id="plain2" style="cursor:pointer">报表</div>' +
  '</aside>';

const BIND =
  '<script>' +
  'const toggle = document.getElementById("toggle");' +
  'const sub = document.getElementById("sub");' +
  // 和 Ant Design 一样：hover 展开，click 不打开。
  'toggle.onmouseenter = () => {' +
  '  toggle.setAttribute("aria-expanded", "true");' +
  '  sub.style.display = "block";' +
  '};' +
  // 菜单在 iframe 里：点菜单换的是顶层页面的地址（和真实后台的外壳同构）。
  'const go = (id, url) => {' +
  '  const el = document.getElementById(id);' +
  '  if (el) el.onclick = () => { window.top.location.href = url };' +
  '};' +
  'go("a", "/p/a");' +
  'go("b", "/p/b");' +
  'go("plain", "/p/panel");' +
  'go("plain2", "/p/report");' +
  'go("row", "/detail?id=2");' +
  '</script>';

/**
 * 纯点击驱动的后台（菜单里没有 <a href>）：展开子菜单、点它的每个子项，
 * 地址全部入队，由队列统一采集；正文里的按钮（行操作 / 详情）不碰。
 * 同一菜单项只点一次，队列按「站点 + 路径」去重。
 */
export default defineCase({
  id: 'snapshots.crawl-menu',
  title: '采集展开子菜单逐个入队，正文按钮不碰',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    let origin = '';
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const title =
        path === '/p/a'
          ? '子页甲'
          : path === '/p/b'
            ? '子页乙'
            : path === '/p/panel'
              ? '概览'
              : path === '/p/report'
                ? '报表'
                : path === '/detail'
                  ? '详情'
                  : '站点首页';
      if (path === '/menu') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><title>菜单</title></head><body>` +
            MENU +
            BIND +
            '</body></html>',
        );
        return;
      }
      const content =
        path === '/'
          ? '<button id="row">详情</button>'
          : `<p>${title}正文。</p>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>${title}</title></head><body>` +
          // 侧栏菜单在 iframe 里：和壳页面后台一样，菜单项不在顶层文档。
          '<iframe src="/menu" style="width:280px;height:320px;border:0"></iframe>' +
          `<article><h1>${title}</h1>${content}</article>` +
          '</body></html>',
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
    origin = `http://127.0.0.1:${address.port}`;
    const site = new URL(origin).host;

    const crawlState = async (): Promise<{
      status: string;
      done: number;
      message?: string;
    } | null> =>
      ctx.evaluate(async () => {
        const snapshot = (await window.workStudio.subscribe('web', 'web')) as {
          crawl?: { status: string; done: number; message?: string };
        } | null;
        return snapshot?.crawl ?? null;
      });
    const snapshots = async (): Promise<string[]> =>
      ctx.evaluate(async () => {
        const result = await window.workStudio.command(
          'web',
          'web',
          'list',
          {},
        );
        if (!result.ok) throw new Error(result.error.message);
        return (result.data as Array<{ url: string }>).map((item) => item.url);
      });

    try {
      // 持久化的 dev 窗口会带着上一次的快照：先清掉，用例才能重复跑。
      await ctx.evaluate(async (host) => {
        await window.workStudio.command('web', 'web', 'removeSite', {
          domain: String(host),
        });
      }, site);
      await ctx.evaluate(async (seed) => {
        const result = await window.workStudio.command('web', 'web', 'crawl', {
          url: seed as string,
          max: 10,
        });
        if (!result.ok) throw new Error(result.error.message);
      }, `${origin}/`);
      // 种子页 + 概览 + 报表 + 子页甲 + 子页乙：角色化菜单与自定义菜单行都要经队列采到。
      await ctx.expect.poll(
        async () => {
          const state = await crawlState();
          if (state?.status === 'done') return state.done === 5;
          if (state && state.status !== 'running') {
            throw new Error(
              `采集提前结束：${state.status} ${state.message ?? ''}`,
            );
          }
          return false;
        },
        '子菜单里的页面没有全部入队',
        { timeoutMs: 60_000 },
      );

      const list = (await snapshots()).map((url) => url.replace(origin, ''));
      for (const path of ['/', '/p/a', '/p/b', '/p/panel', '/p/report']) {
        if (!list.includes(path)) {
          throw new Error(`菜单页没有进快照：${path}（${list.join(', ')}）`);
        }
      }
      if (list.some((url) => url.startsWith('/detail'))) {
        throw new Error('正文按钮被点了：采集不应进入详情页');
      }
    } finally {
      server.close();
      await ctx
        .evaluate(async (host) => {
          await window.workStudio.command('web', 'web', 'removeSite', {
            domain: String(host),
          });
        }, site)
        .catch(() => undefined);
      const open =
        (await ctx.legacyBridge.peek<Array<{ id: string; url?: string }>>(
          '/views',
        )) ?? [];
      for (const view of open) {
        if (!view.url?.startsWith(origin)) continue;
        await ctx.legacyBridge
          .call(`/views/${view.id}/close`)
          .catch(() => undefined);
      }
    }
  },
});
