import { defineCase } from '../runner/contract.ts';

export default defineCase({
  id: 'settings.preferences',
  title: '全局偏好可写入并读取',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    await ctx.legacyBridge.call('/settings/open', { pageId: 'preferences' });
    await ctx.evaluate(async () => {
      await window.workStudio.command('settings', 'preferences', 'set', {
        locale: 'zh-CN',
        proxyMode: 'manual',
        proxyUrl: 'http://127.0.0.1:7890',
      });
    });
    await ctx.expect.poll(async () => {
      const value = (await ctx.evaluate(() =>
        window.workStudio.subscribe('settings', 'preferences'),
      )) as {
        locale?: string;
        proxy?: { type?: string; url?: string };
      };
      return (
        value.locale === 'zh-CN' &&
        value.proxy?.type === 'manual' &&
        value.proxy.url === 'http://127.0.0.1:7890'
      );
    }, '偏好没有写入');
    // 代理策略可切回直接连接（默认值）。
    await ctx.evaluate(async () => {
      await window.workStudio.command('settings', 'preferences', 'set', {
        proxyMode: 'direct',
      });
    });
    await ctx.expect.poll(async () => {
      const value = (await ctx.evaluate(() =>
        window.workStudio.subscribe('settings', 'preferences'),
      )) as { proxy?: { type?: string } };
      return value.proxy?.type === 'direct';
    }, '代理没有切回直接连接');
  },
});
