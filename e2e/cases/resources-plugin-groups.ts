import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineCase, type E2EContext } from '../runner/contract.ts';

interface Installed {
  id: string;
  stage: string;
}

interface Group {
  definitionId: string;
  state: string;
}

/** 探针插件：贡献一个自定义资源组，provider 可按 delay 模拟慢取数。 */
function writePlugin(root: string, id: string, delayMs: number): void {
  mkdirSync(join(root, 'pages'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: `@work-studio/${id}`,
      version: '1.0.0',
      type: 'module',
      workstudio: {
        id,
        label: id,
        pages: { content: 'pages/index.html' },
      },
      exports: { './workstudio': './engine.js' },
    }),
  );
  writeFileSync(join(root, 'commands.json'), '{}');
  writeFileSync(
    join(root, 'pages/index.html'),
    `<!doctype html><meta charset="utf-8" /><body>${id}</body>`,
  );
  writeFileSync(
    join(root, 'engine.js'),
    `const delay = ${delayMs};
export const workstudio = {
  commands: {},
  resources: {},
  resourceGroups: [
    {
      definition: {
        id: '${id}-list',
        label: '${id}',
        order: 90,
        itemType: 'item',
        fields: [{ key: 'title', type: 'text' }],
        actions: [],
      },
      source: {
        type: 'custom',
        provider: async () => {
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          return [{ key: '${id}:1', type: 'item', title: '${id}', actions: [] }];
        },
      },
    },
  ],
};
`,
  );
}

async function install(ctx: E2EContext, source: string): Promise<void> {
  const error = await ctx.evaluate(async (root) => {
    const result = await window.workStudio.command(
      'plugin',
      'installed',
      'install',
      { source: root },
    );
    return result.ok ? null : result.error.message;
  }, source);
  if (error) throw new Error(`插件安装失败：${String(error)}`);
}

async function remove(ctx: E2EContext, pluginId: string): Promise<void> {
  await ctx.evaluate(async (id) => {
    await window.workStudio.command('plugin', 'installed', 'remove', {
      id,
    });
  }, pluginId);
}

/**
 * 先装慢取数的资源组，紧接着装快取数的资源组：两轮按组重算会重叠，
 * 先发后至的那轮不能把后算完的组从森林里抹掉。
 */
export default defineCase({
  id: 'workspace.resource-groups',
  title: '重叠的插件资源组重算不丢组',
  tags: ['dev', 'ci', 'mutating'],
  async run(ctx) {
    const slowId = 'e2e-slow-group';
    const fastId = 'e2e-fast-group';
    const root = mkdtempSync(join(tmpdir(), 'work-studio-groups-'));
    try {
      writePlugin(join(root, slowId), slowId, 1200);
      writePlugin(join(root, fastId), fastId, 0);
      await install(ctx, join(root, slowId));
      await install(ctx, join(root, fastId));

      await ctx.expect.poll(
        async () => {
          const list = (await ctx.evaluate(() =>
            window.workStudio.subscribe('plugin', 'installed'),
          )) as Installed[];
          return [slowId, fastId].every((id) =>
            list.some((item) => item.id === id && item.stage === 'ready'),
          );
        },
        '资源组插件未激活',
        { timeoutMs: 15_000 },
      );

      await ctx.expect.poll(
        async () => {
          const groups = (await ctx.evaluate(async () => {
            const workspaceId = String(window.workStudio.workspaceId);
            const forest = (await window.workStudio.subscribe(
              'workspace',
              `${workspaceId}/resources`,
            )) as { groups?: Group[] } | null;
            return (forest?.groups ?? []).map((group) => ({
              definitionId: group.definitionId,
              state: group.state,
            }));
          })) as Group[];
          return [slowId, fastId].every((id) =>
            groups.some(
              (group) =>
                group.definitionId === `${id}-list` && group.state === 'ready',
            ),
          );
        },
        '重叠重算后插件资源组丢失',
        { timeoutMs: 8_000 },
      );
    } finally {
      await remove(ctx, slowId).catch(() => undefined);
      await remove(ctx, fastId).catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  },
});
