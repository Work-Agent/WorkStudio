import { createServer } from 'node:http';
import { defineCase } from '../runner/contract.ts';

/**
 * 重新采集：单条快照刷新（删旧条目后按同一地址重采）与整站重置重采
 * （清空该域名快照后重采）；两者都走 web/web recrawl 命令。
 */
export default defineCase({
  id: 'snapshots.recrawl',
  title: '重新采集：单条刷新与整站重置',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    let version = '版本一';
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>首页</title></head><body>` +
          `<article><h1>首页</h1><p>${version}正文内容。</p></article></body></html>`,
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
    const site = new URL(url).host;

    const command = async <T>(
      action: string,
      input: Record<string, unknown>,
    ): Promise<T> =>
      ctx.evaluate(
        async (request) => {
          const { action, input } = request as {
            action: string;
            input: Record<string, unknown>;
          };
          const result = await window.workStudio.command(
            'web',
            'web',
            action,
            input,
          );
          if (!result.ok) throw new Error(result.error.message);
          return result.data as unknown;
        },
        { action, input },
      ) as Promise<T>;

    const docText = async (): Promise<string> => {
      const doc = await command<{ markdown?: string }>('doc', { url });
      return doc.markdown ?? '';
    };

    const waitDone = async (label: string): Promise<void> => {
      await ctx.expect.poll(
        async () => {
          const state = await ctx.evaluate(async () => {
            const snapshot = (await window.workStudio.subscribe(
              'web',
              'web',
            )) as { crawl?: { status: string } } | null;
            return snapshot?.crawl?.status ?? null;
          });
          if (state === 'error') throw new Error(`${label}：采集出错`);
          return state === 'done';
        },
        label,
        { timeoutMs: 30_000 },
      );
    };

    try {
      await command('removeSite', { domain: site });
      await command('crawl', { url, max: 3 });
      await ctx.expect.poll(
        async () => (await docText()).includes('版本一'),
        '首次采集没有落下第一版快照',
        { timeoutMs: 30_000 },
      );
      await waitDone('首次采集没有走完');
      const list = await command<Array<{ url: string; ref: string }>>(
        'list',
        {},
      );
      const entry = list.find((item) => item.url === url);
      if (!entry) throw new Error('快照清单里没有首页');

      // ① 单条重新采集：删旧条目后按同一地址重采，正文更新。
      version = '版本二';
      await command('recrawl', { url, ref: entry.ref, max: 3 });
      await ctx.expect.poll(
        async () => {
          const text = await docText().catch(() => '');
          return text.includes('版本二') && !text.includes('版本一');
        },
        '单条重新采集没有刷新正文',
        { timeoutMs: 30_000 },
      );
      await waitDone('单条重新采集没有走完');

      // ② 整站重新采集：清空域名快照后从种子重采。
      version = '版本三';
      await command('recrawl', { url, reset: true, max: 3 });
      await ctx.expect.poll(
        async () => {
          const text = await docText().catch(() => '');
          return text.includes('版本三') && !text.includes('版本二');
        },
        '整站重新采集没有刷新正文',
        { timeoutMs: 30_000 },
      );
      await waitDone('整站重新采集没有走完');
      const after = await command<Array<{ url: string }>>('list', {});
      const mine = after.filter((item) => item.url.startsWith(url));
      if (mine.length !== 1) {
        throw new Error(`重新采集后应只有 1 条快照：${mine.length}`);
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
        if (!view.url?.startsWith(url)) continue;
        await ctx.legacyBridge
          .call(`/views/${view.id}/close`)
          .catch(() => undefined);
      }
    }
  },
});
