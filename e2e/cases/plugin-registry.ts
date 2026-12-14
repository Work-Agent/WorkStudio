import { defineCase } from '../runner/contract.ts';
import { ensureBuiltinPlugin } from '../support/plugin-fixture.ts';

interface RegistrySnapshot {
  installed: Array<{ id: string; state: string }>;
  available: Array<{ id: string; state: string }>;
}

export default defineCase({
  id: 'plugin.registry',
  title: '全局栏打开独立插件页，展示已安装插件并进入插件配置',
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

    await ctx.clickTestId('global-plugins');
    await ctx.expect.attribute('global-plugins', 'aria-current', 'page');
    const manager = await ctx.waitForPage(
      /^work:\/\/studio\/settings\/plugins$/,
    );
    await manager.expect.visible('[data-testid="plugin-registry"]');
    await ctx.expect.poll(
      () =>
        manager.evaluate(() =>
          Boolean(
            document.querySelector(
              '[data-testid="plugin-registry-installed"][data-plugin-id="text-editor"]',
            ),
          ),
        ),
      '插件页未渲染已安装项',
    );
    await manager.evaluate(() => {
      document
        .querySelector<HTMLElement>(
          '[data-testid="plugin-registry-installed"][data-plugin-id="text-editor"]',
        )
        ?.click();
    });
    const page = await ctx.waitForPage(/text-editor\/settings/);
    await page.expect.text('body', '纯文本编辑器');
    await ctx.expect.attribute('global-workbench', 'aria-current', 'page');
    await ctx.clickTestId('global-plugins');
    await ctx.expect.attribute('global-plugins', 'aria-current', 'page');
    await ctx.clickTestId('global-workbench');
    await ctx.expect.poll(async () => {
      const views =
        await ctx.legacyBridge.peek<Array<{ active: boolean; url: string }>>(
          '/views',
        );
      return (
        views?.find((view) => view.active)?.url ===
        'plugin://text-editor/settings'
      );
    }, '返回工作台后没有恢复插件配置页');
  },
});
