import { defineCase } from '../runner/contract.ts';

/**
 * 顶栏统一输入与切换类型，侧栏展示搜索结果；
 * 搜索结束后返回资料树与已保存网页。
 */
export default defineCase({
  id: 'sidebar.search',
  title: '顶栏切换文件和内容搜索，侧栏可返回资源树',
  tags: ['dev', 'ci'],
  async run(ctx) {
    await ctx.evaluate(async () => {
      const id = window.workStudio.workspaceId;
      if (!id) return;
      await window.workStudio.command('shell', `${id}/layout`, 'scene', {
        patch: { sidebarCollapsed: false },
      });
    });

    // 进入用例前先确保侧栏展开且停在资源树：视图是渲染层局部状态，
    // 上一个用例可能停在别的面板。
    await ctx.expect.poll(
      async () =>
        ctx.evaluate(() =>
          Boolean(
            document.querySelector('[data-testid="workspace-search-input"]'),
          ),
        ),
      '侧栏未展开',
    );
    await ctx.clickTestId('workspace-search-input');
    await ctx.expect.visible('[data-testid="sidebar-search"]');

    // 检索模式在顶栏切换：先显式切到文件，再验证切换。
    await ctx.clickTestId('search-mode-files');
    await ctx.expect.visible('[data-testid="sidebar-find"]');
    await ctx.expect.attribute('search-mode-files', 'data-active', 'true');

    // 共用一个顶栏输入框。
    await ctx.clickTestId('search-mode-content');
    await ctx.expect.visible('[data-testid="sidebar-grep"]');
    await ctx.expect.attribute('search-mode-content', 'data-active', 'true');
    await ctx.expect.poll(
      async () =>
        ctx.evaluate(
          () => !document.querySelector('[data-testid="sidebar-find"]'),
        ),
      '切到内容搜索后仍显示文件查找',
    );

    await ctx.clickTestId('sidebar-back');
    await ctx.expect.poll(
      async () =>
        ctx.evaluate(
          () => !document.querySelector('[data-testid="sidebar-search"]'),
        ),
      '返回后搜索面板仍然显示',
    );

    await ctx.expect.visible('[data-testid="saved-webpages-toggle"]');
  },
});
