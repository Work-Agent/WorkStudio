import { defineCase } from '../runner/contract.ts';
import { ensureBuiltinPlugin } from '../support/plugin-fixture.ts';

interface SkillEntry {
  name: string;
  pluginId?: string;
  askGuide?: 'ok' | 'missing' | 'none';
}

interface SessionsSnapshot {
  pendingAsk?: unknown;
}

/**
 * Ask Card 的契约面（不依赖模型）：
 *   技能目录带「提问建议」状态 → 抽取可查 → 缺节进诊断 → 会话带待答卡 → 应答幂等。
 */
export default defineCase({
  id: 'agent.ask',
  title: '技能提问建议进入目录、诊断与闸门',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    await ensureBuiltinPlugin(ctx, 'text-editor');

    // 1. 技能目录带 askGuide 状态（插件技能 ok / missing，非插件 none）。
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe('agent', 'skills'),
      )) as { catalog?: SkillEntry[] } | null;
      const skill = state?.catalog?.find((item) => item.name === 'text-editor');
      return (
        skill?.askGuide === 'ok' ||
        skill?.askGuide === 'missing' ||
        skill?.askGuide === 'none'
      );
    }, '技能目录缺少 askGuide 状态');

    const guide = await ctx.evaluate(async () => {
      const result = await window.workStudio.command(
        'agent',
        'skills',
        'askGuide',
        {
          name: 'text-editor',
        },
      );
      return result.ok
        ? (result.data as { status: string; text: string })
        : { status: 'command-failed', text: '' };
    });

    // 2. 有该节就必须抽到正文；没有则该域禁问（诊断可见）。
    if (guide.status === 'ok') {
      if (!guide.text.trim()) throw new Error('提问建议为空');
    } else {
      await ctx.expect.poll(async () => {
        const state = (await ctx.evaluate(() =>
          window.workStudio.command('agent', 'skills', 'diagnostics'),
        )) as { ok?: boolean; data?: Array<{ message: string }> } | null;
        const rows = Array.isArray(state?.data) ? state!.data! : [];
        return rows.some((row) => row.message.includes('提问建议'));
      }, '缺少「提问建议」时没有装载诊断');
    }

    // 3. 会话快照始终提供 pendingAsk（空闲为 null）。
    const hasField = await ctx.evaluate(async () => {
      const workspaceId = window.workStudio.workspaceId;
      if (!workspaceId) return false;
      const state = (await window.workStudio.subscribe(
        'agent',
        `${workspaceId}/sessions`,
      )) as SessionsSnapshot | null;
      return state !== null && 'pendingAsk' in state;
    });
    if (!hasField) throw new Error('会话快照缺少 pendingAsk');

    // 4. 应答不存在的卡：报错而不是悄悄成功。
    const rejected = await ctx.evaluate(async () => {
      const workspaceId = window.workStudio.workspaceId;
      if (!workspaceId) return false;
      const result = await window.workStudio.command(
        'agent',
        `${workspaceId}/sessions`,
        'answerAsk',
        { id: 'ask-does-not-exist', status: 'answered', answers: '[]' },
      );
      return result.ok === false;
    });
    if (!rejected) throw new Error('应答不存在的待答卡应当失败');

    // 5. 运行指标可读：Skill / Ask 结构化计数（不记题干与答案）。
    const metrics = await ctx.evaluate(async () => {
      const state = (await window.workStudio.subscribe(
        'agent',
        'runtimeMetrics',
      )) as {
        ask?: { opened?: number; rejected?: number };
        skills?: { events?: { resource_loaded?: number } };
      } | null;
      return Boolean(
        state?.ask &&
        typeof state.ask.opened === 'number' &&
        typeof state.ask.rejected === 'number' &&
        state.skills?.events &&
        typeof state.skills.events.resource_loaded === 'number',
      );
    });
    if (!metrics) throw new Error('运行指标快照缺少 ask / skills 计数');
  },
});
