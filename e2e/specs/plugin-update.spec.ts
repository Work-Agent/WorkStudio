import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { closeView, openSettings, viewList } from '../support/commands.ts';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';

const id = 'text-editor';
const newVersion = '9.0.0';

test('插件面板自动检查更新，保护打开的页面，并可离线恢复内置插件', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws-plugin-update-'));
  const pluginDir = join(dataDir, 'plugins', 'installed', id);
  const dataFile = join(dataDir, 'plugins', 'data', id, 'test-draft.txt');
  const newPackage = {
    name: '@workstudio/plugin-update-test',
    version: newVersion,
    type: 'module',
    exports: { './workstudio': './engine.js' },
    workstudio: {
      id,
      label: '更新测试编辑器',
      pages: { content: 'index.html' },
    },
  };
  const bundle = zipSync({
    'package.json': strToU8(JSON.stringify(newPackage)),
    'commands.json': strToU8('{"commands":[]}'),
    'engine.js': strToU8(
      'export const workstudio = { commands: {}, resources: {} };',
    ),
    'index.html': strToU8('<h1>新版编辑器页面</h1>'),
  });
  const hash = createHash('sha256').update(bundle).digest('hex');
  const zip = join(dataDir, 'manual.zip');
  let origin = '';
  let offline = false;
  let catalogVersion = newVersion;
  let downloads = 0;
  const server = createServer((req, res) => {
    if (offline) return res.writeHead(503).end();
    if (req.url === '/index.json') {
      return res.end(
        JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              id,
              name: '更新测试编辑器',
              version: catalogVersion,
              builtin: true,
              description: '本机测试',
              source: origin + '/plugin.zip',
              sha256: hash,
            },
          ],
        }),
      );
    }
    if (req.url === '/plugin.zip') {
      downloads++;
      return res.end(Buffer.from(bundle));
    }
    return res.writeHead(404).end();
  });
  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No fixture port');
    origin = `http://127.0.0.1:${address.port}`;
    const catalogDir = join(dataDir, 'plugins', 'catalog');
    mkdirSync(catalogDir, { recursive: true });
    writeFileSync(
      join(catalogDir, 'meta.json'),
      JSON.stringify({ url: origin + '/index.json' }),
    );
    writeFileSync(zip, bundle);
    mkdirSync(join(dataDir, 'plugins', 'data', id), { recursive: true });
    writeFileSync(dataFile, '保留已保存的数据');

    fixture = await launchApp(dataDir);
    const shell = await shellWindow(fixture.app);
    const run = (action: string, input: Record<string, string> = {}) =>
      shell.evaluate(
        ({ action, input }) =>
          window.workStudio.command('plugin', 'registry', action, input),
        { action, input },
      );
    const oldVersion = JSON.parse(
      readFileSync(join(pluginDir, 'package.json'), 'utf8'),
    ).version;
    catalogVersion = oldVersion;
    expect((await run('setSource', { url: origin + '/index.json' })).ok).toBe(
      true,
    );
    const badge = shell.getByTestId('plugin-update-count');
    await expect(badge).toHaveCount(0);
    expect((await run('open', { id })).ok).toBe(true);
    const old = await windowByUrl(
      fixture.app,
      /^plugin:\/\/text-editor\/settings/,
    );
    await old.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'draft-test';
      input.value = '尚未保存的内容';
      document.body.append(input);
    });

    catalogVersion = newVersion;
    await openSettings(shell, 'plugins');
    const settings = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/settings/,
    );
    const installed = settings.locator(
      `[data-testid="plugin-registry-installed"][data-plugin-id="${id}"]`,
    );
    const available = settings.locator(
      `[data-testid="plugin-registry-available"][data-plugin-id="${id}"]`,
    );
    const update = available.getByRole('button', { name: '更新', exact: true });
    await expect(available).toContainText('可更新');
    await expect(update).toBeEnabled();
    expect(downloads).toBe(0);

    await openSettings(shell, '');
    await expect
      .poll(async () => (await viewList(shell)).find((view) => view.active)?.id)
      .toBe('settings');
    offline = true;
    await openSettings(shell, 'plugins');
    await expect(settings.getByText(/离线缓存/)).toBeVisible();
    await expect(badge).toHaveText('1');
    await expect(update).toBeEnabled();
    offline = false;

    await update.click();
    await expect(settings.getByText(/请保存并关闭所有/).first()).toBeVisible();
    await expect(installed).toContainText(`v${oldVersion}`);
    await expect(old.locator('#draft-test')).toHaveValue('尚未保存的内容');
    expect(downloads).toBe(0);

    await closeView(shell, `plugin:${id}:settings`);
    await update.click();
    await expect(installed).toContainText(`v${newVersion}`);
    await expect(badge).toHaveCount(0);
    await expect(installed).toContainText('运行中');
    expect((await run('open', { id })).ok).toBe(true);
    const upgraded = await windowByUrl(
      fixture.app,
      /^plugin:\/\/text-editor\/content/,
    );
    await expect(
      upgraded.getByRole('heading', { name: '新版编辑器页面' }),
    ).toBeVisible();
    await closeView(shell, `plugin:${id}:content`);

    renameSync(pluginDir, join(dataDir, 'moved-package'));
    offline = true;
    expect((await run('refresh')).ok).toBe(true);
    await expect(installed).toHaveCount(0);
    const restore = available.getByRole('button', {
      name: '恢复',
      exact: true,
    });
    await expect(restore).toBeVisible();
    await expect(badge).toHaveCount(0);
    const manual = await run('installSource', { source: zip });
    expect(manual.ok ? '' : manual.error.message).toContain('内置插件 id 保留');
    await restore.click();
    await expect(installed).toContainText(`v${oldVersion}`);
    await expect(installed).toContainText('运行中');

    renameSync(
      join(pluginDir, 'commands.json'),
      join(dataDir, 'moved-commands.json'),
    );
    expect((await run('refresh')).ok).toBe(true);
    await expect(installed).toContainText('包损坏');
    await restore.click();
    await expect(installed).toContainText('运行中');
    expect(readFileSync(dataFile, 'utf8')).toBe('保留已保存的数据');
    expect(downloads).toBe(1);
  } finally {
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(dataDir, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
  }
});

test('启动即提示已安装插件的更新，批量更新保留失败项，重试成功后清除角标', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws-plugin-batch-'));
  const catalog = join(dataDir, 'plugins', 'catalog');
  const downloads: string[] = [];
  const bundles = new Map<string, Uint8Array>();
  let hangFirst = true;
  let failFirst = true;
  let origin = '';
  let checks = 0;
  const server = createServer((req, res) => {
    if (req.url === '/index.json') {
      checks++;
      return res.end(
        JSON.stringify({
          schemaVersion: 1,
          entries: Array.from(bundles, ([id, bundle]) => ({
            id,
            name: id,
            description: '本机测试',
            version: '2.0.0',
            source: origin + '/' + id + '.zip',
            sha256: createHash('sha256').update(bundle).digest('hex'),
          })),
        }),
      );
    }
    const id = req.url?.match(/^\/(.+)\.zip$/)?.[1] ?? '';
    const bundle = bundles.get(id);
    if (!bundle) return res.writeHead(404).end();
    downloads.push(id);
    if (id === 'batch-first' && hangFirst) return;
    if (id === 'batch-first' && failFirst) return res.writeHead(503).end();
    return res.end(bundle);
  });
  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No fixture port');
    origin = `http://127.0.0.1:${address.port}`;
    mkdirSync(catalog, { recursive: true });
    writeFileSync(
      join(catalog, 'meta.json'),
      JSON.stringify({ url: origin + '/index.json' }),
    );
    for (const id of [
      'batch-first',
      'batch-second',
      'batch-current',
      'batch-new',
    ]) {
      const files = (version: string) => ({
        'package.json': strToU8(
          JSON.stringify({
            name: id,
            version,
            type: 'module',
            exports: { './workstudio': './engine.js' },
            workstudio: { id, label: id, pages: { content: 'index.html' } },
          }),
        ),
        'index.html': strToU8('<p>测试</p>'),
        'commands.json': strToU8('{"commands":[]}'),
        'engine.js': strToU8(
          'export const workstudio = { commands: {}, resources: {} };',
        ),
      });
      bundles.set(id, zipSync(files('2.0.0')));
      if (id === 'batch-new') continue;
      const dir = join(dataDir, 'plugins', 'installed', id);
      mkdirSync(dir, { recursive: true });
      for (const [name, data] of Object.entries(
        files(id === 'batch-current' ? '2.0.0' : '1.0.0'),
      )) {
        writeFileSync(join(dir, name), data);
      }
    }
    fixture = await launchApp(dataDir);
    const shell = await shellWindow(fixture.app);
    const plugins = shell.getByTestId('global-plugins');
    const badge = plugins.getByTestId('plugin-update-count');
    await expect(badge).toHaveText('2');
    expect(checks).toBe(1);
    expect(downloads).toEqual([]);
    await plugins.click();
    const settings = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/settings\/plugins$/,
    );
    const all = settings.getByRole('button', { name: '全部更新', exact: true });
    await expect(all).toBeVisible();
    for (const id of ['batch-first', 'batch-second']) {
      await expect(
        settings.locator(
          `[data-testid="plugin-registry-installed"][data-plugin-id="${id}"]`,
        ),
      ).toContainText('运行中');
    }
    await all.click();
    await expect.poll(() => downloads.slice()).toEqual(['batch-first']);
    await settings.getByRole('button', { name: '取消', exact: true }).click();
    await expect(
      settings.getByText('安装已取消', { exact: true }),
    ).toBeVisible();
    await expect(badge).toHaveText('2');
    expect(downloads.splice(0)).toEqual(['batch-first']);
    hangFirst = false;
    await all.click();
    await expect(badge).toHaveText('1');
    await expect(
      settings.getByRole('alert').filter({ hasText: /batch-first.*503/ }),
    ).toBeVisible();
    expect(downloads).toEqual(['batch-first', 'batch-second']);
    failFirst = false;
    await all.click();
    await expect(badge).toHaveCount(0);
    await expect(all).toHaveCount(0);
    await expect(
      settings.locator(
        '[data-testid="plugin-registry-available"][data-plugin-id="batch-new"]',
      ),
    ).toBeVisible();
    expect(downloads).toEqual(['batch-first', 'batch-second', 'batch-first']);
  } finally {
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(dataDir, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
  }
});
