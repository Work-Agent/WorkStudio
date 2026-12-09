import { defineCase } from '../runner/contract.ts';

export default defineCase({
  id: 'navigation.sidebar',
  title: '工作区导航常驻，全局栏可打开设置',
  tags: ['dev', 'ci'],
  async run(ctx) {
    await ctx.clickTestId('global-settings');
    await ctx.expect.poll(
      async () =>
        (
          await ctx.legacyBridge.peek<
            Array<{ active: boolean; title: string }>
          >('/views')
        )?.some((view) => view.active && view.title === '设置') ?? false,
      '设置页面没有打开',
    );
  },
});
