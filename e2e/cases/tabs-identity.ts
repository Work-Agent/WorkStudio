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

/** 访问顺序与排列顺序不同时，关闭只发布一次最终选择。 */
export default defineCase({
  id: 'tabs.identity',
  title: '同一资源只有一个标签，关闭后只回到最近访问的标签',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const workspace = (await ctx.evaluate(() =>
      window.workStudio.subscribe('workspace', 'registry'),
    )) as { current?: { path?: string; id?: string } | null };
    const root = workspace.current?.path;
    if (!root) throw new Error('没有当前工作区');
    // 中文文件名：同一文件有两种合法 ref 写法（裸 UTF-8 与百分号编码）。
    const file = join(root, '前赤壁赋-tab.txt');
    const views = (): Promise<ViewInfo[] | null> =>
      ctx.evaluate(() =>
        window.workStudio.subscribe(
          'shell',
          `${String(window.workStudio.workspaceId)}/views`,
        ),
      ) as Promise<ViewInfo[] | null>;

    const open = async (ref: string): Promise<void> => {
      await ctx.evaluate(async (target) => {
        await window.workStudio.command(
          'workspace',
          `${String(window.workStudio.workspaceId)}/resources`,
          'action',
          {
            action: 'open',
            node: {
              key: target,
              type: 'file',
              title: 'TAB',
              meta: { ref: target },
            },
          },
        );
      }, ref);
    };

    try {
      writeFileSync(file, 'tab identity\n');
      const encoded = pathToFileURL(file).toString();
      const raw = `file://${file}`;
      if (encoded === raw) throw new Error('文件名没有触发编码差异');

      await open(encoded);
      await open(raw);

      const matches = (await views())?.filter((view) =>
        String(view.url ?? '').includes('text-editor'),
      );
      if ((matches?.length ?? 0) !== 1) {
        throw new Error(
          `同一文件开了 ${matches?.length ?? 0} 个标签：${matches
            ?.map((view) => view.url)
            .join(' | ')}`,
        );
      }

      // 文档右边依次是外观和账号。最近访问的是账号，与文档不相邻。
      await ctx.legacyBridge.call('/settings/open', { pageId: 'appearance' });
      await ctx.legacyBridge.call('/settings/open', { pageId: 'account' });
      const list = (await views()) ?? [];
      const settings = list.find(
        (view) => view.url === 'work://studio/settings/account',
      );
      const tab = list.find((view) => String(view.url).includes('text-editor'));
      if (!settings || !tab) throw new Error('标签不完整');
      const transitions = await ctx.evaluate(async (id) => {
        const resource = `${window.workStudio.workspaceId}/views`;
        const select = await window.workStudio.command(
          'shell',
          resource,
          'activate',
          { id },
        );
        if (!select.ok) throw new Error(select.error.message);
        const updates: string[][] = [];
        const off = window.workStudio.onUpdate((event) => {
          if (
            event.domain !== 'shell' ||
            event.resource !== resource ||
            event.type !== 'snapshot'
          )
            return;
          updates.push(
            (event.data as ViewInfo[])
              .filter((view) => view.active)
              .map((view) => view.id),
          );
        });
        try {
          const closed = await window.workStudio.command(
            'shell',
            resource,
            'close',
            { id, reason: 'user' },
          );
          if (!closed.ok) throw new Error(closed.error.message);
          await window.workStudio.subscribe('shell', resource);
          return updates;
        } finally {
          off();
        }
      }, tab.id);
      if (JSON.stringify(transitions) !== JSON.stringify([[settings.id]])) {
        throw new Error(
          `关闭时活动标签变化异常 ${JSON.stringify(transitions)}`,
        );
      }
    } finally {
      rmSync(file, { force: true });
    }
  },
});
