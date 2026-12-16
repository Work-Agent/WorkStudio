import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

/**
 * 同 URL 的 iframe SPA 在恢复菜单时发现会话已失效（子帧重载回到登录页）：
 * 采集应停在「等待登录」，而不是把登录页当普通屏继续点或直接 done。
 */
export default defineCase({
  id: 'snapshots.crawl-spa-login',
  title: 'SPA 恢复菜单回到登录页时暂停采集',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    let origin = '';
    let appHits = 0;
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
        appHits += 1;
        res.end(
          '<!doctype html><html><head><title>SPA</title></head><body>' +
            '<div id="tabs" role="tablist">' +
            '<li role="tab" aria-selected="true" id="tab-console" style="display:inline-block;width:0;height:28px"><span style="display:inline-block;padding:6px 10px;cursor:pointer">主控台</span></li>' +
            '</div>' +
            '<div id="content"></div>' +
            '<script>' +
            'const content = document.getElementById("content");' +
            'const consoleView = () => {' +
            '  content.innerHTML =' +
            '    `<aside><div role="menuitem" id="m-a" style="cursor:pointer;padding:8px">单据甲</div></aside>` +' +
            '    `<article id="screen"><h1>工作台</h1><p>控制台内容。</p></article>`;' +
            '  document.getElementById("m-a").onclick = () => {' +
            '    content.innerHTML = `<article id="screen"><h1>单据甲</h1><p>甲页面正文内容。</p></article>`;' +
            '  };' +
            '};' +
            // 恢复菜单点回 tab 时模拟会话失效：整屏变登录页。
            'document.getElementById("tab-console").addEventListener("click", () => {' +
            '  document.body.innerHTML = `<form><input name="user" /><input name="password" type="password" style="width:200px;height:32px" /><button>登录</button></form>`;' +
            '});' +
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
      reason?: string;
      done: number;
    } | null> =>
      ctx.evaluate(async () => {
        const snapshot = (await window.workStudio.subscribe('web', 'web')) as {
          crawl?: { status: string; reason?: string; done: number };
        } | null;
        return snapshot?.crawl ?? null;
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
          if (
            state &&
            state.status !== 'running' &&
            state.status !== 'paused'
          ) {
            throw new Error(
              `采集提前结束：${state.status}/${state.reason ?? '-'}（已采 ${state.done} 页）`,
            );
          }
          return state?.status === 'paused' && state.reason === 'login';
        },
        'SPA 恢复菜单回到登录页时没有暂停',
        { timeoutMs: 40_000 },
      );
      const state = await crawlState();
      if (state?.done !== 2) {
        throw new Error(`暂停前应采到壳页 + 一屏共 2 页：${state?.done}`);
      }
      if (appHits !== 1) {
        throw new Error(`恢复过程不应重载内容子帧：appHits=${appHits}`);
      }
    } finally {
      server.close();
      await ctx
        .evaluate(async (host) => {
          await window.workStudio
            .command('web', 'web', 'crawlStop')
            .catch(() => undefined);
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
