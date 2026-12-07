import { defineCase } from '../runner/contract.ts';

export default defineCase({
  id: 'assistant.sessions',
  title: '会话集合投影给出当前会话地址，单会话投影给出消息与流式状态',
  tags: ['dev', 'ci'],
  async run(ctx) {
    await ctx.expect.poll(async () => {
      const state = (await ctx.evaluate(() =>
        window.workStudio.subscribe(
          'agent',
          `${String(window.workStudio.workspaceId)}/sessions`,
        ),
      )) as {
        current?: unknown;
        items?: unknown[];
        active?: { sessionId?: string | null };
        opened?: unknown[];
        thinking?: { levels?: unknown[] };
      } | null;
      return Boolean(
        state &&
        state.current &&
        Array.isArray(state.items) &&
        typeof state.active?.sessionId === 'string' &&
        Array.isArray(state.opened) &&
        Array.isArray(state.thinking?.levels),
      );
    }, '会话集合投影形状不完整');

    const state = (await ctx.evaluate(() =>
      window.workStudio.subscribe(
        'agent',
        `${String(window.workStudio.workspaceId)}/sessions`,
      ),
    )) as { active?: { sessionId?: string | null } } | null;
    const key = state?.active?.sessionId ?? '';
    if (!key) throw new Error('集合投影没有当前会话地址');

    await ctx.expect.poll(async () => {
      const session = (await ctx.evaluate(async (id) => {
        const wsId = String(window.workStudio.workspaceId);
        return window.workStudio.subscribe('agent', `${wsId}/session/${id}`);
      }, key)) as {
        sessionId?: string;
        messages?: unknown[];
        stream?: { tools?: unknown[] };
      } | null;
      return Boolean(
        session &&
        session.sessionId === key &&
        Array.isArray(session.messages) &&
        Array.isArray(session.stream?.tools),
      );
    }, '单会话投影形状不完整');
  },
});
