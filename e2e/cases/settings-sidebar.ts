import { defineCase } from '../runner/contract.ts';

export default defineCase({
  id: 'settings.sidebar',
  title: '全局栏打开设置、搜索设置并返回工作台',
  tags: ['dev', 'ci'],
  async run(ctx) {
    await ctx.expect.text('[data-testid="global-settings"]', '设置');
    await ctx.clickTestId('global-settings');
    await ctx.expect.attribute('global-settings', 'aria-current', 'page');
    const page = await ctx.waitForPage(
      /^(work:\/\/studio\/settings|.*pages\/settings\/index\.html)/,
    );
    await page.expect.visible('[aria-label="搜索设置"]');
    const search = async (query: string): Promise<void> => {
      await page.evaluate((value) => {
        const input = document.querySelector<HTMLInputElement>(
          '[aria-label="搜索设置"]',
        );
        if (!input) throw new Error('未找到设置搜索框');
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set;
        setter?.call(input, String(value));
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, query);
    };
    await search('代理');
    await ctx.expect.poll(
      () =>
        page.evaluate(
          () =>
            [...document.querySelectorAll('[data-page]:not([hidden])')]
              .map((node) => node.getAttribute('data-page'))
              .join() === 'preferences',
        ),
      '代理没有定位到偏好设置',
    );
    await page.evaluate(() => {
      const card = document.querySelector('[data-page="preferences"]');
      (card?.querySelector('button') as HTMLButtonElement | undefined)?.click();
    });
    await page.expect.text('[data-page="preferences"]', '偏好设置');
    await page.expect.text('[data-page="preferences"]', 'App 默认');
    await search('无对应设置的测试关键词');
    await page.expect.text('[role="status"]', '没有找到匹配的设置');
    await search('');
    await page.expect.visible('[data-page="workspaces"]');
    await ctx.clickTestId('global-workbench');
    await ctx.expect.attribute('global-workbench', 'aria-current', 'page');
  },
});
