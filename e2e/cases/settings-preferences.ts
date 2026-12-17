import { defineCase } from '../runner/contract.ts';

export default defineCase({
  id: 'settings.preferences',
  title: '全局偏好可写入并读取',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    await ctx.legacyBridge.call('/settings/open', { pageId: 'preferences' });
    await ctx.evaluate(async () => {
      await window.workStudio.command('settings', 'preferences', 'set', {
        proxyMode: 'manual',
        proxyUrl: 'http://127.0.0.1:7890',
      });
    });
    await ctx.expect.poll(async () => {
      const value = (await ctx.evaluate(() =>
        window.workStudio.subscribe('settings', 'preferences'),
      )) as {
        proxy?: { type?: string; url?: string };
      };
      return (
        value.proxy?.type === 'manual' &&
        value.proxy.url === 'http://127.0.0.1:7890'
      );
    }, '偏好没有写入');
    // 代理策略可切回直接连接。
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
    // 会话展示开关默认关闭，可写入并回读。
    await ctx.evaluate(async () => {
      await window.workStudio.command('settings', 'preferences', 'set', {
        showActivity: true,
      });
    });
    await ctx.expect.poll(async () => {
      const value = (await ctx.evaluate(() =>
        window.workStudio.subscribe('settings', 'preferences'),
      )) as { showActivity?: boolean };
      return value.showActivity === true;
    }, '会话展示开关没有写入');
    await ctx.evaluate(async () => {
      await window.workStudio.command('settings', 'preferences', 'set', {
        showActivity: false,
      });
    });
    await ctx.expect.poll(async () => {
      const value = (await ctx.evaluate(() =>
        window.workStudio.subscribe('settings', 'preferences'),
      )) as { showActivity?: boolean };
      return value.showActivity === false;
    }, '会话展示开关没有恢复默认');
    // 网页操作确认默认开启；可关闭为全部允许并恢复。
    const webConfirm = async (): Promise<boolean | undefined> =>
      ctx.evaluate(async () => {
        const value = (await window.workStudio.subscribe(
          'settings',
          'preferences',
        )) as { webActionConfirm?: boolean };
        return value.webActionConfirm;
      });
    await ctx.expect.poll(
      async () => (await webConfirm()) === true,
      '网页操作确认默认应开启',
    );
    await ctx.evaluate(async () => {
      await window.workStudio.command('settings', 'preferences', 'set', {
        webActionConfirm: false,
      });
    });
    await ctx.expect.poll(
      async () => (await webConfirm()) === false,
      '网页操作确认没有关闭',
    );
    await ctx.evaluate(async () => {
      await window.workStudio.command('settings', 'preferences', 'set', {
        webActionConfirm: true,
      });
    });
    await ctx.expect.poll(
      async () => (await webConfirm()) === true,
      '网页操作确认没有恢复',
    );
  },
});
