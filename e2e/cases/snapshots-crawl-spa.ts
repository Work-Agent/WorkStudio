import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

interface Entry {
  url: string;
  title: string;
  ref: string;
  route?: string[];
}

/**
 * 同 URL 的 iframe SPA（金蝶云星空同款）：菜单点击只换 iframe 里的文档内容，
 * 顶层与子帧 URL 都不变。采集应按点击菜单建立虚拟路由页、各自落快照，
 * 并回到种子页恢复菜单后继续点下一项。
 */
export default defineCase({
  id: 'snapshots.crawl-spa',
  title: '采集同 URL 的 iframe SPA：按逻辑路由收多屏并建树',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    let origin = '';
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (path === '/portal/home') {
        res.end(
          '<!doctype html><html><head><title>SPA 壳</title></head><body>' +
            '<iframe src="/app" style="width:100%;height:600px;border:0"></iframe>' +
            '</body></html>',
        );
        return;
      }
      if (path === '/app') {
        res.end(
          '<!doctype html><html><head><title>SPA</title></head><body>' +
            '<aside>' +
            '<div role="menuitem" id="m-a" style="cursor:pointer;padding:8px">单据甲</div>' +
            '<div role="menuitem" id="m-b" style="cursor:pointer;padding:8px">单据乙</div>' +
            '</aside>' +
            '<article id="screen"><h1>工作台</h1><p>控制台内容。</p></article>' +
            '<script>' +
            'const show = (name, body) => {' +
            '  document.body.innerHTML = "<article id=\\"screen\\"><h1>" + name + "</h1><p>" + body + "</p></article>";' +
            '};' +
            'document.getElementById("m-a").onclick = () => show("单据甲", "甲页面正文内容。");' +
            'document.getElementById("m-b").onclick = () => show("单据乙", "乙页面正文内容。");' +
            '</script>' +
            '</body></html>',
        );
        return;
      }
      res.end('<!doctype html><html><body>not found</body></html>');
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
    const snapshots = async (): Promise<Entry[]> =>
      ctx.evaluate(async () => {
        const result = await window.workStudio.command(
          'web',
          'web',
          'list',
          {},
        );
        if (!result.ok) throw new Error(result.error.message);
        return result.data as Entry[];
      });

    try {
      await ctx.evaluate(
        async (input) => {
          const { seed, host } = input as { seed: string; host: string };
          await window.workStudio.command('web', 'web', 'removeSite', {
            domain: host,
          });
          const result = await window.workStudio.command(
            'web',
            'web',
            'crawl',
            {
              url: seed,
              max: 5,
            },
          );
          if (!result.ok) throw new Error(result.error.message);
        },
        { seed: `${origin}/portal/home`, host: site },
      );

      await ctx.expect.poll(
        async () => {
          const state = await crawlState();
          if (state?.status === 'done') {
            if (state.done !== 3) {
              throw new Error(
                `应采到壳页 + 两屏共 3 页，实际 ${state.done}：${state.message ?? ''}`,
              );
            }
            return true;
          }
          if (state && state.status !== 'running') {
            throw new Error(
              `采集提前结束：${state.status} ${state.message ?? ''}`,
            );
          }
          return false;
        },
        '同 URL 的 SPA 屏没有全部收录',
        { timeoutMs: 60_000 },
      );

      const ours = (await snapshots()).filter((item) =>
        item.url.startsWith(origin),
      );
      const byTitle = (title: string): Entry | undefined =>
        ours.find((item) => item.title === title);
      for (const title of ['单据甲', '单据乙']) {
        const entry = byTitle(title);
        if (!entry) {
          throw new Error(
            `缺少虚拟路由页 ${title}：${ours.map((item) => item.title).join(', ')}`,
          );
        }
        if (entry.url !== `${origin}/portal/home`) {
          throw new Error(`虚拟路由页的真实 URL 不应变化：${entry.url}`);
        }
        if (!entry.route?.includes(title)) {
          throw new Error(
            `虚拟路由页缺少 route：${JSON.stringify(entry.route)}`,
          );
        }
        const doc = await ctx.evaluate(async (ref) => {
          const result = await window.workStudio.command('web', 'web', 'doc', {
            ref: ref as string,
          });
          if (!result.ok) throw new Error(result.error.message);
          return result.data as { markdown?: string };
        }, entry.ref);
        if (
          !doc.markdown?.includes(
            title === '单据甲' ? '甲页面正文内容' : '乙页面正文内容',
          )
        ) {
          throw new Error(`${title} 的快照正文不对`);
        }
      }
      const refs = new Set(ours.map((item) => item.ref));
      if (refs.size !== ours.length) {
        throw new Error('虚拟路由页与壳页的快照 ref 发生了碰撞');
      }

      // 逻辑路由投影成站点树：域 → portal 目录 → 壳页 + 两屏。
      const tree = await ctx.evaluate(async (host) => {
        const root = await window.workStudio.ls(`sites://${String(host)}`);
        const folder = root.find((entry) => entry.name === 'portal');
        const children = folder ? await window.workStudio.ls(folder.ref) : [];
        return {
          root: root.map((entry) => `${entry.type}:${entry.name}`),
          children: children.map((entry) => `${entry.type}:${entry.name}`),
        };
      }, site);
      if (!tree.root.includes('dir:portal')) {
        throw new Error(`站点树根没有 portal 目录：${tree.root.join(', ')}`);
      }
      if (
        tree.children.length !== 3 ||
        !tree.children.every((name) => name.startsWith('file:'))
      ) {
        throw new Error(
          `portal 目录下应有壳页 + 2 个快照文件：${tree.children.join(', ')}`,
        );
      }
      // 从侧栏依次打开同 URL 的两个菜单，核对选中行和实际显示的正文。
      await ctx.evaluate(() => {
        document
          .querySelector<HTMLButtonElement>(
            '[data-testid="saved-webpages-toggle"][aria-expanded="false"]',
          )
          ?.click();
      });
      await ctx.expect.visible(
        '[data-testid="snapshots-folder"][title="portal"]',
      );
      for (const title of ['单据甲', '单据乙']) {
        const target = title + '\n' + origin + '/portal/home';
        await ctx.evaluate((label) => {
          const row = Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              '[data-testid="snapshots-row"]',
            ),
          ).find((button) => button.title === label);
          if (!row) throw new Error('未找到菜单快照 ' + label);
          row.click();
        }, target);
        const page = await ctx.waitForPage(
          new RegExp(
            '^work://studio/snapshot\\?.*&route=.*' + encodeURIComponent(title),
          ),
        );
        await ctx.expect.poll(
          async () =>
            (await page.text('[data-testid="snapshot-body"]')).includes(
              title === '单据甲' ? '甲页面正文内容' : '乙页面正文内容',
            ),
          title + ' 打开了错误的页面',
        );
        await ctx.expect.poll(
          async () =>
            ctx.evaluate(
              (label) =>
                document.querySelector<HTMLButtonElement>(
                  '[data-testid="snapshots-row"][aria-current="page"]',
                )?.title === label,
              target,
            ),
          title + ' 没有显示选中',
        );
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
        if (
          view.url?.startsWith('work://studio/snapshot?') &&
          new URL(view.url).searchParams.get('url')?.startsWith(origin)
        ) {
          await ctx.evaluate(async (id) => {
            const ws = window.workStudio;
            await ws.command('shell', ws.workspaceId + '/views', 'close', {
              id: String(id),
            });
          }, view.id);
          continue;
        }
        if (!view.url?.startsWith(origin)) continue;
        await ctx.legacyBridge
          .call(`/views/${view.id}/close`)
          .catch(() => undefined);
      }
    }
  },
});
