import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineCase } from '../runner/contract.ts';

/** 8x8 纯色 PNG：只验证「图片当内联附件」，不看画面。 */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=';
/** 侧栏节点带过来的插件图标：chip 要原样显示它。 */
const ICON_URL = `data:image/png;base64,${PNG_BASE64}`;
const DOC_NAME = '引用用例.txt';
const IMAGE_NAME = '引用用例.png';

/**
 * 侧栏「AI 引用」：引用排进 `agent/<wsId>/sessions` 的队列，
 * 助手取走后成为输入框里的待发附件，队列随之清空。
 */
export default defineCase({
  id: 'resources.cite',
  title: '侧栏「AI 引用」把资源投进助手输入框',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const workspace = (await ctx.evaluate(() =>
      window.workStudio.subscribe('workspace', 'registry'),
    )) as { current?: { path?: string } | null };
    const root = workspace.current?.path;
    if (!root) throw new Error('没有当前工作区');
    const doc = join(root, DOC_NAME);
    const image = join(root, IMAGE_NAME);
    const assistant = await ctx.waitForPage(
      /^(work:\/\/studio\/assistant|.*pages\/assistant\/index\.html)/,
    );
    /** 文档引用显示文件名和插件图标，图片附件走 alt 前缀。 */
    const chipOf = (name: string): Promise<boolean> =>
      assistant.evaluate(
        (target) =>
          [...document.querySelectorAll('[data-file-name]')].some(
            (node) =>
              node.getAttribute('data-file-name') === target &&
              node.textContent?.trim() === target,
          ),
        name,
      );
    const iconShown = (name: string): Promise<boolean> =>
      assistant.evaluate(
        (arg) => {
          const { target, icon } = arg as { target: string; icon: string };
          return [...document.querySelectorAll('img')].some(
            (node) =>
              node
                .closest('[data-file-name]')
                ?.getAttribute('data-file-name') === target &&
              node.getAttribute('src') === icon &&
              node.naturalWidth > 0,
          );
        },
        { target: name, icon: ICON_URL },
      );
    const imageCount = (): Promise<number> =>
      assistant.evaluate(
        () => document.querySelectorAll('img[alt^="附件"]').length,
      );
    const cite = (ref: string, icon?: string): Promise<void> =>
      ctx.evaluate(
        async (arg) => {
          const input = arg as { ref: string; icon?: string };
          await window.workStudio.command(
            'agent',
            `${String(window.workStudio.workspaceId)}/sessions`,
            'cite',
            { ref: input.ref, ...(input.icon ? { icon: input.icon } : {}) },
          );
        },
        { ref, ...(icon ? { icon } : {}) },
      );
    const pending = (): Promise<number> =>
      ctx.evaluate(async () => {
        const state = (await window.workStudio.subscribe(
          'agent',
          `${String(window.workStudio.workspaceId)}/sessions`,
        )) as { citations?: unknown[] } | null;
        return state?.citations?.length ?? 0;
      });

    try {
      writeFileSync(doc, '引用来源\n');
      writeFileSync(image, Buffer.from(PNG_BASE64, 'base64'));
      const before = await imageCount();

      await cite(pathToFileURL(doc).toString(), ICON_URL);
      await ctx.expect.poll(() => chipOf(DOC_NAME), '文档没有进输入框');
      await ctx.expect.poll(
        () => iconShown(DOC_NAME),
        '文档 chip 没有显示节点带来的图标',
      );
      await ctx.expect.poll(async () => (await pending()) === 0, '队列未清空');

      await cite(pathToFileURL(image).toString());
      await ctx.expect.poll(
        async () => (await imageCount()) > before,
        '图片没有进输入框',
      );
      await ctx.expect.poll(async () => (await pending()) === 0, '队列未清空');
    } finally {
      // 清掉带进去的附件，别把待发状态留给后面的用例。
      await assistant
        .evaluate(() => {
          document
            .querySelectorAll<HTMLButtonElement>(
              'button[aria-label^="移除附件"]',
            )
            .forEach((button) => button.click());
          document
            .querySelectorAll<HTMLButtonElement>(
              'button[aria-label="移除图片"]',
            )
            .forEach((button) => button.click());
        })
        .catch(() => undefined);
      rmSync(doc, { force: true });
      rmSync(image, { force: true });
    }
  },
});
