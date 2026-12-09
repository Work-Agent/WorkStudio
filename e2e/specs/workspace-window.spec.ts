import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { closeApp, launchApp, shellWindow } from '../support/fixtures.ts';

async function pageFor(
  app: ElectronApplication,
  url: string,
  workspaceId: string,
): Promise<Page> {
  let target: Page | undefined;
  await expect
    .poll(async () => {
      for (const page of app
        .windows()
        .filter((candidate) => candidate.url() === url)) {
        const id = await page.evaluate(() => window.workStudio?.workspaceId);
        if (id === workspaceId) {
          target = page;
          return true;
        }
      }
      return false;
    })
    .toBe(true);
  return target!;
}

test('工作区选择器在同一个原生窗口切换资料、助手和标签页', async () => {
  const data = mkdtempSync(join(tmpdir(), 'workstudio-workspace-window-'));
  const workspaces = ['A', 'B'].map((label) => {
    const name = `验收工作区 ${label}`;
    const path = join(data, 'fixtures', name);
    const id = createHash('sha1').update(path).digest('hex').slice(0, 12);
    const storage = join(data, 'workspaces', id);
    const document = `资料 ${label}.md`;
    mkdirSync(path, { recursive: true });
    mkdirSync(storage, { recursive: true });
    writeFileSync(join(path, document), `# ${name}\n`);
    writeFileSync(
      join(storage, 'workspace.json'),
      JSON.stringify({ name, path }),
    );
    return { id, name, document };
  });
  const first = workspaces[0]!;
  const second = workspaces[1]!;
  writeFileSync(
    join(data, 'windows.json'),
    JSON.stringify({ workspaceId: first.id }),
  );

  const fixture = await launchApp(data);
  try {
    await fixture.app.evaluate(({ Menu }) => {
      const popup = Menu.prototype.popup;
      // 让同一个原生菜单回调选择另一项，Playwright 只点击真实的工作区按钮。
      Menu.prototype.popup = function (options) {
        const item = this.items.find(
          (entry) => entry.enabled && entry.label.startsWith('验收工作区'),
        );
        if (!item) return popup.call(this, options);
        Reflect.apply(item.click, item, []);
      };
    });
    const firstShell = await shellWindow(fixture.app);
    const nativeWorkbench = () =>
      fixture.app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
        const windows = BrowserWindow.getAllWindows();
        const content = windows[0]?.contentView.children.at(-1);
        const pages =
          content?.children.filter(
            (view): view is Electron.WebContentsView =>
              view instanceof WebContentsView &&
              !view.webContents.isDestroyed(),
          ) ?? [];
        const assistant = pages.find(
          (page) => page.webContents.getURL() === 'work://studio/assistant',
        );
        return {
          ids: windows.map((window) => window.id),
          assistantWorkspace: assistant
            ? await assistant.webContents.executeJavaScript(
                'window.workStudio?.workspaceId',
              )
            : null,
        };
      });
    const { ids: originalWindowIds } = await nativeWorkbench();
    expect(originalWindowIds).toHaveLength(1);
    await expect.poll(nativeWorkbench).toEqual({
      ids: originalWindowIds,
      assistantWorkspace: first.id,
    });

    const showDocuments = async (page: Page, document: string) => {
      const group = page
        .getByTestId('sidebar-tree-group')
        .filter({ hasText: '本地文档' });
      await expect(group).toBeVisible();
      const collapsed = await group.locator('..').getAttribute('aria-expanded');
      if (collapsed === 'false') await group.click();
      const item = page
        .getByTestId('sidebar-tree-item')
        .filter({ hasText: document });
      await expect(item).toBeVisible();
      return item;
    };
    const assistantSession = async (workspaceId: string) => {
      const page = await pageFor(
        fixture.app,
        'work://studio/assistant',
        workspaceId,
      );
      let file: string | null = null;
      await expect
        .poll(async () => {
          file = await page.evaluate(async () => {
            const id = window.workStudio.workspaceId;
            const result = (await window.workStudio.subscribe(
              'agent',
              `${id}/sessions`,
            )) as {
              workspaceId: string;
              current?: { sessionFile?: string | null };
            } | null;
            return result?.workspaceId === id
              ? (result?.current?.sessionFile ?? null)
              : null;
          });
          return file !== null;
        })
        .toBe(true);
      return file;
    };

    await expect(firstShell.getByTestId('workspace-name')).toHaveText(
      first.name,
    );
    const firstSession = await assistantSession(first.id);
    const firstDocument = await showDocuments(firstShell, first.document);
    await firstDocument.click();
    await expect(firstShell.getByTestId('doc-tabs')).toContainText(
      first.document,
    );

    await firstShell.getByTestId('workspace-select').click();
    const secondShell = await pageFor(
      fixture.app,
      'work://studio/shell',
      second.id,
    );
    await expect(secondShell.getByTestId('workspace-name')).toHaveText(
      second.name,
    );
    await expect.poll(nativeWorkbench).toEqual({
      ids: originalWindowIds,
      assistantWorkspace: second.id,
    });
    const secondDocument = await showDocuments(secondShell, second.document);
    await expect(secondShell.getByTestId('sidebar')).not.toContainText(
      first.document,
    );
    expect(await assistantSession(second.id)).not.toEqual(firstSession);
    await expect(secondShell.getByTestId('doc-tabs')).not.toContainText(
      first.document,
    );
    await secondDocument.click();
    await expect(secondShell.getByTestId('doc-tabs')).toContainText(
      second.document,
    );

    await secondShell.getByTestId('workspace-select').click();
    await expect
      .poll(() =>
        firstShell.evaluate(async () => {
          const value = (await window.workStudio.subscribe(
            'shell',
            'windows',
          )) as { active?: string };
          return value.active;
        }),
      )
      .toBe(first.id);
    await expect.poll(nativeWorkbench).toEqual({
      ids: originalWindowIds,
      assistantWorkspace: first.id,
    });
    await expect(firstShell.getByTestId('doc-tabs')).toContainText(
      first.document,
    );
    expect(await assistantSession(first.id)).toEqual(firstSession);
  } finally {
    await closeApp(fixture, true, true);
  }
});
