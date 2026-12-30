import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { AskAnswer, AskRequest } from '../../../../shared/types.ts';
import {
  ASK_SKIP_LIMIT,
  ASK_TIMEOUT_MAX_MS,
  ASK_TIMEOUT_MIN_MS,
  AskHost,
  AskRejectedError,
  DEFAULT_ASK_TIMEOUT_MS,
  validateAskRequest,
} from './ask-host.ts';

function request(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    about: { skill: 'demo' },
    questions: [
      {
        id: 'scope',
        title: '分析范围？',
        options: [
          { value: 'all', label: '全年' },
          { value: 'q4', label: '第四季度' },
        ],
      },
    ],
    ...overrides,
  };
}

function host(): { host: AskHost; changes: string[] } {
  const changes: string[] = [];
  return {
    host: new AskHost({ onChange: (id) => changes.push(id) }),
    changes,
  };
}

function reasonOf(error: unknown): string | undefined {
  return error instanceof AskRejectedError ? error.reason : undefined;
}

test('校验：形状、选项唯一性与上下限', () => {
  assert.equal(validateAskRequest(request()), null);

  assert.equal(
    validateAskRequest({ ...request(), questions: [] }),
    'ask-invalid：至少需要一题',
  );
  assert.match(
    validateAskRequest({
      ...request(),
      questions: [
        request().questions[0]!,
        request().questions[0]!,
        request().questions[0]!,
        request().questions[0]!,
        request().questions[0]!,
      ],
    }) ?? '',
    /最多 4 题/,
  );
  assert.match(
    validateAskRequest({
      ...request(),
      questions: [
        {
          id: 'q',
          title: '题',
          options: [{ value: 'a', label: 'A' }],
        },
      ],
    }) ?? '',
    /2–6 个选项/,
  );
  assert.match(
    validateAskRequest({
      ...request(),
      questions: [
        {
          id: 'q',
          title: '题',
          options: [
            { value: 'a', label: 'A' },
            { value: 'a', label: 'B' },
          ],
        },
      ],
    }) ?? '',
    /value 重复/,
  );
  assert.match(
    validateAskRequest({
      ...request(),
      questions: [
        {
          id: 'x'.repeat(65),
          title: '题',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
      ],
    }) ?? '',
    /题 id 过长/,
  );
  assert.match(
    validateAskRequest({
      ...request(),
      questions: [
        {
          id: 'q',
          title: '标'.repeat(201),
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
      ],
    }) ?? '',
    /题干过长/,
  );
  assert.match(
    validateAskRequest({
      ...request(),
      // @ts-expect-error 故意测非数组输入
      questions: [{ id: 'q', title: '题', options: 'a,b' }],
    }) ?? '',
    /options 必须是数组/,
  );
});

test('校验：timeoutMs 必须是有界有限整数', () => {
  assert.equal(
    validateAskRequest(request({ timeoutMs: ASK_TIMEOUT_MIN_MS })),
    null,
  );
  assert.equal(
    validateAskRequest(request({ timeoutMs: ASK_TIMEOUT_MAX_MS })),
    null,
  );
  for (const bad of [Number.NaN, -1, 0, 999, ASK_TIMEOUT_MAX_MS + 1, 1.5]) {
    assert.match(
      validateAskRequest(request({ timeoutMs: bad })) ?? '',
      /timeoutMs/,
      `timeoutMs=${bad}`,
    );
  }
});

test('打开：请求被规范化拷贝，默认超时 10 分钟', async () => {
  const { host: hostInstance } = host();
  const original = request();
  const pending = hostInstance.open('ws', original, {
    turnId: 't1',
    scope: { skillId: 'demo' },
  });
  original.questions[0]!.title = '被外部修改';
  const card = hostInstance.pendingOf('ws');
  assert.ok(card);
  assert.equal(card.request.questions[0]!.title, '分析范围？');
  assert.equal(card.expiresAt! - card.createdAt, DEFAULT_ASK_TIMEOUT_MS);
  assert.equal(card.turnId, 't1');
  assert.equal(card.scope?.skillId, 'demo');
  hostInstance.answer('ws', { id: card.id, status: 'skipped', answers: [] });
  await pending;
});

test('幂等：回答与取消竞争只结算一次', async () => {
  const { host: hostInstance } = host();
  const answer = hostInstance.open('ws', request());
  const card = hostInstance.pendingOf('ws');
  assert.ok(card);
  hostInstance.answer('ws', {
    id: card.id,
    status: 'answered',
    answers: [{ questionId: 'scope', values: ['all'] }],
  });
  hostInstance.cancel('ws');
  const result = (await answer) as AskAnswer;
  assert.equal(result.status, 'answered');
  assert.throws(
    () =>
      hostInstance.answer('ws', {
        id: card.id,
        status: 'answered',
        answers: [],
      }),
    /待答卡不存在/,
  );
});

test('同一工作区只能有一张待答卡：pending-conflict', async () => {
  const { host: hostInstance } = host();
  const first = hostInstance.open('ws', request());
  await assert.rejects(
    hostInstance.open('ws', request()),
    (error) => reasonOf(error) === 'pending-conflict',
  );
  hostInstance.cancel('ws');
  assert.equal((await first).status, 'cancelled');
});

test('Turn 级硬限制：同一回合第二次提问被拒，新回合放行', async () => {
  const { host: hostInstance } = host();
  const first = hostInstance.open('ws', request(), { turnId: 't1' });
  const card = hostInstance.pendingOf('ws')!;
  hostInstance.answer('ws', { id: card.id, status: 'skipped', answers: [] });
  await first;

  await assert.rejects(
    hostInstance.open('ws', request(), { turnId: 't1' }),
    (error) => reasonOf(error) === 'turn-ask-limit',
  );

  hostInstance.endTurn('ws', 't1');
  const second = hostInstance.open('ws', request(), { turnId: 't2' });
  const next = hostInstance.pendingOf('ws')!;
  hostInstance.answer('ws', { id: next.id, status: 'skipped', answers: [] });
  assert.equal((await second).status, 'skipped');
});

test('跳过静默按 skill 分桶，delegated / cancelled 不计数', async () => {
  const { host: hostInstance } = host();
  const openAnd = async (
    scopeSkill: string,
    status: 'skipped' | 'delegated' | 'cancelled' | 'timeout',
    turn: string,
  ): Promise<void> => {
    const promise = hostInstance.open('ws', request(), {
      turnId: turn,
      scope: { skillId: scopeSkill },
    });
    const card = hostInstance.pendingOf('ws');
    if (!card) throw new Error('missing pending');
    if (status === 'cancelled') hostInstance.cancel('ws');
    else if (status === 'timeout')
      hostInstance.answer('ws', {
        id: card.id,
        status: 'timeout',
        answers: [],
      });
    else hostInstance.answer('ws', { id: card.id, status, answers: [] });
    await promise;
  };

  await openAnd('skill-a', 'skipped', 't1');
  await openAnd('skill-a', 'delegated', 't2');
  await openAnd('skill-a', 'cancelled', 't3');
  await openAnd('skill-a', 'timeout', 't4');
  assert.equal(
    hostInstance.pendingOf('ws'),
    null,
    '非 skipped 终态不留下待答卡',
  );

  // 只有 1 次 skipped，skill-a 仍可提问；skill-b 独立计数不受影响。
  const again = hostInstance.open('ws', request(), {
    turnId: 't5',
    scope: { skillId: 'skill-a' },
  });
  const card = hostInstance.pendingOf('ws')!;
  hostInstance.answer('ws', { id: card.id, status: 'answered', answers: [] });
  await again;

  await openAnd('skill-a', 'skipped', 't6');
  await openAnd('skill-a', 'skipped', 't7');
  await assert.rejects(
    hostInstance.open('ws', request(), {
      turnId: 't8',
      scope: { skillId: 'skill-a' },
    }),
    (error) => reasonOf(error) === 'muted',
  );
  // 另一个技能不受 skill-a 的静默影响。
  const other = hostInstance.open('ws', request(), {
    turnId: 't9',
    scope: { skillId: 'skill-b' },
  });
  const otherCard = hostInstance.pendingOf('ws')!;
  hostInstance.answer('ws', {
    id: otherCard.id,
    status: 'skipped',
    answers: [],
  });
  assert.equal((await other).status, 'skipped');
  assert.equal(ASK_SKIP_LIMIT, 2);
});

test('answered 清零跳过计数', async () => {
  const { host: hostInstance } = host();
  for (let i = 0; i < ASK_SKIP_LIMIT; i += 1) {
    const promise = hostInstance.open('ws', request(), {
      scope: { skillId: 'skill-a' },
    });
    const card = hostInstance.pendingOf('ws')!;
    hostInstance.answer('ws', { id: card.id, status: 'skipped', answers: [] });
    await promise;
  }
  await assert.rejects(
    hostInstance.open('ws', request(), { scope: { skillId: 'skill-a' } }),
    (error) => reasonOf(error) === 'muted',
  );
  // reset 模拟新一轮：计数清零后可再次提问。
  hostInstance.reset('ws');
  const promise = hostInstance.open('ws', request(), {
    scope: { skillId: 'skill-a' },
  });
  const card = hostInstance.pendingOf('ws')!;
  hostInstance.answer('ws', { id: card.id, status: 'answered', answers: [] });
  await promise;
});

test('AbortSignal：触发后按 cancelled 结算并清理', async () => {
  const { host: hostInstance } = host();
  const controller = new AbortController();
  const promise = hostInstance.open('ws', request(), {
    signal: controller.signal,
    turnId: 't1',
  });
  assert.ok(hostInstance.pendingOf('ws'));
  controller.abort();
  assert.equal((await promise).status, 'cancelled');
  assert.equal(hostInstance.pendingOf('ws'), null);

  // 已中止的信号：直接返回 cancelled，不建待答卡。
  const aborted = new AbortController();
  aborted.abort();
  const immediate = await hostInstance.open('ws', request(), {
    signal: aborted.signal,
  });
  assert.equal(immediate.status, 'cancelled');
  assert.equal(hostInstance.pendingOf('ws'), null);
});

test('超时：到期自动结算为 timeout', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { host: hostInstance } = host();
    let settled: AskAnswer | null = null;
    const promise = hostInstance
      .open('ws', request({ timeoutMs: ASK_TIMEOUT_MIN_MS }))
      .then((answer) => {
        settled = answer;
        return answer;
      });
    mock.timers.tick(ASK_TIMEOUT_MIN_MS);
    const result = await promise;
    assert.equal(result.status, 'timeout');
    assert.equal(settled!.status, 'timeout');
    assert.equal(hostInstance.pendingOf('ws'), null);
  } finally {
    mock.timers.reset();
  }
});

test('disposeWorkspace：清理待答卡、跳过计数与 Turn State', async () => {
  const { host: hostInstance } = host();
  const pending = hostInstance.open('ws', request(), {
    turnId: 't1',
    scope: { skillId: 'skill-a' },
  });
  hostInstance.disposeWorkspace('ws');
  assert.equal((await pending).status, 'cancelled');
  assert.equal(hostInstance.pendingOf('ws'), null);
  // Turn State 与跳过计数均已清空：同一 turnId 可再次提问（未被 turn-ask-limit 挡）。
  const again = hostInstance.open('ws', request(), {
    turnId: 't1',
    scope: { skillId: 'skill-a' },
  });
  const card = hostInstance.pendingOf('ws')!;
  hostInstance.answer('ws', { id: card.id, status: 'answered', answers: [] });
  assert.equal((await again).status, 'answered');
});

test('运行事件：只记事件名、技能 id、原因与耗时，不记题干答案', async () => {
  const events: Array<{
    event: string;
    skillId?: string;
    reason?: string;
    waitMs?: number;
  }> = [];
  const hostInstance = new AskHost({
    onChange: () => {},
    onEvent: (input) => events.push(input),
  });

  // 打开 → skipped（计数进 skillId 分桶）。
  const first = hostInstance.open('ws', request(), {
    turnId: 't1',
    scope: { skillId: 'demo' },
  });
  const card = hostInstance.pendingOf('ws')!;
  hostInstance.answer('ws', { id: card.id, status: 'skipped', answers: [] });
  await first;

  // Turn 限制拒绝 → rejected(turn-ask-limit)。
  await assert.rejects(
    hostInstance.open('ws', request(), {
      turnId: 't1',
      scope: { skillId: 'demo' },
    }),
    (error) => reasonOf(error) === 'turn-ask-limit',
  );

  // 校验失败 → rejected(invalid)，不创建待答卡。
  await assert.rejects(
    hostInstance.open(
      'ws',
      { ...request(), timeoutMs: 0 },
      {
        scope: { skillId: 'demo' },
      },
    ),
    (error) => reasonOf(error) === 'invalid',
  );

  assert.deepEqual(
    events.map((entry) => entry.event),
    ['opened', 'skipped', 'rejected', 'rejected'],
  );
  assert.equal(events[0]?.skillId, 'demo');
  assert.equal(events[1]?.skillId, 'demo');
  assert.equal(events[2]?.reason, 'turn-ask-limit');
  assert.equal(events[3]?.reason, 'invalid');
  assert.equal(typeof events[1]?.waitMs, 'number');
  assert.equal(
    JSON.stringify(events).includes('分析范围'),
    false,
    '指标不得包含题干等业务内容',
  );
});
