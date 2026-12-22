import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, test } from '@playwright/test';
import { openSettings } from '../support/commands.ts';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';

type ExportTestGlobals = typeof globalThis & {
  workStudioExportTest?: { defaultPath: string };
};

test('设置页会话列表可原样导出会话 JSONL', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'titan-session-export-'));
  const workspace = join(directory, '验收工作区');
  const workspaceData = join(directory, 'workspaces', 'fixtures');
  const sessions = join(workspaceData, 'sessions');
  const exportDir = join(directory, '导出');
  mkdirSync(workspace);
  mkdirSync(sessions, { recursive: true });
  mkdirSync(exportDir);
  writeFileSync(
    join(workspaceData, 'workspace.json'),
    JSON.stringify({
      path: workspace,
      name: '验收工作区',
      createdAt: 1,
      lastOpenedAt: 2,
    }),
  );
  const session = SessionManager.create(workspace, sessions);
  session.appendSessionInfo('导出测试会话');
  session.appendMessage({
    role: 'user',
    content: '导出这条会话',
    timestamp: new Date(2026, 11, 12, 10).getTime(),
  });
  const sourceFile = session.getSessionFile()!;
  const sourceBytes = readFileSync(sourceFile);
  const target = join(exportDir, '用户选择的.jsonl');

  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    fixture = await launchApp(directory);
    await fixture.app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async (options) => {
        (globalThis as ExportTestGlobals).workStudioExportTest = {
          defaultPath: String(
            (options as { defaultPath?: string } | undefined)?.defaultPath ??
              '',
          ),
        };
        return { canceled: false, filePath };
      }) as typeof dialog.showSaveDialog;
    }, target);
    const shell = await shellWindow(fixture.app);
    await openSettings(shell, 'sessions');
    const settings = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/settings/,
    );
    await expect(settings.getByText('导出测试会话').first()).toBeVisible();

    const alertPromise = settings
      .waitForEvent('dialog')
      .then(async (dialog) => {
        const message = dialog.message();
        await dialog.dismiss();
        return message;
      });
    await settings.getByRole('button', { name: '导出', exact: true }).click();
    expect(await alertPromise).toContain('已导出到：');
    expect(readFileSync(target).equals(sourceBytes)).toBe(true);

    const probe = await fixture.app.evaluate(
      () => (globalThis as ExportTestGlobals).workStudioExportTest,
    );
    expect(probe?.defaultPath.endsWith('.jsonl')).toBe(true);
    expect(probe?.defaultPath).toContain('导出测试会话');
  } finally {
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(directory, { recursive: true, force: true });
  }
});
