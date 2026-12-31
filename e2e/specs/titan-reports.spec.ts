import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import {
  TitanReports,
  diagnosticFrames,
} from '../../src/main/domains/agent/reports.ts';

test('企业登录后默认统计，按账号补传，只发送已知插件和程序坐标', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'titan-metrics-'));
  const sent: { auth: string; type: string; body: string }[] = [];
  let offline = true;
  const reports = new TitanReports(
    dir,
    '0.6.27',
    () =>
      ['docx', 'secret-plugin'].map((id) => ({
        id,
        label: 'customer.txt',
        stage: 'ready',
        version: '1.0.0',
        builtin: true,
        hasConfig: false,
      })),
    async (url, init) => {
      expect(init?.redirect).toBe('error');
      sent.push({
        auth: new Headers(init?.headers).get('Authorization')!,
        type: String(url).split('/').at(-2)!,
        body: String(init?.body),
      });
      if (offline) throw Error('network');
      return Response.json({ success: true });
    },
  );
  try {
    reports.connect('');
    reports.count('messages');
    expect(sent).toHaveLength(0);
    reports.connect('test-key-A');
    expect(reports.active).toBe(true);
    await expect.poll(() => reports.view.status).toContain('重试');
    reports.count('messages');
    reports.plugin('docx', 'tool', { command: 'read', failed: false }, 10);
    reports.plugin(
      'secret-plugin',
      'view',
      { command: 'view', failed: true, reason: 'exception' },
      10,
    );
    const error = new Error('secret.txt');
    error.stack =
      'Error: private\n at functionName (/private/home/main/index.js:25:7)\n at /private/file.js:2:5';
    expect(diagnosticFrames(error)).toEqual(['main:index.js:25:7']);
    reports.issue('agent_failed', '', error);
    reports.issue('agent_failed', '', error);
    const pluginError = new TypeError('secret.txt') as TypeError & {
      code?: string;
    };
    pluginError.code = 'EACCES';
    pluginError.stack =
      'TypeError: private\n at handler (/private/data/plugins/installed/xlsx/dist/engine.js:12:3)\n at functionName (/private/home/main/index.js:25:7)';
    expect(diagnosticFrames(pluginError)).toEqual([
      'plugin:engine.js:12:3',
      'main:index.js:25:7',
    ]);
    reports.plugin(
      'docx',
      'tool',
      {
        command: 'exportPdf',
        failed: true,
        reason: 'exception',
        error: pluginError,
      },
      20,
    );
    reports.issue('tool_failed', '', undefined, { command: 'bash' });
    offline = false;
    reports.connect('test-key-B');
    expect(reports.active).toBe(true);
    await expect.poll(() => reports.view.status).toBe('已同步');
    expect(sent.filter((x) => x.auth.endsWith('B')).map((x) => x.type)).toEqual(
      ['devices', 'errors'],
    );
    expect(
      sent
        .filter((x) => x.auth.endsWith('B'))
        .some((x) => x.body.includes('agent_failed')),
    ).toBe(false);
    reports.connect('test-key-A');
    await expect.poll(() => sent.some((x) => x.type === 'plugins')).toBe(true);
    expect(
      JSON.parse(sent.find((x) => x.type === 'usage')!.body).messages,
    ).toBe(1);
    expect(
      JSON.parse(
        sent.find((x) => x.type === 'errors' && x.auth.endsWith('A'))!.body,
      ).find((event: { code: string }) => event.code === 'agent_failed'),
    ).toMatchObject({
      count: 2,
      errorType: 'Error',
      frames: ['main:index.js:25:7'],
    });
    expect(
      JSON.parse(
        sent.find((x) => x.type === 'errors' && x.auth.endsWith('A'))!.body,
      ).find((event: { code: string }) => event.code === 'plugin_command'),
    ).toMatchObject({
      count: 1,
      reason: 'exception',
      command: 'exportPdf',
      errorType: 'TypeError',
      errorCode: 'EACCES',
      frames: ['plugin:engine.js:12:3', 'main:index.js:25:7'],
    });
    expect(
      JSON.parse(
        sent.find((x) => x.type === 'errors' && x.auth.endsWith('A'))!.body,
      ).find((event: { code: string }) => event.code === 'tool_failed'),
    ).toMatchObject({ count: 1, command: 'bash' });
    expect(
      JSON.parse(sent.find((x) => x.type === 'plugins')!.body),
    ).toMatchObject([{ plugin: 'docx', agentCalls: 2 }]);
    const stored = join(dir, 'titan-reports');
    for (const value of [
      ...sent.map((x) => x.body),
      ...readdirSync(stored).map((x) => readFileSync(join(stored, x), 'utf8')),
    ])
      expect(value).not.toMatch(
        /secret|private|customer|functionName|test-key/,
      );
    const before = sent.length;
    const device = reports.account;
    reports.disconnect();
    expect(reports.active).toBe(false);
    reports.count('messages');
    reports.issue('renderer_crash');
    expect(sent).toHaveLength(before);
    reports.connect('test-key-A');
    expect(reports.active).toBe(true);
    expect(reports.account).toBe(device);
    await expect.poll(() => reports.view.status).toBe('已同步');
    expect(sent.filter((x) => x.type === 'usage')).toHaveLength(1);
    expect(
      sent.slice(before).some((x) => x.body.includes('renderer_crash')),
    ).toBe(false);
  } finally {
    reports.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
