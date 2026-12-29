import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineCase } from '../runner/contract.ts';

/** shell/native 的本地文件操作：失败路径必须给出明确错误，而不是静默无反应。 */
export default defineCase({
  id: 'shell.file-actions',
  title: '本地文件操作命令的边界与失败提示',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const workspace = (await ctx.evaluate(() =>
      window.workStudio.subscribe('workspace', 'registry'),
    )) as { current?: { path?: string } | null };
    const root = workspace.current?.path;
    if (!root) throw new Error('没有当前工作区');
    const call = (action: string, ref: string): Promise<string> =>
      ctx.evaluate(
        async (arg) => {
          const input = arg as { action: string; ref: string };
          const result = await window.workStudio.command(
            'shell',
            'native',
            input.action,
            { ref: input.ref },
          );
          return result.ok
            ? 'ok'
            : `${result.error.code}:${result.error.message}`;
        },
        { action, ref },
      );

    // 不存在的文件：本地操作明确报「文件不存在」
    const missing = pathToFileURL(join(root, '不存在-9f3a.txt')).toString();
    for (const action of [
      'reveal',
      'copyPath',
      'openFolder',
      'openWithApp',
      'saveAs',
    ]) {
      const outcome = await call(action, missing);
      if (!outcome.startsWith('not_found:')) {
        throw new Error(`${action} 应返回 not_found，实际：${outcome}`);
      }
    }

    // 非本地 ref：本地操作直接拒绝
    const remote = await call('copyPath', 'https://example.com/a.txt');
    if (!remote.startsWith('invalid:')) {
      throw new Error(`非本地 ref 应被拒绝，实际：${remote}`);
    }

    // 真实本地文件：复制路径成功（不弹系统窗口）
    const doc = join(root, '本地操作用例.txt');
    try {
      writeFileSync(doc, '本地文件操作用例\n', 'utf8');
      const copied = await call('copyPath', pathToFileURL(doc).toString());
      if (copied !== 'ok') throw new Error(`复制路径失败：${copied}`);
    } finally {
      rmSync(doc, { force: true });
    }
  },
});
