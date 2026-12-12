import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { closeApp, launchApp, shellWindow } from '../support/fixtures.ts';

function launchManualUpdateApp() {
  const directory = mkdtempSync(join(tmpdir(), 'workstudio-update-e2e-'));
  writeFileSync(
    join(directory, 'settings.json'),
    JSON.stringify({
      workspaceStudio: { updateMode: 'manual', updateSource: 'cos' },
    }),
  );
  return launchApp(directory);
}

type DirectUpdateProbe = { downloads: number; opened: number };
type DirectUpdateTestGlobals = typeof globalThis & {
  workStudioDirectUpdateTest: DirectUpdateProbe;
};

test('左栏一键更新保留当前页面并延后有未保存内容的安装', async () => {
  const fixture = await launchManualUpdateApp();
  try {
    await fixture.app.evaluate(({ app, session, shell }) => {
      const browserSession = session.defaultSession;
      const fetchOriginal = browserSession.fetch.bind(browserSession);
      const updateName = 'workstudio-update-test.bin';
      const sample = 'WorkStudio update test';
      let checks = 0;
      const probe: DirectUpdateProbe = { downloads: 0, opened: 0 };
      (globalThis as DirectUpdateTestGlobals).workStudioDirectUpdateTest =
        probe;
      browserSession.fetch = async (input, options) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (
          url.hostname ===
          'esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com'
        ) {
          if (url.pathname === '/data/latest.json') {
            checks += 1;
            if (checks === 2) return new Response(null, { status: 503 });
            const version =
              checks === 1
                ? app.getVersion()
                : checks === 3
                  ? '99.0.0'
                  : '99.0.1';
            return Response.json({
              version,
              tag: 'v' + version,
              assets: {
                [process.platform + '-' + process.arch]: {
                  name: updateName,
                  size: sample.length,
                },
              },
            });
          }
          if (url.pathname.endsWith('/' + updateName)) {
            probe.downloads += 1;
            return new Response(sample);
          }
        }
        return fetchOriginal(input, options);
      };
      const openOriginal = shell.openPath.bind(shell);
      shell.openPath = async (path) => {
        if (
          path.endsWith('/' + updateName) ||
          path.endsWith('\\' + updateName)
        ) {
          probe.opened += 1;
          return '';
        }
        return openOriginal(path);
      };
    });

    const workbench = await shellWindow(fixture.app);
    const updates = workbench.getByTestId('global-updates');
    const probe = () =>
      fixture.app.evaluate(
        () =>
          (globalThis as DirectUpdateTestGlobals).workStudioDirectUpdateTest,
      );
    await expect(updates).toHaveText('更新');
    await expect(updates).toHaveAttribute('data-update-pending', 'false');
    await updates.click();
    await expect(updates).toHaveAttribute('title', '当前已是最新版本');
    await expect(updates).toHaveAttribute('data-update-pending', 'false');
    expect(await probe()).toEqual({ downloads: 0, opened: 0 });
    await expect(workbench.getByTestId('toast-host')).toHaveCount(0);

    await updates.click();
    await expect(workbench.getByTestId('toast-host')).toContainText(
      '镜像 HTTP 503',
    );
    await expect(updates).toHaveAttribute('data-update-pending', 'false');
    expect(await probe()).toEqual({ downloads: 0, opened: 0 });

    await updates.click();
    await expect.poll(probe).toEqual({ downloads: 1, opened: 1 });
    await expect(updates).toHaveAttribute('title', 'v99.0.0 打开安装包');

    const markDirty = async (dirty: boolean) => {
      const result = await workbench.evaluate(
        (dirty) =>
          window.workStudio.command(
            'shell',
            `${window.workStudio.workspaceId}/view/welcome`,
            'dirty',
            { dirty },
          ),
        dirty,
      );
      expect(result.ok).toBe(true);
    };
    const check = await workbench.evaluate(() =>
      window.workStudio.command('settings', 'updates', 'check'),
    );
    expect(check.ok).toBe(true);
    await markDirty(true);
    await expect(updates).toHaveAttribute('title', 'v99.0.1 有新版本');
    await updates.click();
    await expect(workbench.getByTestId('toast-host')).toContainText(
      '请保存未保存的文档',
    );
    expect(await probe()).toEqual({ downloads: 2, opened: 1 });
    await expect(updates).toHaveText('安装');

    await markDirty(false);
    await updates.click();
    await expect.poll(probe).toEqual({ downloads: 2, opened: 2 });
    await expect(workbench.getByTestId('workspace-home')).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(
      fixture.app
        .windows()
        .some((page) =>
          page.url().startsWith('work://studio/settings/updates'),
        ),
    ).toBe(false);
  } finally {
    await closeApp(fixture, true, true);
  }
});

type ScheduledUpdateProbe = {
  checks: number;
  version: string;
  downloads: number;
};
type UpdateTestGlobals = typeof globalThis & {
  workStudioScheduledUpdateTest: ScheduledUpdateProbe;
};

test('自动更新运行中定时检查并在切换到手动后停止', async () => {
  const fixture = await launchManualUpdateApp();
  try {
    await fixture.app.evaluate(({ app, session }) => {
      const probe: ScheduledUpdateProbe = {
        version: app.getVersion(),
        checks: 0,
        downloads: 0,
      };
      (globalThis as UpdateTestGlobals).workStudioScheduledUpdateTest = probe;
      // 缩短应用自身的定时间隔，Electron 仍执行主进程的实际定时回调。
      globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
        apply(target, receiver, args) {
          if (args[1] === 3_000) args[1] = 30;
          if (args[1] === 3_600_000) args[1] = 200;
          return Reflect.apply(target, receiver, args);
        },
      });
      const browserSession = session.defaultSession;
      const fetchOriginal = browserSession.fetch.bind(browserSession);
      browserSession.fetch = async (input, options) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (
          url.hostname !==
          'esim-sdk-release-usa-1301618848.cos.accelerate.myqcloud.com'
        ) {
          return fetchOriginal(input, options);
        }
        if (url.pathname !== '/data/latest.json') {
          probe.downloads += 1;
          return new Response(null, { status: 404 });
        }
        probe.checks += 1;
        return Response.json({
          version: probe.version,
          tag: 'v' + probe.version,
          assets: {
            [process.platform + '-' + process.arch]: {
              name: 'workstudio-scheduled-update-test.bin',
              size: 20,
            },
          },
        });
      };
    });
    const workbench = await shellWindow(fixture.app);
    const updates = workbench.getByTestId('global-updates');
    const updateMode = async (mode: 'auto' | 'manual') => {
      const result = await workbench.evaluate(
        (updateMode) =>
          window.workStudio.command('settings', 'preferences', 'set', {
            updateMode,
          }),
        mode,
      );
      expect(result.ok).toBe(true);
    };
    const getProbe = () =>
      fixture.app.evaluate(
        () => (globalThis as UpdateTestGlobals).workStudioScheduledUpdateTest,
      );
    const publish = (version: string) =>
      fixture.app.evaluate((_, next) => {
        (
          globalThis as UpdateTestGlobals
        ).workStudioScheduledUpdateTest.version = next;
      }, version);

    await updateMode('auto');
    await expect.poll(async () => (await getProbe()).checks).toBeGreaterThan(0);
    await expect(updates).toHaveAttribute('data-update-pending', 'false');
    await publish('99.0.0');
    await expect(updates).toHaveAttribute('title', 'v99.0.0 有新版本');
    await expect(workbench.getByTestId('global-workbench')).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(
      fixture.app
        .windows()
        .some((page) =>
          page.url().startsWith('work://studio/settings/updates'),
        ),
    ).toBe(false);
    expect((await getProbe()).downloads).toBe(0);

    await updateMode('manual');
    const stoppedAt = (await getProbe()).checks;
    await publish('99.0.1');
    await delay(500);
    expect((await getProbe()).checks).toBe(stoppedAt);
    await updateMode('auto');
    await expect(updates).toHaveAttribute('title', 'v99.0.1 有新版本');
  } finally {
    await closeApp(fixture, true, true);
  }
});
