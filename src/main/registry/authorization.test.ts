import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commandAccessOf,
  commandInputFingerprint,
  type CommandEntry,
} from './command.ts';
import { CommandGrantStore } from './grant-store.ts';

function entry(overrides: Partial<CommandEntry> = {}): CommandEntry {
  return {
    address: { domain: 'excel', resource: 'book' },
    action: 'write',
    decl: {} as CommandEntry['decl'],
    owner: 'excel-plugin',
    ownerType: 'plugin',
    agentExposure: 'default',
    maxGrant: 'always',
    commandSignature: 'sig-1',
    pluginVersion: '1.0.0',
    run: () => null,
    ...overrides,
  };
}

test('权限矩阵：技能门与授权门分离', () => {
  const grants = new CommandGrantStore();
  const command = entry();

  // 未激活 + 已授权 → skill-inactive（不可见、不可调用）。
  assert.equal(grants.grant(command, 'session', 'ws'), true);
  const inactive = commandAccessOf(command, {
    activeOwners: [],
    grants,
    workspaceId: 'ws',
    input: {},
    mode: 'dispatch',
  });
  assert.equal(inactive.visible, false);
  assert.equal(inactive.allowed, false);
  assert.equal(inactive.reason, 'skill-inactive');

  // 已激活 + 已授权 → allowed。
  const granted = commandAccessOf(command, {
    activeOwners: ['excel-plugin'],
    grants,
    workspaceId: 'ws',
    input: {},
    mode: 'dispatch',
  });
  assert.equal(granted.visible, true);
  assert.equal(granted.allowed, true);

  // 已激活 + 缺授权 → needs-grant（可见、不可调用）。
  const missing = commandAccessOf(entry(), {
    activeOwners: ['excel-plugin'],
    grants: new CommandGrantStore(),
    workspaceId: 'ws',
    input: {},
    mode: 'dispatch',
  });
  assert.equal(missing.visible, true);
  assert.equal(missing.allowed, false);
  assert.equal(missing.reason, 'needs-grant');

  // 显式 deny → 永不进入命令视图。
  const denied = commandAccessOf(entry({ agentExposure: 'deny' }), {
    activeOwners: ['excel-plugin'],
    grants,
    workspaceId: 'ws',
    input: {},
    mode: 'dispatch',
  });
  assert.equal(denied.visible, false);
  assert.equal(denied.reason, 'not-exposed');

  // 显式 allow + maxGrant always → 激活后免授权。
  const allowed = commandAccessOf(entry({ agentExposure: 'allow' }), {
    activeOwners: ['excel-plugin'],
    mode: 'peek',
  });
  assert.equal(allowed.allowed, true);

  // 插件未提供技能：仍被技能门拒绝。
  const noSkills = commandAccessOf(entry({ ownerHasSkills: false }), {
    activeOwners: [],
    mode: 'dispatch',
    input: {},
  });
  assert.equal(noSkills.reason, 'skill-inactive');
});

test('系统命令沿用旧规则：缺省开放、显式 false 拒绝', () => {
  const open = commandAccessOf(
    entry({ ownerType: 'system', agentExposed: undefined }),
    { activeOwners: [], mode: 'dispatch', input: {} },
  );
  assert.equal(open.allowed, true);
  const closed = commandAccessOf(
    entry({ ownerType: 'system', agentExposed: false }),
    { activeOwners: [], mode: 'dispatch', input: {} },
  );
  assert.equal(closed.visible, false);
  assert.equal(closed.reason, 'not-exposed');
});

test('once：peek 不消费、dispatch 按输入指纹消费一次', () => {
  const grants = new CommandGrantStore({ now: () => 1000 });
  const command = entry({ maxGrant: 'once' });
  const fingerprint = commandInputFingerprint(command, { range: 'all' });
  assert.equal(grants.grant(command, 'once', 'ws', fingerprint), true);

  const peek = commandAccessOf(command, {
    activeOwners: ['excel-plugin'],
    grants,
    workspaceId: 'ws',
    input: { range: 'all' },
    mode: 'peek',
  });
  assert.equal(peek.allowed, false);
  assert.equal(peek.reason, 'needs-grant');

  const first = commandAccessOf(command, {
    activeOwners: ['excel-plugin'],
    grants,
    workspaceId: 'ws',
    input: { range: 'all' },
    mode: 'dispatch',
  });
  assert.equal(first.allowed, true);

  const second = commandAccessOf(command, {
    activeOwners: ['excel-plugin'],
    grants,
    workspaceId: 'ws',
    input: { range: 'all' },
    mode: 'dispatch',
  });
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'needs-grant');
});

test('Grant 约束：maxGrant 上限、签名失效与 once 过期', () => {
  let now = 1000;
  const grants = new CommandGrantStore({ now: () => now, onceTtlMs: 500 });
  const command = entry({ maxGrant: 'session' });
  assert.equal(grants.grant(command, 'always', 'ws'), false);
  assert.equal(grants.grant(command, 'session', 'ws'), true);
  assert.equal(grants.standingOf(command, 'ws'), 'session');

  // 签名变化：旧授权自动失效。
  const changed = entry({ maxGrant: 'session', commandSignature: 'sig-2' });
  assert.equal(grants.standingOf(changed, 'ws'), null);

  // once 过期即失效（先消费后校验）。
  const once = entry({ maxGrant: 'once' });
  assert.equal(grants.grant(once, 'once', 'ws', 'fp'), true);
  now += 501;
  assert.equal(grants.takeOnce(once, 'fp', 'ws'), false);
});
