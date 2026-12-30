import { expect, test } from '@playwright/test';
import { closeApp, launchApp, shellWindow } from '../support/fixtures.ts';

/**
 * macOS 关掉最后一个窗口后进程按惯例驻留，再次激活应用必须把工作区窗口找回来；
 * Windows / Linux 关窗后收进托盘，窗口实例仍在，不存在这条重开路径。
 */
test('关掉最后一个窗口后再次激活会重开工作区窗口', async () => {
  test.skip(process.platform !== 'darwin', '仅 macOS 关窗后驻留');
  const fixture = await launchApp();
  try {
    const shell = await shellWindow(fixture.app);
    await expect(shell.getByTestId('workspace-select')).toBeVisible();

    // 关窗与 Dock 激活都在主进程内触发。evaluate 立即返回，不能跨关窗等待：
    // 最后一个窗口关闭时 Playwright 的执行上下文会一起销毁。
    const reopenedPage = fixture.app.waitForEvent('window');
    await fixture.app.evaluate(({ BrowserWindow, app }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) return;
      window.once('closed', () => {
        setTimeout(() => app.emit('activate'), 100);
      });
      setTimeout(() => window.close(), 100);
    });
    await reopenedPage;
    await expect
      .poll(() =>
        fixture.app.evaluate(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
        ),
      )
      .toBe(1);
    const reopened = await shellWindow(fixture.app);
    await expect(reopened.getByTestId('workspace-select')).toBeVisible();
  } finally {
    await closeApp(fixture, true, true);
  }
});

test('最小化恢复后原生视图保持非零尺寸', async () => {
  test.skip(process.platform !== 'win32', 'Windows 最小化才会清空子视图尺寸');
  const fixture = await launchApp();
  try {
    const shell = await shellWindow(fixture.app);
    await expect(shell.getByTestId('workspace-select')).toBeVisible();
    const shellBounds = () =>
      fixture.app.evaluate(({ BrowserWindow, WebContentsView }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const views = win.contentView.children
          .flatMap((child) => child.children)
          .filter(
            (view): view is Electron.WebContentsView =>
              view instanceof WebContentsView,
          );
        return (
          views
            .find((view) => view.webContents.getURL() === 'work://studio/shell')
            ?.getBounds() ?? null
        );
      });
    expect((await shellBounds())?.width).toBeGreaterThan(0);
    await fixture.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.minimize(),
    );
    await expect
      .poll(() =>
        fixture.app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]!.isMinimized(),
        ),
      )
      .toBe(true);
    await fixture.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.restore(),
    );
    await expect
      .poll(async () => (await shellBounds())?.width ?? 0)
      .toBeGreaterThan(0);
  } finally {
    await closeApp(fixture, true, true);
  }
});

test('缩放只作用于内容视图，可从菜单恢复到 100%', async () => {
  const fixture = await launchApp();
  try {
    const shell = await shellWindow(fixture.app);
    await expect(shell.getByTestId('workspace-select')).toBeVisible();
    const zoomOf = () =>
      fixture.app.evaluate(({ BrowserWindow, WebContentsView }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const views = win.contentView.children
          .flatMap((child) => child.children)
          .filter(
            (view): view is Electron.WebContentsView =>
              view instanceof WebContentsView,
          );
        return Object.fromEntries(
          views.map((view) => [
            view.webContents.getURL(),
            view.webContents.getZoomFactor(),
          ]),
        );
      });
    await shell.evaluate(() =>
      window.workStudio.command('shell', 'appearance', 'set', { zoom: 1.25 }),
    );
    await expect
      .poll(async () => (await zoomOf())['work://studio/shell'])
      .toBe(1);
    expect((await zoomOf())['work://studio/assistant']).toBe(1.25);
    await fixture.app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()
        ?.items.flatMap((menu) => menu.submenu?.items ?? [])
        .find((entry) => entry.label === '实际大小');
      item?.click();
    });
    await expect
      .poll(async () => (await zoomOf())['work://studio/assistant'])
      .toBe(1);
    expect((await zoomOf())['work://studio/shell']).toBe(1);
  } finally {
    await closeApp(fixture, true, true);
  }
});
