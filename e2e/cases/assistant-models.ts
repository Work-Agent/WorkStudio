import { defineCase } from '../runner/contract.ts';

interface ModelOption {
  provider: string;
  modelId: string;
}

interface SessionSnapshot {
  current?: { provider?: string; modelId?: string } | null;
}

interface CommandResult {
  ok: boolean;
  data?: SessionSnapshot;
  error?: { message: string };
}

/** 面板切模型走 `agent/<wsId>/sessions setModel { provider, modelId }`。 */
export default defineCase({
  id: 'assistant.models',
  title: '助手切模型按 provider + modelId 落到会话状态',
  tags: ['dev', 'ci'],
  async run(ctx) {
    const assistant = await ctx.waitForPage(
      /^(work:\/\/studio\/assistant|.*pages\/assistant\/index\.html)/,
    );

    // 没有可用模型的机器（未登录任何供应商）跳过：本用例验证的是切换通路。
    const options = (await assistant.evaluate(async () => {
      const models = (await window.workStudio.subscribe(
        'agent',
        'availableModels',
      )) as ModelOption[] | null;
      const state = (await window.workStudio.subscribe(
        'agent',
        `${String(window.workStudio.workspaceId)}/sessions`,
      )) as SessionSnapshot | null;
      return {
        models: models ?? [],
        current: state?.current ?? null,
      };
    })) as { models: ModelOption[]; current: SessionSnapshot['current'] };

    if (options.models.length === 0) return;
    // 优先挑一个与当前不同的模型，才能真正走到「切换」。
    const target =
      options.models.find(
        (model) =>
          model.provider !== options.current?.provider ||
          model.modelId !== options.current?.modelId,
      ) ?? options.models[0]!;

    const result = (await assistant.evaluate(async (pick) => {
      const selected = pick as ModelOption;
      return window.workStudio.command(
        'agent',
        `${String(window.workStudio.workspaceId)}/sessions`,
        'setModel',
        { provider: selected.provider, modelId: selected.modelId },
      );
    }, target)) as CommandResult;

    if (!result.ok) {
      throw new Error(`切模型失败：${result.error?.message ?? '未知错误'}`);
    }

    await ctx.expect.poll(async () => {
      const state = (await assistant.evaluate(async () => {
        const current = (await window.workStudio.subscribe(
          'agent',
          `${String(window.workStudio.workspaceId)}/sessions`,
        )) as SessionSnapshot | null;
        return current?.current ?? null;
      })) as SessionSnapshot['current'];
      return (
        state?.provider === target.provider && state?.modelId === target.modelId
      );
    }, '会话状态未跟随模型切换');
  },
});
