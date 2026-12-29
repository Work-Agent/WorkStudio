import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  copyLocalFile,
  describeLocalFile,
  localFileOf,
  localFolderOf,
} from './local-files.ts';

async function withTemp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'ws-local-files-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('localFileOf 只接受存在的本地文件', () => {
  assert.throws(
    () => localFileOf('https://example.com/a.txt'),
    /只支持本地文件/,
  );
  assert.throws(
    () => localFileOf('plugin://docx/content?ref=%E0%A4%A'),
    /只支持本地文件/,
  );
  assert.throws(
    () =>
      localFileOf(pathToFileURL('/definitely-not-here-9f3a.txt').toString()),
    /文件不存在/,
  );
});

test('localFileOf / localFolderOf 区分文件与目录', async () => {
  await withTemp(async (dir) => {
    const file = join(dir, 'report.txt');
    await writeFile(file, 'hello', 'utf8');
    const ref = pathToFileURL(file).toString();
    assert.equal(localFileOf(ref).isDirectory, false);
    assert.equal(localFileOf(ref).path, file);
    assert.equal(localFolderOf(ref), dir);
    const folderRef = pathToFileURL(dir).toString();
    assert.equal(localFileOf(folderRef).isDirectory, true);
    assert.equal(localFolderOf(folderRef), dir);
  });
});

test('describeLocalFile 返回存在性与大小，缺失/非本地不报错', async () => {
  await withTemp(async (dir) => {
    const file = join(dir, 'a.txt');
    await writeFile(file, '12345', 'utf8');
    const ref = pathToFileURL(file).toString();
    const info = describeLocalFile(ref);
    assert.equal(info.exists, true);
    assert.equal(info.isDirectory, false);
    assert.equal(info.size, 5);
    assert.equal(typeof info.modifiedAt, 'number');
    const missing = pathToFileURL(join(dir, 'missing.txt')).toString();
    assert.deepEqual(describeLocalFile(missing), {
      ref: missing,
      exists: false,
    });
    assert.equal(describeLocalFile('https://example.com/a').exists, false);
    assert.equal(describeLocalFile('file://%E0%A4%A').exists, false);
  });
});

test('copyLocalFile 复制字节、同路径视为成功、目标是目录时报错', async () => {
  await withTemp(async (dir) => {
    const source = join(dir, 'source.txt');
    await writeFile(source, '内容内容', 'utf8');
    const target = join(dir, 'copy.txt');
    assert.equal(await copyLocalFile(source, target), target);
    assert.equal(await readFile(target, 'utf8'), '内容内容');
    // 源与目标同一路径不重写
    assert.equal(await copyLocalFile(source, source), source);
    assert.equal(await readFile(source, 'utf8'), '内容内容');
    // 目标为目录时报错
    const folder = join(dir, 'folder');
    await mkdir(folder);
    await assert.rejects(
      () => copyLocalFile(source, folder),
      /另存目标不能是目录/,
    );
  });
});
