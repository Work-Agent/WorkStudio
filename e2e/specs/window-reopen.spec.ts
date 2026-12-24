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
