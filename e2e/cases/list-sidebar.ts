import { defineCase } from '../runner/contract.ts';

interface Snapshot {
  groups?: Array<{
    id: string;
    section?: string;
    roots: Array<{ title: string; children?: unknown[] }>;
  }>;
}

interface TreeView {
  groups: string[];
  items: string[];
  text?: string;
}

export default defineCase({
  id: 'list.sidebar',
  title: '侧栏资源树绑定本窗口的工作区列表',
  tags: ['dev', 'ci'],
  async run(ctx) {
    const expected = await ctx.evaluate(async () => {
      const leafTitles = (
        nodes: Array<{ title: string; children?: unknown[] }>,
      ): string[] =>
        nodes.flatMap((node) =>
          node.children?.length
            ? leafTitles(
                node.children as Array<{
                  title: string;
                  children?: unknown[];
                }>,
              )
            : [node.title],
        );
      const workspaceId = window.workStudio.workspaceId;
      if (!workspaceId) throw new Error('窗口未绑定工作区');
      const snapshot = (await window.workStudio.subscribe(
        'workspace',
        `${workspaceId}/resources`,
      )) as Snapshot | null;
      const groups = (snapshot?.groups ?? []).filter(
        (group) =>
          (group.section ?? 'resources') === 'resources' &&
          !group.id.startsWith('sites:'),
      );
      return {
        groupIds: groups.map((group) => group.id),
        titles: groups.flatMap((group) =>
          leafTitles(
            group.roots as Array<{ title: string; children?: unknown[] }>,
          ),
        ),
      };
    });

    // 侧栏视图是渲染层局部状态：先回到资源树，避免上一个用例留下的面板。
    await ctx.evaluate(async () => {
      const id = window.workStudio.workspaceId;
      if (!id) return;
      await window.workStudio.command('shell', `${id}/layout`, 'scene', {
        patch: { sidebarCollapsed: false },
      });
    });
    await ctx.evaluate(() =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="sidebar-back"]')
        ?.click(),
    );

    await ctx.expect.poll(async () => {
      const view = (await ctx.evaluate(() => {
        const tree = document.querySelector('[data-testid="sidebar"]');
        if (!tree) return null;
        tree
          .querySelectorAll<HTMLButtonElement>(
            '[data-testid="sidebar-tree-group"]',
          )
          .forEach((group) => {
            if (group.parentElement?.getAttribute('aria-expanded') === 'false')
              group.click();
          });
        tree
          .querySelectorAll('[data-testid="sidebar-tree-dir"]')
          .forEach((node) => {
            const collapsed =
              node.parentElement?.getAttribute('aria-expanded') === 'false';
            if (collapsed) (node as HTMLElement).click();
          });
        return {
          groups: [
            ...tree.querySelectorAll('[data-testid="sidebar-tree-group"]'),
          ].map((node) => node.getAttribute('data-group') ?? ''),
          items: [
            ...tree.querySelectorAll('[data-testid="sidebar-tree-item"]'),
            // 条目的 title 属性带副标题（站点是 URL），对比只取第一行。
          ].map(
            (node) => (node.getAttribute('title') ?? '').split('\n')[0] ?? '',
          ),
          text: tree.textContent?.slice(0, 160) ?? '',
        };
      })) as TreeView | null;
      if (!view) return false;
      if (view.groups.sort().join() !== [...expected.groupIds].sort().join()) {
        throw new Error(
          `groups expected=${expected.groupIds.join(',')} actual=${view.groups.join(',')} tree=${view.text}`,
        );
      }
      const missing = expected.titles.filter(
        (title) => !view.items.includes(title),
      );
      if (missing.length > 0) {
        throw new Error(
          `items missing=${missing.join(',')} actual=${view.items.join(',')}`,
        );
      }
      return true;
    }, '侧栏资源树与工作区列表不一致');
  },
});
