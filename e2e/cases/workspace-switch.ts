import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineCase } from '../runner/contract.ts';

interface Registry {
  current?: { id: string; path: string } | null;
}

export default defineCase({
  id: 'workspace.switch',
  title: '工作区可切换并恢复原工作区',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const registry = (await ctx.evaluate(() =>
      window.workStudio.subscribe('workspace', 'registry'),
    )) as Registry;
    const initial = registry.current;
    if (!initial) throw new Error('没有当前工作区');
    const directory = mkdtempSync(join(tmpdir(), 'work-studio-switch-'));
    try {
      await ctx.evaluate(async (path) => {
        const result = await window.workStudio.command(
          'workspace',
          'registry',
          'open',
          { path },
        );
        if (!result.ok) throw new Error(result.error.message);
      }, directory);
      await ctx.expect.poll(async () => {
        const value = (await ctx.evaluate(() =>
          window.workStudio.subscribe('workspace', 'registry'),
        )) as Registry;
        return value.current?.path === directory;
      }, '工作区没有切换');

      // 打开另一个工作区是切到它的窗口：本窗口仍绑原工作区，标题栏不能跟着变。
      const own = await ctx.evaluate(() => ({
        id: window.workStudio.workspaceId,
        label:
          document.querySelector('[data-testid="workspace-select"] span')
            ?.textContent ?? '',
      }));
      if (own.id !== initial.id) {
        throw new Error(`本窗口被改绑到别的工作区：${own.id}`);
      }
      const expected =
        initial.path.split(/[\\/]/).filter(Boolean).pop() ?? initial.path;
      if (own.label.trim() !== expected) {
        throw new Error(
          `标题栏工作区名没跟随本窗口：期望 ${expected}，实际 ${own.label}`,
        );
      }
    } finally {
      // 临时工作区要注销：只删目录会留下一个指向不存在目录的注册项和它的窗口。
      await ctx.evaluate(
        async (arg) => {
          const input = arg as { directory: string; initialPath: string };
          const registry = (await window.workStudio.subscribe(
            'workspace',
            'registry',
          )) as { workspaces?: Array<{ id: string; path: string }> } | null;
          const temp = (registry?.workspaces ?? []).find(
            (item) => item.path === input.directory,
          );
          if (temp) {
            await window.workStudio.command('workspace', 'registry', 'remove', {
              id: temp.id,
            });
          }
          await window.workStudio.command('workspace', 'registry', 'open', {
            path: input.initialPath,
          });
        },
        { directory, initialPath: initial.path },
      );
      rmSync(directory, { recursive: true, force: true });
    }
    await ctx.expect.poll(async () => {
      const value = (await ctx.evaluate(() =>
        window.workStudio.subscribe('workspace', 'registry'),
      )) as Registry;
      return value.current?.path === initial.path;
    }, '工作区没有恢复');
  },
});
