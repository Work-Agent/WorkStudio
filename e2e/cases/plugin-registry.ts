import { defineCase } from '../runner/contract.ts';
import { ensureBuiltinPlugin } from '../support/plugin-fixture.ts';

interface RegistrySnapshot {
  installed: Array<{ id: string; state: string }>;
  available: Array<{ id: string; state: string }>;
}

export default defineCase({
  id: 'plugin.registry',
  title: '设置里的插件管理展示已安装插件并打开插件配置',
  tags: ['dev', 'ci'],
  async run(ctx) {
    await ensureBuiltinPlugin(ctx, 'text-editor');
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('plugin', 'registry'),
      )) as RegistrySnapshot | null;
      return Boolean(
        state?.installed.some((item) => item.id === 'text-editor'),
      );
    }, '插件注册表未包含已安装插件');

    await ctx.legacyBridge.call('/settings/open', { pageId: 'plugins' });
    const settings = await ctx.waitForPage(/^work:\/\/studio\/settings/);
    await settings.expect.visible('[data-testid="plugin-registry"]');
    await ctx.expect.poll(
      () =>
        settings.evaluate(() =>
          Boolean(
            document.querySelector(
              '[data-testid="plugin-registry-installed"][data-plugin-id="text-editor"]',
            ),
          ),
        ),
      '设置里的插件管理未渲染已安装项',
    );
    await settings.evaluate(() => {
      document
        .querySelector<HTMLElement>(
          '[data-testid="plugin-registry-installed"][data-plugin-id="text-editor"]',
        )
        ?.click();
    });
    const page = await ctx.waitForPage(/text-editor\/settings/);
    await page.expect.text('body', '纯文本编辑器');
  },
});
