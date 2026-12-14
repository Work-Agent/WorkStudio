import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';
import { openBrowser } from '../support/commands.ts';

test('助手居中，文档标签与网页地址栏使用相应的原生视图布局', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'titan-workbench-layout-'));
  const workspace = join(dataDir, '验收 工作区');
  const file = join(workspace, '设备 验收记录.txt');
  mkdirSync(workspace);
  writeFileSync(file, '本地验收资料');
  const id = 'layout-fixture';
  const metadata = join(dataDir, 'workspaces', id);
  mkdirSync(metadata, { recursive: true });
  writeFileSync(
    join(metadata, 'workspace.json'),
    JSON.stringify({ name: '验收 工作区', path: workspace }),
  );
  writeFileSync(
    join(dataDir, 'windows.json'),
    JSON.stringify({ workspaceId: id }),
  );

  let finishSlowPage: (() => void) | undefined;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/slow') {
      finishSlowPage = () => response.end('<h1>Slow</h1>');
      return;
    }
    response.end('<title>浏览验收资料</title><h1>浏览验收资料</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('本地浏览页未启动');
  const url = `http://127.0.0.1:${address.port}/`;
  const fixture = await launchApp(dataDir);
  try {
    const shell = await shellWindow(fixture.app);
    const assistant = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/assistant$/,
    );
    const query = shell.getByTestId('workspace-search-input');
    await expect(shell.getByTestId('search-mode-content')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(query).toHaveAttribute('placeholder', '搜索文件正文');
    await expect(assistant.getByTestId('assistant-close')).toHaveCount(0);

    const home = await windowByUrl(fixture.app, /^work:\/\/studio\/welcome$/);
    await expect(home.getByTestId('home-greeting')).toHaveText(
      /^(凌晨|上午|中午|下午|晚上)好$/,
    );
    await expect(home.getByTestId('welcome-open-models')).toBeVisible();
    await expect(
      home.getByRole('button', { name: /设备 验收记录.txt/ }),
    ).toBeVisible();
    await home.getByRole('button', { name: /设备 验收记录.txt/ }).click();
    const tab = shell
      .getByTestId('doc-tabs')
      .getByText('设备 验收记录.txt', { exact: true });
    await expect(tab).toBeVisible();
    await expect(shell.getByTestId('resource-url-bar')).toHaveCount(0);
    await expect(
      shell
        .getByTestId('resource-tab-actions')
        .getByRole('button', { name: '重新加载' }),
    ).toBeVisible();
    const assistantBounds = async () =>
      fixture.app.evaluate(({ BrowserWindow, WebContentsView }) => {
        const workspace = BrowserWindow.getAllWindows().find((window) =>
          window.isVisible(),
        )?.contentView.children[0];
        return workspace?.children
          .find(
            (view) =>
              view instanceof WebContentsView &&
              view.webContents.getURL() === 'work://studio/assistant',
          )
          ?.getBounds();
      });
    const resourceTabs = shell.locator('.shell-tabbar');
    const sidebar = await shell.getByTestId('sidebar').boundingBox();
    expect(sidebar).not.toBeNull();
    await expect
      .poll(async () => (await assistantBounds())?.x)
      .toBe(sidebar!.x + sidebar!.width);
    const center = await assistantBounds();
    const right = await resourceTabs.boundingBox();
    expect(right?.x).toBe(center!.x + center!.width);
    expect(center?.width).toBeLessThan(right!.width);
    const mode = (name: string) => shell.getByTestId('layout-' + name);
    await expect(mode('business')).toHaveAttribute('aria-pressed', 'true');
    await mode('assistant').click();
    await expect
      .poll(async () => (await assistantBounds())?.width)
      .toBeGreaterThan(center!.width);
    await mode('focus').click();
    await expect
      .poll(async () => (await resourceTabs.boundingBox())?.x)
      .toBe(center!.x);
    await mode('business').click();
    await expect.poll(() => resourceTabs.boundingBox()).toEqual(right);
    await expect(tab).toBeVisible();
    await shell.getByRole('button', { name: 'AI 引用' }).click();
    await expect(
      assistant.getByText('设备 验收记录.txt', { exact: true }),
    ).toBeVisible();
    expect(right?.y).toBe(50);

    await openBrowser(shell, url);
    await expect(shell.getByTestId('resource-url-bar')).toContainText(url);
    await expect(
      shell.getByRole('button', { name: '后退', exact: true }),
    ).toBeVisible();
    await expect.poll(() => resourceTabs.boundingBox()).toEqual(right);
    await expect
      .poll(
        async () =>
          (await shell.locator('.shell-resource-toolbar').boundingBox())?.y,
      )
      .toBe(right!.y + right!.height);
    await tab.click();
    await expect(shell.getByTestId('resource-url-bar')).toHaveCount(0);
    await expect
      .poll(async () => (await resourceTabs.boundingBox())?.y)
      .toBe(50);
    await expect(shell.getByTestId('resource-tab-actions')).toBeVisible();

    const nativeView = async (url: string) =>
      fixture.app.evaluate(({ BrowserWindow, WebContentsView }, url) => {
        const window = BrowserWindow.getAllWindows().find((window) =>
          window.isVisible(),
        );
        const view = window?.contentView.children[0]?.children.find(
          (view) =>
            view instanceof WebContentsView &&
            view.webContents.getURL() === url,
        );
        return view
          ? { bounds: view.getBounds(), visible: view.getVisible() }
          : null;
      }, url);
    // 较早打开的网页迟到，已切回的文档必须保持可见。
    const slowUrl = url + 'slow';
    await openBrowser(shell, slowUrl);
    await expect(shell.getByText('正在打开…', { exact: true })).toBeVisible();
    await expect.poll(() => Boolean(finishSlowPage)).toBe(true);
    await tab.click();
    await expect(shell.getByTestId('resource-url-bar')).toHaveCount(0);
    finishSlowPage?.();
    await expect
      .poll(async () => (await nativeView(slowUrl))?.visible)
      .toBe(false);
    const documentPage = await windowByUrl(
      fixture.app,
      /^plugin:\/\/text-editor\/content/,
    );
    await expect
      .poll(async () => (await nativeView(documentPage.url()))?.visible)
      .toBe(true);
    await expect.poll(() => resourceTabs.boundingBox()).toEqual(right);
    const assistantUrl = assistant.url();
    const currentAssistant = await nativeView(assistantUrl);
    await shell.getByTestId('global-plugins').click();
    const manager = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/settings\/plugins$/,
    );
    await expect(manager.getByTestId('plugin-registry')).toBeVisible();
    await expect(shell.getByTestId('sidebar')).toBeHidden();
    await expect(query).toBeHidden();
    const nav = await shell.getByTestId('global-nav').boundingBox();
    await expect
      .poll(async () => (await nativeView(assistantUrl))?.visible)
      .toBe(false);
    expect((await nativeView(assistantUrl))?.bounds).toEqual(
      currentAssistant?.bounds,
    );
    await expect
      .poll(async () => (await nativeView(manager.url()))?.bounds.x)
      .toBe(nav!.width);
    expect((await nativeView(manager.url()))?.bounds.width).toBe(
      await shell.evaluate(
        (navWidth) => window.innerWidth - navWidth,
        nav!.width,
      ),
    );
    await shell.getByTestId('global-workbench').click();
    await expect(shell.getByTestId('sidebar')).toBeVisible();
    await expect.poll(() => nativeView(assistantUrl)).toEqual(currentAssistant);
    await expect.poll(() => resourceTabs.boundingBox()).toEqual(right);
    await expect(tab).toBeVisible();

    await shell.getByTestId('global-plugins').click();
    await manager.locator('[data-plugin-id="text-editor"]').first().click();
    await windowByUrl(fixture.app, /^plugin:\/\/text-editor\/settings/);
    await expect(shell.getByTestId('sidebar')).toBeVisible();
    await expect.poll(() => nativeView(assistantUrl)).toEqual(currentAssistant);
    await expect.poll(() => resourceTabs.boundingBox()).toEqual(right);
    await expect(shell.getByTestId('global-workbench')).toHaveAttribute(
      'aria-current',
      'page',
    );
    // 配置页和打开的文件属于同一个插件，通过分组返回原文档。
    await shell
      .getByTestId('doc-tabs')
      .locator('[data-plugin-group="text-editor"]')
      .click();
    const overlay = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/overlay$/,
    );
    await overlay
      .getByTestId('view-group-menu')
      .getByText('设备 验收记录.txt', { exact: true })
      .click();
    await expect(tab).toBeVisible();
    await expect.poll(() => resourceTabs.boundingBox()).toEqual(right);
    await expect(shell.getByTestId('resource-url-bar')).toHaveCount(0);
    await fixture.app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()
        ?.items.find((item) => item.label === '视图')
        ?.submenu?.items.find((item) => item.label === '搜索工作区');
      if (!item) throw new Error('找不到工作区搜索菜单');
      item.click();
    });
    await expect(query).toBeFocused();
    await expect(shell.getByTestId('sidebar-grep')).toBeVisible();
    await shell.getByTestId('search-mode-all').click();
    await query.fill('验收记录');
    await expect(
      shell.getByTestId('sidebar-search').getByText('设备 验收记录.txt'),
    ).toBeVisible();
    await query.press('Escape');
    await shell.getByTestId('workspace-home').click();
    await expect(shell.getByTestId('workspace-home')).toHaveAttribute(
      'aria-current',
      'page',
    );
    const dark = () =>
      home.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
    const initial = await dark();
    await shell.getByTestId('global-theme').click();
    await expect.poll(dark).toBe(!initial);
  } finally {
    await closeApp(fixture, true, true);
    server.close();
  }
});
