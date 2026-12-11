import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { WorkspaceFiles } from '../../src/main/transport/workspace-files.ts';
import { closeApp, launchApp, shellWindow } from '../support/fixtures.ts';

test('侧栏搜索多层目录下的文件，索引列举包含同名业务目录', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws-nested-search-'));
  const workspace = join(dataDir, '采购 #合同 100%');
  const workspaceId = createHash('sha1')
    .update(workspace)
    .digest('hex')
    .slice(0, 12);
  const folders = ['sites', '报价 资料', 'dist', ...Array(7).fill('验收 附件')];
  const deep = join(workspace, ...folders);
  const title = '设备 验收记录.txt';
  const keyword = '验收标记 QA-712';
  const fileRef = pathToFileURL(join(deep, title)).href;
  let fixture: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, title), `合成记录\n${keyword}\n`);
    for (let i = 0; i < 505; i++) {
      writeFileSync(join(workspace, `000-${i}.txt`), '无匹配的正文');
    }
    const metadata = join(dataDir, 'workspaces', workspaceId);
    mkdirSync(metadata, { recursive: true });
    writeFileSync(
      join(metadata, 'workspace.json'),
      JSON.stringify({ name: '采购 #合同 100%', path: workspace }),
    );
    writeFileSync(
      join(dataDir, 'windows.json'),
      JSON.stringify({ workspaceId }),
    );

    fixture = await launchApp(dataDir);
    const shell = await shellWindow(fixture.app);
    await shell.getByTestId('search-mode-files').click();
    const findInput = shell.getByTestId('workspace-search-input');
    const findItem = shell.getByTestId('sidebar-find-item');
    await findInput.fill(title);
    const display = ['workspace', ...folders, title].join('/');
    await expect(findItem).toHaveAttribute('title', display);

    for (const separator of process.platform === 'win32'
      ? ['/', '\\']
      : ['/']) {
      await findInput.clear();
      await expect(findItem).toHaveCount(0);
      await findInput.fill([...folders.slice(-2), title].join(separator));
      await expect(findItem).toHaveAttribute('title', display);
    }

    await shell.getByTestId('search-mode-content').click();
    await shell.getByRole('button', { name: '普通文件正则搜索' }).click();
    await expect(findInput).toHaveValue(
      [...folders.slice(-2), title].join(
        process.platform === 'win32' ? '\\' : '/',
      ),
    );
    await findInput.fill(keyword);
    await expect(shell.getByTestId('sidebar-grep-group')).toHaveAttribute(
      'title',
      fileRef,
    );
    await expect(shell.getByTestId('sidebar-grep-item')).toContainText(keyword);

    const files = new WorkspaceFiles(workspace);
    const rootRef = pathToFileURL(workspace).href;
    const firstPage = await files.listForContentIndex(rootRef, '');
    expect(firstPage).toHaveLength(500);
    const sites = (
      await files.listForContentIndex(rootRef, firstPage.at(-1)!.name)
    ).find((entry) => entry.name === 'sites');
    expect(sites?.type).toBe('dir');
    let ref = sites!.ref;
    for (const name of folders.slice(1)) {
      const entry = (await files.listForContentIndex(ref, '')).find(
        (entry) => entry.name === name,
      );
      expect(entry?.type).toBe('dir');
      ref = entry!.ref;
    }
    const entries = await files.listForContentIndex(ref, '');
    expect(entries).toEqual([
      expect.objectContaining({ name: title, ref: fileRef }),
    ]);

    if (process.platform === 'win32') {
      const drive = /^Z:/i.test(parse(workspace).root) ? 'C:' : 'Z:';
      await expect(
        files.read(pathToFileURL(`${drive}\\工作区外 文件.txt`).href),
      ).rejects.toThrow('路径不在工作区');
    }
  } finally {
    if (fixture) await closeApp(fixture, true, true);
    else rmSync(dataDir, { recursive: true, force: true });
  }
});
