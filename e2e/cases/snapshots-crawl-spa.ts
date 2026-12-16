import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

interface Entry {
  url: string;
  title: string;
  ref: string;
  route?: string[];
  snapshotType?: string;
  entry?: string;
  steps?: Array<{
    type: string;
    label: string;
    role: string;
    selector?: string;
    frameUrl?: string;
  }>;
  fingerprint?: string;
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
    let shellHits = 0;
    let appHits = 0;
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (path === '/portal/home') {
        // 只数浏览器导航：discoverPages 的 net.fetch 也算一次请求。
        if (req.headers['sec-fetch-dest'] === 'document') shellHits += 1;
        res.end(
          '<!doctype html><html><head><title>SPA 壳</title></head><body>' +
            '<iframe src="/app" style="width:100%;height:600px;border:0"></iframe>' +
            '</body></html>',
        );
        return;
      }
      if (path === '/app') {
        appHits += 1;
        res.end(
          '<!doctype html><html><head><title>SPA</title></head><body>' +
            // 金蝶同款自定义 tabs：初始激活「主控台」tab，点菜单只切内部屏，tab 栏保留。
            '<div id="tabs" role="tablist">' +
            '<li role="tab" aria-selected="true" id="tab-console" style="display:inline-block;width:0;height:28px"><span style="display:inline-block;padding:6px 10px;cursor:pointer">主控台</span></li>' +
            '</div>' +
            '<div id="content"></div>' +
            '<script>' +
            'const content = document.getElementById("content");' +
            'const show = (name, body) => {' +
            '  content.innerHTML = `<article id="screen"><h1>${name}</h1><p>${body}</p></article>`;' +
            '};' +
            'const consoleView = () => {' +
            '  content.innerHTML =' +
            '    `<aside>` +' +
            '    `<div role="menuitem" id="m-a" style="cursor:pointer;padding:8px">单据甲</div>` +' +
            '    `<div role="menuitem" id="m-b" style="cursor:pointer;padding:8px">单据乙</div>` +' +
            '    `</aside>` +' +
            '    `<article id="screen"><h1>工作台</h1><p>控制台内容。</p></article>`;' +
            '  document.getElementById("m-a").onclick = () => show("单据甲", "甲页面正文内容。");' +
            '  document.getElementById("m-b").onclick = () => show("单据乙", "乙页面正文内容。");' +
            '};' +
            'document.getElementById("tab-console").addEventListener("click", consoleView);' +
            'consoleView();' +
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
      const shell = ours.find((item) => item.title === 'SPA 壳');
      if (!shell) throw new Error('缺少 URL 壳页快照');
      if (shell.snapshotType !== 'url' || shell.steps?.length) {
        throw new Error(`普通 URL 页应是 url 模式：${JSON.stringify(shell)}`);
      }
      if (!shell.fingerprint) throw new Error('普通 URL 页缺少 fingerprint');
      const seed = `${origin}/portal/home`;
      for (const title of ['单据甲', '单据乙']) {
        const entry = byTitle(title)!;
        if (entry.snapshotType !== 'operation') {
          throw new Error(`${title} 的 snapshotType 应为 operation`);
        }
        if (entry.entry !== seed) {
          throw new Error(`${title} 的 entry 不对：${entry.entry ?? '缺失'}`);
        }
        if (!entry.fingerprint) {
          throw new Error(`${title} 缺少 fingerprint`);
        }
        const steps = entry.steps ?? [];
        if (
          !steps.some(
            (step) =>
              step.type === 'click' &&
              step.label === title &&
              step.role === 'menuitem' &&
              typeof step.selector === 'string' &&
              step.selector.length > 0,
          )
        ) {
          throw new Error(`${title} 缺少点击步骤：${JSON.stringify(steps)}`);
        }
        if (
          !steps.some(
            (step) =>
              step.type === 'click' &&
              step.role === 'tab' &&
              step.label === '主控台',
          )
        ) {
          throw new Error(
            `${title} 缺少恢复初始 tab 的步骤：${JSON.stringify(steps)}`,
          );
        }
      }
      const refs = new Set(ours.map((item) => item.ref));
      if (refs.size !== ours.length) {
        throw new Error('虚拟路由页与壳页的快照 ref 发生了碰撞');
      }
      // 恢复菜单靠点回内部 tab，任何文档都不应被重新加载（金蝶这类重载会掉登录）。
      if (shellHits !== 1) {
        throw new Error(`顶层壳被浏览器重载了：${shellHits} 次`);
      }
      if (appHits !== 1) {
        throw new Error(`内容子帧被重载了：${appHits} 次`);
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

      // 智能体取数面（sites://）必须把操作屏身份带出去：
      // ls 条目带 title/route/snapshotType/steps/entry/fingerprint；
      // read 带唯一 locator；grep 的 ref 指向具体屏；普通页不混入 steps。
      const tooling = await ctx.evaluate(
        async (input) => {
          const { host } = input as { host: string };
          const root = await window.workStudio.ls(`sites://${String(host)}`);
          const folder = root.find((entry) => entry.name === 'portal');
          const listed = folder
            ? ((await window.workStudio.ls(folder.ref)) as unknown as Array<
                Record<string, unknown>
              >)
            : [];
          const listedA = listed.find((entry) => entry['title'] === '单据甲');
          const listedShell = listed.find(
            (entry) => entry['title'] === 'SPA 壳',
          );
          const readItems = listedA
            ? ((await window.workStudio.read(
                String(listedA['ref']),
              )) as unknown as Array<Record<string, unknown>>)
            : [];
          const grepItems = folder
            ? ((await window.workStudio.grep(
                folder.ref,
                '甲页面正文内容',
              )) as unknown as Array<Record<string, unknown>>)
            : [];
          return {
            listedA,
            listedShell,
            readItems,
            grepItems,
          };
        },
        { host: site },
      );
      const listedA = tooling.listedA;
      if (!listedA) throw new Error('sites:// ls 缺少单据甲条目');
      if (
        listedA['snapshotType'] !== 'operation' ||
        listedA['entry'] !== seed ||
        !Array.isArray(listedA['steps']) ||
        !listedA['fingerprint']
      ) {
        throw new Error(`ls 条目缺少操作屏元数据：${JSON.stringify(listedA)}`);
      }
      if (tooling.listedShell?.['snapshotType'] !== 'url') {
        throw new Error('ls 中普通页应标为 url 模式');
      }
      if (tooling.listedShell?.['steps']) {
        throw new Error('ls 中普通页不应带 steps');
      }
      const read = tooling.readItems[0];
      if (
        !read ||
        read['snapshotType'] !== 'operation' ||
        read['entry'] !== seed ||
        read['url'] !== seed ||
        !Array.isArray(read['route']) ||
        !read['route'].includes('单据甲') ||
        !Array.isArray(read['steps']) ||
        read['steps'].length < 2 ||
        !read['fingerprint'] ||
        typeof read['locator'] !== 'string' ||
        !read['locator'].startsWith('work://studio/snapshot?') ||
        !read['locator'].includes('route=') ||
        typeof read['text'] !== 'string' ||
        !read['text'].includes('entry:') ||
        !read['text'].includes('steps:') ||
        !read['text'].includes('fingerprint:') ||
        !read['text'].includes('route:')
      ) {
        throw new Error(
          `read 条目缺少准确的屏身份/步骤：${JSON.stringify(read)}`,
        );
      }
      const hit = tooling.grepItems.find(
        (item) => item['ref'] === listedA['ref'],
      );
      if (
        !hit ||
        hit['snapshotType'] !== 'operation' ||
        !Array.isArray(hit['route']) ||
        !hit['route'].includes('单据甲') ||
        typeof hit['locator'] !== 'string' ||
        !hit['locator'].startsWith('work://studio/snapshot?') ||
        !hit['locator'].includes('#L')
      ) {
        throw new Error(
          `grep 结果没有指向具体操作屏：${JSON.stringify(tooling.grepItems)}`,
        );
      }

      // 从已保存操作屏打开实时页面：复用已打开的应用标签，按 steps 重放，
      // 不重载任何文档，并停在单据甲屏；随后 captureActive 保存仍保持身份。
      const live = await ctx.evaluate(async (ref) => {
        const windowId = window.workStudio.workspaceId;
        if (!windowId) throw new Error('窗口未绑定工作区');
        const result = await window.workStudio.command(
          'web',
          'web',
          'openLive',
          { ref: ref as string },
        );
        if (!result.ok) throw new Error(result.error.message);
        const read = await window.workStudio.command(
          'browser',
          `${windowId}/tabs`,
          'read',
          {},
        );
        if (!read.ok) throw new Error(read.error.message);
        const saved = await window.workStudio.command(
          'web',
          'web',
          'captureActive',
          {},
        );
        if (!saved.ok) throw new Error(saved.error.message);
        const doc = await window.workStudio.command('web', 'web', 'doc', {
          ref: ref as string,
        });
        if (!doc.ok) throw new Error(doc.error.message);
        return {
          text: (read.data as { text?: string }).text ?? '',
          doc: doc.data as Record<string, unknown>,
        };
      }, listedA['ref'] as string);
      if (!live.text.includes('甲页面正文内容')) {
        throw new Error(`重放后页面不在单据甲屏：${live.text.slice(0, 200)}`);
      }
      if (
        live.doc['title'] !== '单据甲' ||
        live.doc['snapshotType'] !== 'operation' ||
        live.doc['entry'] !== seed ||
        !Array.isArray(live.doc['steps']) ||
        !live.doc['fingerprint']
      ) {
        throw new Error(
          `captureActive 丢失操作屏身份：${JSON.stringify(live.doc)}`,
        );
      }
      if (shellHits !== 1 || appHits !== 1) {
        throw new Error(
          `重放步骤不应重载文档：shell=${shellHits} app=${appHits}`,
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
              reason: 'user',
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
