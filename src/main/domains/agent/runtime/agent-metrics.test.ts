import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AskMetrics, SkillMetrics } from './agent-metrics.ts';

test('Ask 指标：计数、比例、平均等待与按技能分桶', () => {
  const metrics = new AskMetrics();
  metrics.record({ event: 'opened', skillId: 'excel' });
  metrics.record({ event: 'opened', skillId: 'excel' });
  metrics.record({ event: 'answered', skillId: 'excel', waitMs: 4000 });
  metrics.record({ event: 'skipped', skillId: 'excel', waitMs: 2000 });
  metrics.record({ event: 'opened', skillId: 'pptx' });
  metrics.record({ event: 'delegated', skillId: 'pptx', waitMs: 6000 });
  metrics.record({ event: 'rejected', reason: 'not-allowed', skillId: 'pptx' });
  metrics.record({ event: 'rejected', reason: 'turn-ask-limit' });

  const view = metrics.snapshot();
  assert.equal(view.opened, 3);
  assert.equal(view.answered, 1);
  assert.equal(view.skipped, 1);
  assert.equal(view.delegated, 1);
  assert.equal(view.rejected, 2);
  assert.deepEqual(view.rejectedByReason, {
    'not-allowed': 1,
    'turn-ask-limit': 1,
  });
  assert.equal(view.averageWaitMs, 4000);
  assert.equal(view.bySkill.excel?.opened, 2);
  assert.equal(view.bySkill.excel?.answered, 1);
  assert.equal(view.bySkill.excel?.skipped, 1);
  assert.equal(view.bySkill.pptx?.delegated, 1);
  // 已结算 3 张：answered / delegated 各 1。
  assert.equal(view.rates.answered, 0.3333);
  assert.equal(view.rates.delegated, 0.3333);
  assert.equal(view.rates.timeout, 0);

  metrics.reset();
  const cleared = metrics.snapshot();
  assert.equal(cleared.opened, 0);
  assert.equal(cleared.averageWaitMs, 0);
  assert.deepEqual(cleared.bySkill, {});
  assert.deepEqual(cleared.rejectedByReason, {});
});

test('Skill 指标：事件计数、加载平均耗时与 Prompt 上下文字符数', () => {
  const metrics = new SkillMetrics();
  metrics.record({ event: 'resource_loaded', durationMs: 100 });
  metrics.record({ event: 'activated', skillId: 'excel', durationMs: 200 });
  metrics.record({ event: 'activated', skillId: 'pptx', durationMs: 200 });
  metrics.record({ event: 'deactivated', skillId: 'pptx' });
  metrics.record({
    event: 'resource_load_failed',
    failureCode: 'diagnostics',
  });
  metrics.recordPromptContextChars(321.4);

  const view = metrics.snapshot();
  assert.deepEqual(view.events, {
    activated: 2,
    deactivated: 1,
    activation_failed: 0,
    resource_loaded: 1,
    resource_load_failed: 1,
  });
  assert.equal(view.bySkill.excel?.activated, 1);
  assert.equal(view.bySkill.pptx?.deactivated, 1);
  // 3 个耗时样本：100 + 200 + 200。
  assert.equal(view.loadSamples, 3);
  assert.equal(view.averageLoadMs, 167);
  assert.equal(view.promptContextChars, 321);

  metrics.reset();
  assert.equal(metrics.snapshot().events.activated, 0);
  assert.equal(metrics.snapshot().promptContextChars, 0);
});
