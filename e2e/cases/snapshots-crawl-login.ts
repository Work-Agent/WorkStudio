import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

interface TabInfo {
  id: string;
  url: string;
  active: boolean;
}

interface CrawlState {
  status: 'running' | 'paused' | 'done' | 'stopped' | 'error';
  reason?: 'exhausted' | 'max' | 'stopped' | 'login' | 'error';
  done: number;
  total: number;
  message?: string;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 采集遇上登录页：按密码输入框认出来，停下来等人——登录页不采集、不进快照；
 * 登录之前点「继续采集」还是停着，登录之后继续才从登录后的页面往下走。
 */
export default defineCase({
  id: 'snapshots.crawl-login',
  title: '采集在登录页暂停，登录后继续采集',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    let origin = '';
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      // 种子页重定向到壳页：壳页本身是空壳，登录表单在 iframe 里
      // （金蝶云星空 SCPIndex.aspx → scpiframe/index.aspx 的同款结构）。
      if (path === '/') {
        res.writeHead(302, { location: '/shell' }).end();
        return;
      }
      const page = (title: string, body: string): void => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`,
        );
      };
      if (path === '/shell') {
        page(
          '壳页面',
          '<iframe src="/login" style="width:100%;height:600px;border:0"></iframe>',
        );
        return;
      }
      if (path === '/login') {
        // 登录表单晚一步渲染：和客户端渲染的后台一样，采集要等它落定再判定。
        page(
          '登录',
          [
            '<div id="form"></div>',
            '<script>',
            'setTimeout(() => {',
            '  document.getElementById("form").innerHTML =',
            `'<form><input name="user" /><input name="password" type="password" /><button>登录</button></form>';`,
            '}, 5000)',
            '</script>',
          ].join(''),
        );
        return;
      }
      if (path === '/frame-content') {
        page('子帧正文', '<article><p>iframe 正文。</p></article>');
        return;
      }
      if (path === '/home') {
        page(
          '工作台',
          '<article><h1>工作台</h1><p>主页正文。</p></article>' +
            '<iframe src="/frame-content" style="width:100%;height:200px;border:0"></iframe>',
        );
        return;
      }
      page('列表', '<article><h1>列表</h1><p>正文内容。</p></article>');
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

    const crawlState = async (): Promise<CrawlState | null> =>
      ctx.evaluate(async () => {
        const snapshot = (await window.workStudio.subscribe('web', 'web')) as {
          crawl?: CrawlState;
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
    const run = async (
      domain: 'browser' | 'shell',
      action: string,
      input?: unknown,
    ): Promise<void> => {
      await ctx.evaluate(
        async (request) => {
          const { domain, action, input } = request as {
            domain: 'browser' | 'shell';
            action: string;
            input?: unknown;
          };
          const resource =
            `${String(window.workStudio.workspaceId)}/` +
            (domain === 'browser' ? 'tabs' : 'views');
          const result = await window.workStudio.command(
            domain,
            resource,
            action,
            input,
          );
          if (!result.ok) throw new Error(result.error.message);
        },
        { domain, action, input },
      );
    };

    try {
      // 侧栏快照面板：采集状态与「继续采集」按钮都在这里。
      await ctx.evaluate(async () => {
        const windowId = window.workStudio.workspaceId;
        if (!windowId) throw new Error('窗口未绑定工作区');
        await window.workStudio.command(
          'shell',
          `${windowId}/layout`,
          'scene',
          { patch: { sidebarCollapsed: false } },
        );
      });
      await ctx.expect.poll(
        async () =>
          ctx.evaluate(() =>
            Boolean(
              document.querySelector('[data-testid="saved-webpages-toggle"]'),
            ),
          ),
        '侧栏没有已保存网页入口',
      );
      await ctx.evaluate(() => {
        const toggle = document.querySelector<HTMLButtonElement>(
          '[data-testid="saved-webpages-toggle"]',
        );
        if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click();
      });
      await ctx.expect.visible('[data-testid="snapshots-panel"]');

      // ① 采集种子页 → 302 到带密码框的登录页：停下来等人。
      await ctx.evaluate(async (seed) => {
        const result = await window.workStudio.command('web', 'web', 'crawl', {
          url: seed as string,
          max: 5,
        });
        if (!result.ok) throw new Error(result.error.message);
      }, `${origin}/`);
      await ctx.expect.poll(
        async () => {
          const state = await crawlState();
          // 终态不是「等人登录」时，把实际结果报出来，别只说一句超时。
          if (
            state &&
            state.status !== 'running' &&
            state.status !== 'paused'
          ) {
            throw new Error(
              `采集提前结束：${state.status}/${state.reason ?? '-'} ${state.message ?? ''}`,
            );
          }
          return state?.status === 'paused' && state.reason === 'login';
        },
        '采集没有停在登录页',
        { timeoutMs: 40_000 },
      );

      // 面板进入等待登录，给出继续采集的按钮，登录页不进快照。
      await ctx.expect.poll(
        async () =>
          ctx.evaluate(() => {
            const box = document.querySelector(
              '[data-testid="snapshots-crawl-box"]',
            );
            const resume = document.querySelector(
              '[data-testid="snapshots-crawl-resume"]',
            );
            const stop = document.querySelector(
              '[data-testid="snapshots-crawl-stop"]',
            );
            return (
              box?.getAttribute('data-state') === 'paused' &&
              resume !== null &&
              stop !== null
            );
          }),
        '采集停在登录页时面板没有进入等待登录状态',
      );
      const paused = await snapshots();
      if (
        paused.some(
          (url) => url === `${origin}/login` || url === `${origin}/shell`,
        )
      ) {
        throw new Error('登录页被存成了快照');
      }

      // ② 还没登录就点继续：仍然停着，一页都不往下走。
      await ctx.clickTestId('snapshots-crawl-resume');
      await sleep(400);
      const stillPaused = await crawlState();
      if (
        stillPaused?.status !== 'paused' ||
        stillPaused.reason !== 'login' ||
        stillPaused.done !== 0
      ) {
        throw new Error(
          `登录前继续采集没有继续等待：${stillPaused?.status}/${stillPaused?.reason ?? '-'}，已采 ${stillPaused?.done ?? 0} 页`,
        );
      }

      // ③ 登录完成：把采集用的标签带到登录后的页面，再点继续。
      const beforeLogin = await ctx.legacyBridge.peek<TabInfo[]>('/views');
      if (
        beforeLogin?.some(
          (item) => item.active && item.url === `${origin}/shell`,
        )
      ) {
        throw new Error('采集等待登录时抢占了当前标签');
      }
      await ctx.clickTestId('snapshots-crawl-login');
      const tab = (await ctx.evaluate(async () => {
        const snapshot = (await window.workStudio.subscribe(
          'browser',
          `${String(window.workStudio.workspaceId)}/tabs`,
        )) as { tabs?: TabInfo[] } | null;
        return (snapshot?.tabs ?? []).find((item) => item.active) ?? null;
      })) as TabInfo | null;
      if (tab?.url !== `${origin}/shell`) throw new Error('没有激活采集登录页');
      await run('browser', 'navigate', { id: tab.id, url: `${origin}/home` });
      const home = await ctx.waitForPage(/\/home/, { text: '工作台' });
      await home.expect.text('h1', '工作台');

      await ctx.clickTestId('snapshots-crawl-resume');
      await ctx.expect.poll(
        async () => (await crawlState())?.status === 'done',
        '登录后继续采集没有走完',
        { timeoutMs: 40_000 },
      );
      const list = await snapshots();
      if (!list.includes(`${origin}/home`)) {
        throw new Error('登录后的页面没有进快照');
      }
      if (
        list.some(
          (url) => url === `${origin}/login` || url === `${origin}/shell`,
        )
      ) {
        throw new Error('登录页被存成了快照');
      }
      // iframe 里的正文也要进快照（壳页面本身只有 iframe 标签）。
      const doc = await ctx.evaluate(async (target) => {
        const result = await window.workStudio.command('web', 'web', 'doc', {
          url: target as string,
        });
        if (!result.ok) throw new Error(result.error.message);
        return result.data as { markdown?: string };
      }, `${origin}/home`);
      if (!doc.markdown?.includes('iframe 正文')) {
        throw new Error('快照没有收录 iframe 里的正文');
      }
    } finally {
      server.close();
      await ctx
        .evaluate(async (host) => {
          const result = await window.workStudio.command(
            'web',
            'web',
            'removeSite',
            { domain: String(host) },
          );
          if (!result.ok) throw new Error(result.error.message);
        }, site)
        .catch(() => undefined);
      // 只关这次开的网页，不动别的用例留下的视图。
      const open =
        (await ctx.legacyBridge.peek<Array<{ id: string; url?: string }>>(
          '/views',
        )) ?? [];
      for (const view of open) {
        if (!view.url?.startsWith(origin)) continue;
        await run('shell', 'close', { id: view.id, reason: 'user' }).catch(
          () => undefined,
        );
      }
    }
  },
});
