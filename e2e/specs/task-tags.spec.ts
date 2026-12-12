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
import { expect, test, type Page } from '@playwright/test';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';

const friday = new Date(2026, 11, 11, 12);

async function setTags(
  shell: Page,
  overlay: Page,
  name: string,
  tags: string,
): Promise<void> {
  await shell.getByRole('button', { name, exact: true }).hover();
  await shell
    .getByRole('button', { name: `编辑 ${name} 的标签`, exact: true })
    .click();
  await expect(
    overlay.getByText('编辑任务标签', { exact: true }),
  ).toBeVisible();
  const input = overlay.getByRole('textbox');
  await input.fill(tags);
  await input.press('Enter');
  await expect(input).toHaveCount(0);
}

test('左栏按任务数自动分组，任务搜索和自定义标签可继续使用', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'titan-task-tags-'));
  const workspace = join(directory, '验收工作区');
  const workspaceData = join(directory, 'workspaces', 'fixtures');
  const sessions = join(workspaceData, 'sessions');
  mkdirSync(workspace);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(workspaceData, 'workspace.json'),
    JSON.stringify({
      path: workspace,
      name: '验收工作区',
      createdAt: 1,
      lastOpenedAt: 2,
    }),
  );
  const examples = [
    ['扫描验收单核对', 11, 10],
    ['汇总报价', 11, 9],
    ['供应商归档', 10, 13],
    ['核对合同', 9, 13],
    ['发布准备', 7, 14],
    ['早期验收记录', 4, 13],
  ] as const;
  for (const [name, day, hour] of examples) {
    const time = new Date(2026, 11, day, hour);
    const session = SessionManager.create(workspace, sessions);
    session.appendSessionInfo(name);
    session.appendMessage({
      role: 'user',
      content: name,
      timestamp: time.getTime(),
    });
    const file = session.getSessionFile()!;
    const [header, ...entries] = readFileSync(file, 'utf8').split('\n');
    writeFileSync(
      file,
      [
        JSON.stringify({
          ...JSON.parse(header!),
          timestamp: time.toISOString(),
        }),
        ...entries,
      ].join('\n'),
    );
  }

  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    fixture = await launchApp(directory);
    let shell = await shellWindow(fixture.app);
    await shell.addInitScript((time) => {
      window.Date = new Proxy(Date, {
        construct: (target, args, newTarget) =>
          Reflect.construct(target, args.length ? args : [time], newTarget),
      });
    }, friday.getTime());
    await shell.reload();
    const recent = shell.getByRole('region', { name: 'AI 任务', exact: true });
    await expect(recent.getByTestId('workspace-task')).toHaveCount(2);
    const earlierGroup = recent.getByRole('button', {
      name: '更早 1',
      exact: true,
    });
    await expect(earlierGroup).toHaveAttribute('aria-expanded', 'false');
    await earlierGroup.click();
    await expect(
      recent.getByRole('button', { name: '早期验收记录', exact: true }),
    ).toBeVisible();

    await shell.getByTestId('search-mode-tasks').click();
    const today = shell.getByRole('region', { name: '今天', exact: true });
    const week = shell.getByRole('region', { name: '本周', exact: true });
    const earlier = shell.getByRole('region', { name: '更早', exact: true });
    await expect(today.getByTestId('workspace-task')).toHaveCount(2);
    await expect(week.getByTestId('workspace-task')).toHaveCount(3);
    await expect(earlier.getByTestId('workspace-task')).toHaveCount(1);
    let overlay = await windowByUrl(fixture.app, /^work:\/\/studio\/overlay$/);
    await setTags(shell, overlay, '扫描验收单核对', '验收、供应商、验收');
    await setTags(shell, overlay, '早期验收记录', '验收');
    let filter = shell.getByRole('combobox', { name: '按标签筛选' });
    await expect(
      filter.getByRole('option', { name: '验收', exact: true }),
    ).toHaveCount(1);
    await filter.selectOption({ label: '验收' });
    await expect(today.getByTestId('workspace-task')).toHaveText([
      '扫描验收单核对验收供应商',
    ]);
    await expect(week).toHaveCount(0);
    await expect(earlier.getByTestId('workspace-task')).toHaveCount(1);
    const search = shell.getByRole('searchbox', { name: '搜索任务标题' });
    await search.fill('汇总报价');
    await expect(
      shell.getByText('没有匹配的任务', { exact: true }),
    ).toBeVisible();
    await search.fill('早期');
    await expect(
      shell.getByTestId('sidebar-search').getByTestId('workspace-task'),
    ).toHaveCount(1);

    await closeApp(fixture, false, true);
    fixture = undefined;
    fixture = await launchApp(directory);
    shell = await shellWindow(fixture.app);
    await shell.getByTestId('search-mode-tasks').click();
    filter = shell.getByRole('combobox', { name: '按标签筛选' });
    await filter.selectOption({ label: '验收' });
    await expect(
      shell.getByTestId('sidebar-search').getByTestId('workspace-task'),
    ).toHaveCount(2);
    overlay = await windowByUrl(fixture.app, /^work:\/\/studio\/overlay$/);
    await setTags(shell, overlay, '早期验收记录', '');
    await expect(
      shell.getByTestId('sidebar-search').getByTestId('workspace-task'),
    ).toHaveCount(1);
    await setTags(shell, overlay, '扫描验收单核对', '供应商');
    await expect(filter).toHaveValue('');
    await expect(
      filter.getByRole('option', { name: '验收', exact: true }),
    ).toHaveCount(0);
    await expect(
      shell.getByTestId('sidebar-search').getByTestId('workspace-task'),
    ).toHaveCount(6);
  } finally {
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(directory, { recursive: true, force: true });
  }
});
