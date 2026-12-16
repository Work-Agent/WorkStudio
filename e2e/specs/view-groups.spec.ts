import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';
import { openSettings, viewList } from '../support/commands.ts';

test('同一插件在标签栏和收起的侧栏分组，列表选择和关闭只影响目标页面', async () => {
  const root = mkdtempSync(join(tmpdir(), 'titan-groups-'));
  const path = join(root, '资料');
  const dir = join(root, 'workspaces', 'group-test');
  mkdirSync(path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({ name: '资料', path }),
  );
  writeFileSync(
    join(root, 'windows.json'),
    JSON.stringify({ workspaceId: 'group-test' }),
  );
  const fixture = await launchApp(root);
  try {
    const shell = await shellWindow(fixture.app);
    const overlay = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/overlay$/,
    );
    const tabs = shell.getByTestId('doc-tabs');
    const menu = overlay.getByTestId('view-group-menu');
    const tab = tabs.locator('[data-plugin-group="text-editor"]');
    const rail = shell
      .getByTestId('open-view-rail')
      .locator('[data-plugin-group="text-editor"]');
    const active = async () =>
      (await viewList(shell)).filter((v) => v.active).map((v) => v.title);
    const open = async (title: string) => {
      const file = join(path, title);
      writeFileSync(file, title);
      const ref = pathToFileURL(file).href;
      await shell.evaluate(
        async ({ title, ref }) => {
          const b = window.workStudio;
          const result = await b.command(
            'workspace',
            b.workspaceId + '/resources',
            'action',
            {
              action: 'open',
              node: { key: ref, type: 'file', title, meta: { ref } },
            },
          );
          if (!result.ok) throw new Error(result.error.message);
        },
        { title, ref },
      );
    };
    await expect(tabs.locator('[data-tab="welcome"]')).toBeVisible();
    await open('甲.txt');
    await expect(tabs).toContainText('甲.txt');
    await openSettings(shell, 'appearance');
    await open('乙.txt');
    await open('丙.txt');
    await expect(tab).toHaveCount(1);
    await expect(tab).toContainText('丙.txt');
    await expect(tab).toContainText('3');
    await expect(tabs.locator('[data-tab]')).toHaveCount(3);
    await shell.getByTestId('sidebar-toggle').click();
    await expect(rail).toHaveText('3');
    await rail.click();
    await expect(menu).toBeVisible();
    await expect(menu.locator('[aria-current="page"]')).toHaveText('丙.txt');
    await expect.poll(active).toEqual(['丙.txt']);
    await menu.getByRole('button', { name: '固定乙.txt' }).click();
    await expect(
      menu.getByRole('button', { name: '取消固定乙.txt' }),
    ).toHaveCount(1);
    await expect.poll(active).toEqual(['丙.txt']);
    await menu.getByRole('button', { name: '取消固定乙.txt' }).click();
    await menu.getByRole('button', { name: '关闭乙.txt' }).click();
    await expect(rail).toHaveText('2');
    await expect.poll(active).toEqual(['丙.txt']);
    await menu.getByRole('button', { name: '甲.txt', exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect.poll(active).toEqual(['甲.txt']);
    await tab.click();
    await expect(menu.locator('[aria-current="page"]')).toHaveText('甲.txt');
    await overlay.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await tab.click();
    await expect(menu).toBeVisible();
    await shell.evaluate(async () => {
      const w = window.workStudio;
      await w.command('shell', w.workspaceId + '/dialogs', 'open', {
        id: 'menu-test',
        dialogType: 'confirm',
        title: '中断页面列表',
      });
    });
    await expect(overlay.getByText('中断页面列表')).toBeVisible();
    await expect(menu).toHaveCount(0);
    await overlay.getByRole('button', { name: '取消', exact: true }).click();
    await expect(overlay.getByText('中断页面列表')).toHaveCount(0);
    await expect(menu).toHaveCount(0);
    await expect.poll(active).toEqual(['甲.txt']);
    await tab.click();
    await menu.getByRole('button', { name: '关闭甲.txt' }).click();
    await expect(menu).toHaveCount(0);
    await expect(tab).toHaveCount(0);
    await expect(rail).toHaveCount(0);
    await expect.poll(active).toEqual(['丙.txt']);
    await expect(tabs.locator('[data-tab]').nth(1)).toHaveText('丙.txt');
    await tabs.getByText('我的工作').click();
    await tabs.getByText('丙.txt').click();
    await expect.poll(active).toEqual(['丙.txt']);
    // 将两个文件作为整体拖到最后，关闭另一标签右侧时组内两页同时离开。
    await open('丁.txt');
    const settings = tabs.locator('[data-tab]').last();
    await tab.dragTo(settings);
    await expect(tabs.locator('[data-tab]').last()).toHaveAttribute(
      'data-plugin-group',
      'text-editor',
    );
    const anchor = await tabs
      .locator('[data-tab]')
      .nth(1)
      .getAttribute('data-tab');
    await shell.evaluate(async (id) => {
      const w = window.workStudio;
      await w.command('shell', w.workspaceId + '/views', 'closeRight', {
        id,
        reason: 'user',
      });
    }, anchor);
    await expect(tabs.locator('[data-tab]')).toHaveCount(2);
    await expect
      .poll(async () =>
        (await viewList(shell))
          .map((v) => v.title)
          .filter((t) => t.endsWith('.txt')),
      )
      .toEqual([]);
  } finally {
    await closeApp(fixture, true, true);
  }
});
