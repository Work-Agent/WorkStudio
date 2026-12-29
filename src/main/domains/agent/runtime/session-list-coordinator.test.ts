import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionListCoordinator } from './session-list-coordinator.ts';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

test('A 等 B 期间 C 成为最新请求：A 必须返回 C 的结果', async () => {
  const coordinator = new SessionListCoordinator<number[]>(() => []);
  const a = deferred<number[]>();
  const b = deferred<number[]>();
  const c = deferred<number[]>();

  const requestA = coordinator.request('ws', () => a.promise);
  const waitA = coordinator.wait('ws', requestA);
  // B 取代 A：A 完成后应开始等 B。
  coordinator.request('ws', () => b.promise);
  a.resolve([1]);
  await flush();

  let settled = false;
  let result: number[] | undefined;
  void waitA.then((value) => {
    settled = true;
    result = value;
  });
  await flush();
  // 此时 A 正在等 B；C 在 B 完成前成为最新请求。
  coordinator.request('ws', () => c.promise);
  b.resolve([2]);
  await flush();
  // 旧实现只追一层：B 完成后会直接返回 B 的结果。
  assert.equal(settled, false, 'A 不应在 C 尚未完成时返回 B 的结果');

  c.resolve([3]);
  result = await waitA;
  assert.deepEqual(result, [3]);
});

test('最新请求失败时按既有语义回退为空结果，不返回旧请求结果', async () => {
  const coordinator = new SessionListCoordinator<number[]>(() => []);
  const a = deferred<number[]>();
  const b = deferred<number[]>();

  const requestA = coordinator.request('ws', () => a.promise);
  const waitA = coordinator.wait('ws', requestA);
  coordinator.request('ws', () => b.promise);
  a.resolve([1]);
  await flush();
  b.reject(new Error('boom'));
  assert.deepEqual(await waitA, []);
});

test('工作区注销后等待链终止，不会悬挂', async () => {
  const coordinator = new SessionListCoordinator<number[]>(() => []);
  const a = deferred<number[]>();
  const requestA = coordinator.request('ws', () => a.promise);
  const waitA = coordinator.wait('ws', requestA);
  coordinator.forget('ws');
  a.resolve([1]);
  assert.deepEqual(await waitA, [1]);
  assert.equal(coordinator.latestToken('ws'), undefined);
});

test('中间请求失败但最新请求仍在进行时，A 继续等待最新请求', async () => {
  const coordinator = new SessionListCoordinator<number[]>(() => []);
  const a = deferred<number[]>();
  const b = deferred<number[]>();
  const c = deferred<number[]>();

  const requestA = coordinator.request('ws', () => a.promise);
  const waitA = coordinator.wait('ws', requestA);
  coordinator.request('ws', () => b.promise);
  a.resolve([1]);
  await flush();
  // A 正在等 B；C 在 B 完成前成为最新请求。
  coordinator.request('ws', () => c.promise);
  b.reject(new Error('middle failed'));
  await flush();
  let settled = false;
  let result: number[] | undefined;
  void waitA.then((value) => {
    settled = true;
    result = value;
  });
  await flush();
  assert.equal(settled, false, '中间请求 B 失败不应让 A 返回空列表');
  c.resolve([3]);
  result = await waitA;
  assert.deepEqual(result, [3]);
});

test('forget 后重新登记工作区不复用 token（ABA 防护）', async () => {
  const coordinator = new SessionListCoordinator<number[]>(() => []);
  const a = deferred<number[]>();
  const b = deferred<number[]>();

  const requestA = coordinator.request('ws', () => a.promise);
  const waitA = coordinator.wait('ws', requestA);
  coordinator.forget('ws');
  assert.equal(coordinator.latestToken('ws'), undefined);
  // 重新登记后再发起请求：token 不能回到旧值。
  const requestB = coordinator.request('ws', () => b.promise);
  assert.notEqual(requestB.token, requestA.token);
  a.resolve([1]);
  await flush();
  let settled = false;
  void waitA.then(() => {
    settled = true;
  });
  await flush();
  assert.equal(settled, false, '旧请求应追到重新登记后的最新请求');
  b.resolve([2]);
  assert.deepEqual(await waitA, [2]);
  assert.equal(coordinator.latestToken('ws'), requestB.token);
  assert.notEqual(coordinator.latestToken('ws'), requestA.token);
});

test('token 递增且最新请求可追踪', async () => {
  const coordinator = new SessionListCoordinator<number[]>(() => []);
  const first = coordinator.request('ws', async () => [1]);
  assert.equal(coordinator.latestToken('ws'), first.token);
  const second = coordinator.request('ws', async () => [2]);
  assert.ok(second.token > first.token);
  assert.equal(coordinator.latestToken('ws'), second.token);
  assert.deepEqual(await coordinator.wait('ws', first), [2]);
  coordinator.clear();
  assert.equal(coordinator.latestToken('ws'), undefined);
  // clear 同样不回收 token：重新登记后不得复用旧代次。
  const third = coordinator.request('ws', async () => [3]);
  assert.ok(third.token > second.token);
});
