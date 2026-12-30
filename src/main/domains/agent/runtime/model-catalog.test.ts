import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { providerCatalog } from './model-catalog.ts';

test('供应商快照只投影白名单字段，不带凭证与配置原文', () => {
  const provider = {
    id: 'p',
    name: '供应商P',
    baseUrl: 'https://api.example.com',
    auth: { oauth: false, apiKey: true },
    // 故意附上凭证类字段：投影必须丢弃它们。
    apiKey: 'SECRET-API-KEY',
    accessToken: 'SECRET-TOKEN',
    getModels: () => [{ id: 'm1', name: 'M1', reasoning: false }],
  };
  const runtime = {
    getAvailableSnapshot: () => [],
    getProviders: () => [provider],
    getProviderAuthStatus: () => ({
      configured: true,
      source: 'stored',
      label: '已保存',
    }),
    isUsingOAuth: () => false,
  } as unknown as ModelRuntime;

  const list = providerCatalog(runtime, [], {
    p: { apiKey: 'SECRET-CONFIG', baseUrl: 'https://api.example.com' },
  });
  assert.equal(list.length, 1);
  const view = list[0]!;
  assert.deepEqual(Object.keys(view).sort(), [
    'authLabel',
    'authSource',
    'authType',
    'authTypes',
    'availableModelCount',
    'baseUrl',
    'builtin',
    'configured',
    'id',
    'modelCount',
    'name',
  ]);
  const serialized = JSON.stringify(list);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal('apiKey' in view, false);
});
