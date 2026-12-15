import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

/**
 * 站点采集：菜单 + sitemap + 页面链接发现页树，按「最多页数」截断后逐页抓取。
 * 页序：种子页 → 菜单 / 导航 → sitemap → 其余链接；同一路径的 query 变体只算一个页面。
 */
export default defineCase({
  id: 'snapshots.crawl',
  title: '站点采集优先走菜单，再按 sitemap 与链接发现页面并遵守页数上限',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    let origin = '';
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      const send = (html: string, type = 'text/html; charset=utf-8'): void => {
        res.writeHead(200, { 'content-type': type });
        res.end(html);
      };
      if (path === '/robots.txt') {
        send(`User-agent: *\nSitemap: ${origin}/sitemap.xml\n`, 'text/plain');
        return;
      }
      // 站内 302：跳到已经采过的详情页（真实后台的「换个 id 还是同一张页」）。
      if (path === '/r') {
        res.writeHead(302, { location: '/q?id=1' }).end();
        return;
      }
      if (path === '/sitemap.xml') {
        send(
          `<?xml version="1.0"?><urlset><url><loc>${origin}/c</loc></url></urlset>`,
          'application/xml',
        );
        return;
      }
      const title =
        path === '/a'
          ? '页面 A'
          : path === '/b'
            ? '页面 B'
            : path === '/c'
              ? '页面 C'
              : path === '/q'
                ? '页面 Q'
                : '站点首页';
      // /q 的 query 变体是同一张详情页：只应采第一个。
      // 菜单写在正文链接之后：队列仍应先走菜单，证明优先级不是靠 DOM 顺序。
      const links =
        path === '/'
          ? '<a href="/a">A</a><a href="/b">B</a>' +
            '<a href="/q?id=1">Q1</a><a href="/q?id=2">Q2</a>' +
            '<a href="/q?id=3">Q3</a><a href="/r">R</a>' +
            '<nav><a href="/nav">菜单页</a></nav>'
          : path === '/q'
            ? '<a href="/q?id=4">Q4</a>'
            : '';
      // 渲染后才出现的链接：只能从采集到的那一页 DOM 里发现。
      const script =
        path === '/'
          ? `<script>const d=document.createElement('a');d.href='/d';d.textContent='D';document.querySelector('article').appendChild(d)</script>`
          : '';
      // /c 故意没有 <title>：标题要回落到 h1。
      const head = path === '/c' ? '' : `<title>${title}</title>`;
      send(
        `<!doctype html><html><head>${head}</head><body><article><h1>${title}</h1><p>正文。</p>${links}</article>${script}</body></html>`,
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

    /** 采集是后台会话：命令只负责发起，进度从 `web/web` 的 crawl 字段读。 */
    const startCrawl = async (max: number): Promise<void> => {
      await ctx.evaluate(
        async (input) => {
          const { seed, max } = input as { seed: string; max: number };
          const response = await window.workStudio.command(
            'web',
            'web',
            'crawl',
            { url: seed, max },
          );
          if (!response.ok) throw new Error(response.error.message);
        },
        { seed: `${origin}/`, max },
      );
    };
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
    const snapshotsOf = async (): Promise<
      Array<{ url: string; ref: string }>
    > =>
      ctx.evaluate(async (base) => {
        const response = await window.workStudio.command(
          'web',
          'web',
          'list',
          {},
        );
        if (!response.ok) throw new Error(response.error.message);
        return (response.data as Array<{ url: string; ref: string }>).filter(
          (item) => item.url.startsWith(base as string),
        );
      }, origin);

    try {
      // 上限 8，实际只应收 7 页：/r 的 302 落回已采过的 /q，不再记一遍。
      await ctx.legacyBridge.call('/settings/open', { pageId: 'appearance' });
      const activeUrl = async () =>
        (
          await ctx.legacyBridge.peek<Array<{ active: boolean; url: string }>>(
            '/views',
          )
        )?.find((item) => item.active)?.url;
      await startCrawl(8);
      if ((await activeUrl()) !== 'work://studio/settings/appearance')
        throw new Error('采集启动时抢占了当前标签');
      await ctx.legacyBridge.call('/settings/open', { pageId: 'account' });
      await ctx.expect.poll(
        async () => {
          const state = await crawlState();
          if (state?.status === 'done') {
            if (state.done !== 7) {
              throw new Error(
                `采到 ${state.done} 页（应为 7）：${state.message ?? ''}`,
              );
            }
            return true;
          }
          // 终态不是 done 时把实际结果报出来，别只报一句超时。
          if (state && state.status !== 'running') {
            throw new Error(
              `采集提前结束：${state.status} ${state.message ?? ''}`,
            );
          }
          return false;
        },
        '采集没有按页数上限走完',
        { timeoutMs: 40_000 },
      );

      if ((await activeUrl()) !== 'work://studio/settings/account')
        throw new Error('采集导航抢占了用户选择的标签');
      // 种子页 + sitemap 页 + 页内链接页；/d 只有渲染后才有，
      // /q 只有第一个 query 变体（?id=1），其余同路径变体不算新页面。
      await ctx.expect.poll(async () => {
        const mine = (await snapshotsOf()).map((item) =>
          item.url.replace(origin, ''),
        );
        return (
          ['/', '/a', '/b', '/c', '/d', '/q?id=1'].every((path) =>
            mine.includes(path),
          ) &&
          !mine.some((path) => path.startsWith('/q?') && path !== '/q?id=1')
        );
      }, '站点快照没有按 sitemap 与链接发现');

      // 没有 <title> 的页面用 h1 兜底，文件头部不会空。
      await ctx.expect.poll(
        async () =>
          ctx.evaluate(async (base) => {
            const list = await window.workStudio.command(
              'web',
              'web',
              'list',
              {},
            );
            if (!list.ok) return false;
            const entry = (
              list.data as Array<{ url: string; ref: string }>
            ).find((item) => item.url === `${base}/c`);
            if (!entry) return false;
            const items = (await window.workStudio.read(
              entry.ref,
            )) as unknown as Array<{ text?: string }>;
            const head = items[0]?.text ?? '';
            return head.includes('title: "页面 C"');
          }, origin),
        '没有 title 的页面没有回落到 h1',
      );

      // 已收录的页面不再入队：同一个站点再采一次，不重复导航也不重复收录。
      await startCrawl(7);
      await ctx.expect.poll(
        async () => {
          const state = await crawlState();
          return state?.status === 'done' && state.done === 0;
        },
        '已收录的页面被重新采集',
        { timeoutMs: 40_000 },
      );
      const again = await snapshotsOf();
      if (again.length !== 7) {
        throw new Error(`已收录的页面被重复收录：${again.length} 页`);
      }

      // 清空后再用较小的上限采一次：证明「最多页数」真的截断。
      await ctx.evaluate(async (host) => {
        await window.workStudio.command('web', 'web', 'removeSite', {
          domain: String(host),
        });
      }, site);
      // 页数上限 2：种子页之后先走菜单页，而不是 DOM 里更早出现的正文链接。
      await startCrawl(2);
      await ctx.expect.poll(
        async () => {
          const state = await crawlState();
          if (state?.status === 'done') return state.done === 2;
          if (state && state.status !== 'running') {
            throw new Error(
              `采集提前结束：${state.status} ${state.message ?? ''}`,
            );
          }
          return false;
        },
        '页数上限没有生效',
        { timeoutMs: 40_000 },
      );
      const limited = (await snapshotsOf()).map((item) =>
        item.url.replace(origin, ''),
      );
      if (limited.length !== 2 || !limited.includes('/nav')) {
        throw new Error(
          `菜单没有优先、或页数上限没有生效：${limited.join(', ')}`,
        );
      }
      if (limited.includes('/a')) {
        throw new Error(`正文链接抢在菜单前面：${limited.join(', ')}`);
      }
    } finally {
      server.close();
    }
  },
});
