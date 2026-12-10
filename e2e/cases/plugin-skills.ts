import { defineCase } from '../runner/contract.ts';
import { ensureBuiltinPlugin } from '../support/plugin-fixture.ts';

interface SkillInfo {
  name: string;
  pluginId: string;
  enabled?: boolean;
}

type CommandResponse = {
  ok?: boolean;
  error?: { code?: string; message?: string };
};

export default defineCase({
  id: 'plugin.skills',
  title: '插件技能进入 agent 技能目录并可激活',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    await ensureBuiltinPlugin(ctx, 'text-editor');
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'skills'),
      )) as { catalog?: SkillInfo[] } | null;
      return Boolean(
        state?.catalog?.some(
          (skill) =>
            skill.name === 'text-editor' && skill.pluginId === 'text-editor',
        ),
      );
    }, '插件技能未进入目录');

    // 默认全开：没有任何 setActive 调用，插件技能也应已选中。
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'skills'),
      )) as { active?: string[] } | null;
      return state?.active?.includes('text-editor') === true;
    }, '插件技能没有默认选中');

    await ctx.evaluate(async () => {
      await window.workStudio.command('agent', 'skills', 'setActive', {
        names: ['text-editor'],
      });
    });
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'skills'),
      )) as { active?: string[] } | null;
      return state?.active?.includes('text-editor') === true;
    }, '插件技能未激活');

    // 取消全部 = 用户的明确选择：默认值不能把它又勾回去。
    await ctx.evaluate(async () => {
      await window.workStudio.command('agent', 'skills', 'setActive', {
        names: [],
      });
    });
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'skills'),
      )) as { active?: string[] } | null;
      return state?.active?.length === 0;
    }, '取消勾选后仍然有激活技能');

    // CLI 只能传字符串：`--names a,b` 必须与数组等价，否则助手在 bash 里
    // 永远激活不了技能（见 agent/skills setActive 的参数归一）。
    await ctx.evaluate(async () => {
      await window.workStudio.command('agent', 'skills', 'setActive', {
        names: 'text-editor',
      });
    });
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'skills'),
      )) as { active?: string[] } | null;
      return state?.active?.includes('text-editor') === true;
    }, '逗号分隔的技能名未生效');

    // 参数拼错时必须是错误，不能静默把已激活的技能清空。
    const missing = (await ctx.evaluate(
      async () =>
        await window.workStudio.command('agent', 'skills', 'setActive', {}),
    )) as CommandResponse;
    if (missing?.ok !== false || missing.error?.code !== 'invalid') {
      throw new Error(
        `缺少 names 应回 invalid，实际：${JSON.stringify(missing)}`,
      );
    }
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'skills'),
      )) as { active?: string[] } | null;
      return state?.active?.includes('text-editor') === true;
    }, '缺参数的 setActive 把已激活的技能清掉了');

    await ctx.evaluate(async () => {
      await window.workStudio.command('agent', 'skills', 'setActive', {
        names: [],
      });
    });
  },
});
