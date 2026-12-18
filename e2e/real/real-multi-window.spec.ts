import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { closeApp, launchApp, shellWindow } from '../support/fixtures.ts';
import {
  configuredModel,
  prepareDataDir,
  workStudioDataRoot,
} from './support.ts';

test('两个工作区窗口可以同时执行 agent 会话', async () => {
  const sourceRoot = workStudioDataRoot();
  test.skip(!configuredModel(sourceRoot), '本机没有配置可用的模型');
  const root = prepareDataDir(sourceRoot);
  const project = (name: string) => {
    const path = join(root, name);
    const id = createHash('sha1').update(path).digest('hex').slice(0, 12);
    mkdirSync(path);
    const dir = join(root, 'workspaces', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ name, path }));
    return { id, path };
  };
  const first = project('项目 A'),
    second = project('项目 B');
  writeFileSync(
    join(root, 'windows.json'),
    JSON.stringify({ workspaceId: first.id }),
  );
  const fixture = await launchApp(root);
  try {
    const shell = await shellWindow(fixture.app);
    const opened = await shell.evaluate(
      (path) =>
        window.workStudio.command('workspace', 'registry', 'open', {
          path,
          newWindow: true,
        }),
      second.path,
    );
    if (!opened.ok) throw new Error(opened.error.message);
    await expect
      .poll(() =>
        fixture.app.evaluate(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
        ),
      )
      .toBe(2);
    const assistant = async (id: string) => {
      let page: Page | undefined;
      await expect
        .poll(async () => {
          for (const candidate of fixture.app.windows()) {
            if (
              candidate.url() === 'work://studio/assistant' &&
              (await candidate.evaluate(
                () => window.workStudio?.workspaceId,
              )) === id
            ) {
              page = candidate;
              return true;
            }
          }
          return false;
        })
        .toBe(true);
      return page!;
    };
    const a = await assistant(first.id),
      b = await assistant(second.id);
    const send = async (page: Page, code: string) => {
      await page
        .locator('textarea')
        .fill(
          '去掉以下字符串中的空格，只输出处理后的字符串，不要解释。' + code,
        );
      await page
        .getByRole('button', { name: '发送（Enter）', exact: true })
        .click();
    };
    await Promise.all([send(a, 'MARK A 741'), send(b, 'MARK B 925')]);
    await Promise.all([
      expect(a.getByText('MARKA741', { exact: true })).toBeVisible(),
      expect(b.getByText('MARKB925', { exact: true })).toBeVisible(),
    ]);
    await expect(a.locator('body')).not.toContainText('MARKB925');
    await expect(b.locator('body')).not.toContainText('MARKA741');
  } finally {
    await closeApp(fixture, true, true);
    rmSync(root, { recursive: true, force: true });
  }
});
