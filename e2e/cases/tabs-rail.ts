import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineCase } from '../runner/contract.ts';

interface ViewInfo {
  id: string;
  title: string;
  url?: string;
  active: boolean;
}

/**
 * 侧栏收起再展开（打开项 rail 挂载后卸载）不能掐断标签栏的订阅。
 *
 * 订阅是页面级的：rail 与标签栏共用 `shell/<ws>/views`，rail 卸载时
 * 若真的退订，标签栏就永远停在旧快照上——文件照常打开，标签不新增。
 */
export default defineCase({
  id: 'tabs.rail',
  title: '侧栏收起再展开后标签栏仍跟随打开动作',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const workspace = (await ctx.evaluate(() =>
      window.workStudio.subscribe('workspace', 'registry'),
    )) as { current?: { id?: string; path?: string } | null };
    const root = workspace.current?.path;
    if (!root) throw new Error('没有当前工作区');

    const views = (): Promise<ViewInfo[] | null> =>
      ctx.evaluate(() =>
        window.workStudio.subscribe(
          'shell',
          `${String(window.workStudio.workspaceId)}/views`,
        ),
      ) as Promise<ViewInfo[] | null>;

    const open = async (ref: string, title: string): Promise<void> => {
      await ctx.evaluate(
        async (input) => {
          const target = input as { ref: string; title: string };
          await window.workStudio.command(
            'workspace',
            `${String(window.workStudio.workspaceId)}/resources`,
            'action',
            {
              action: 'open',
              node: {
                key: target.ref,
                type: 'file',
                title: target.title,
                meta: { ref: target.ref },
              },
            },
          );
        },
        { ref, title },
      );
    };

    // 用 DOM 查询而不是 ctx.text：Playwright 的 locator 在元素缺失时会等超时。
    const railMounted = (): Promise<boolean> =>
      ctx.evaluate(() =>
        Boolean(document.querySelector('[data-testid="open-view-rail"]')),
      );

    const names = ['标签稳定-a.txt', '标签稳定-b.txt'] as const;
    const files = names.map((name) => join(root, name));

    try {
      for (const [index, file] of files.entries())
        writeFileSync(file, `${names[index]}\n`);

      // 归一化：侧栏展开且停在资源视图，收起时才会渲染打开项 rail。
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

      await open(pathToFileURL(files[0]!).toString(), names[0]);
      await ctx.expect.text('doc-tabs', names[0]);
      await ctx.expect.visible(
        '[data-testid="resource-tab-actions"] [data-testid="url-action-reload"]',
      );

      // 收起 → rail 挂载；展开 → rail 卸载（修复前这一步会带走标签栏的订阅）。
      await ctx.clickTestId('sidebar-toggle');
      await ctx.expect.poll(railMounted, '收起侧栏后没有出现打开项 rail');
      await ctx.clickTestId('sidebar-toggle');
      await ctx.expect.poll(
        async () => !(await railMounted()),
        '展开侧栏后打开项 rail 没有卸载',
      );

      await open(pathToFileURL(files[1]!).toString(), names[1]);
      await ctx.expect.poll(async () => {
        const list = (await views()) ?? [];
        return list.some((view) => view.title === names[1] && view.active);
      }, '第二个文件没有成为活动标签');
      await ctx.expect.text('doc-tabs', names[1]);
      await ctx.expect.visible(
        '[data-testid="resource-tab-actions"] [data-testid="url-action-reload"]',
      );
    } finally {
      for (const file of files) rmSync(file, { force: true });
      await ctx.evaluate(async () => {
        const id = window.workStudio.workspaceId;
        if (!id) return;
        await window.workStudio.command('shell', `${id}/layout`, 'scene', {
          patch: { sidebarCollapsed: false },
        });
      });
    }
  },
});
