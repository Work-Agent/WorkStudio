import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCase } from '../runner/contract.ts';

const NAME_PATTERN = /粘贴内容-\d{8}-\d{6}\.(txt|md|json)/;

/** 超过 1 万字符的普通文本：命中默认文件化阈值，扩展名 .txt。 */
const LONG_TEXT = Array.from(
  { length: 400 },
  (_, i) => `第 ${i} 行：这是粘贴进来的项目说明文字，用于验证长文本文件化。`,
).join('\n');

/**
 * 长文本粘贴 → 文件附件 chip → 移除附件清理物化文件。
 * 短文本保持原生粘贴（不拦截 paste 默认行为）。
 */
export default defineCase({
  id: 'assistant.paste-file',
  title: '长文本粘贴转为文件附件，移除后清理物化文件',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const workspace = (await ctx.evaluate(() =>
      window.workStudio.subscribe('workspace', 'registry'),
    )) as { current?: { path?: string } | null };
    const root = workspace.current?.path;
    if (!root) throw new Error('没有当前工作区');
    const assistant = await ctx.waitForPage(
      /^(work:\/\/studio\/assistant|.*pages\/assistant\/index\.html)/,
    );
    const paste = (text: string): Promise<{ prevented: boolean }> =>
      assistant.evaluate((value) => {
        const area = document.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="助手输入框"]',
        );
        if (!area) throw new Error('没有助手输入框');
        const data = new DataTransfer();
        data.setData('text/plain', String(value));
        const event = new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        });
        area.dispatchEvent(event);
        return { prevented: event.defaultPrevented };
      }, text);
    const pastedChip = (): Promise<string | null> =>
      assistant.evaluate((pattern) => {
        const re = new RegExp(String(pattern));
        for (const node of document.querySelectorAll('[data-file-ref]')) {
          const ref = node.getAttribute('data-file-ref') ?? '';
          if (re.test(ref)) return ref;
        }
        return null;
      }, NAME_PATTERN.source);
    const chipCount = (): Promise<number> =>
      assistant.evaluate((pattern) => {
        const re = new RegExp(String(pattern));
        return [...document.querySelectorAll('[data-file-ref]')].filter(
          (node) => re.test(node.getAttribute('data-file-ref') ?? ''),
        ).length;
      }, NAME_PATTERN.source);

    try {
      // 短文本不拦截：保持原生粘贴
      const short = await paste('请分析这段简短说明');
      await ctx.expect.poll(
        async () => short.prevented === false && (await chipCount()) === 0,
        '短文本粘贴不应生成附件',
      );

      // 长文本：拦截并生成文件附件
      const long = await paste(LONG_TEXT);
      if (!long.prevented) throw new Error('长文本粘贴未拦截默认行为');
      let ref: string | null = null;
      await ctx.expect.poll(async () => {
        ref = await pastedChip();
        return ref !== null;
      }, '长文本没有生成附件 chip');
      const refValue = ref!;
      const filePath = refValue.startsWith('file://')
        ? fileURLToPath(refValue)
        : join(root, refValue);
      await ctx.expect.poll(
        () =>
          existsSync(filePath) &&
          filePath.startsWith(join(root, '.workstudio')),
        '附件文件没有落盘到工作区附件目录',
      );

      // 移除附件：清理物化文件
      await assistant.evaluate(() => {
        document
          .querySelectorAll<HTMLButtonElement>('button[aria-label^="移除附件"]')
          .forEach((button) => button.click());
      });
      await ctx.expect.poll(
        async () => (await chipCount()) === 0,
        '移除后 chip 仍在',
      );
      await ctx.expect.poll(
        () => !existsSync(filePath),
        '移除附件后物化文件未清理',
      );
    } finally {
      await assistant
        .evaluate(() => {
          document
            .querySelectorAll<HTMLButtonElement>(
              'button[aria-label^="移除附件"]',
            )
            .forEach((button) => button.click());
        })
        .catch(() => undefined);
    }
  },
});
