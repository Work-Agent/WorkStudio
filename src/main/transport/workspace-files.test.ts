import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { inWorkspace } from '../workspace-context.ts';
import type { DomainRegistry } from '../registry/registry.ts';
import { WorkspaceFiles } from './workspace-files.ts';

function fakeRegistry(root: string): DomainRegistry {
  return {
    snapshot: () => ({
      workspaces: [{ id: 'ws', path: root }],
    }),
  } as unknown as DomainRegistry;
}

function withWorkspace<T>(root: string, run: () => Promise<T>): Promise<T> {
  return inWorkspace(fakeRegistry(root), 'ws', run, true);
}

test('技能目录 allowlist：目录内可读，越界与符号链接外逃仍拒', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-files-'));
  try {
    const workspace = join(base, 'workspace');
    const skillDir = join(base, 'plugin-data', 'skills', 'demo');
    const outside = join(base, 'outside.txt');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(skillDir, 'references'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# demo', 'utf-8');
    writeFileSync(
      join(skillDir, 'references', 'pattern.md'),
      '领域参考资料',
      'utf-8',
    );
    writeFileSync(outside, '秘密', 'utf-8');
    let symlinked = true;
    try {
      symlinkSync(outside, join(skillDir, 'references', 'escape.md'));
    } catch {
      // Windows 无权限时跳过符号链用例（其余断言照跑）。
      symlinked = false;
    }

    const files = new WorkspaceFiles(workspace);
    const ref = (path: string) => pathToFileURL(path).toString();

    await withWorkspace(workspace, async () => {
      // 未放开前：技能目录外文件不可读。
      await assert.rejects(
        files.checkLocal(ref(join(skillDir, 'SKILL.md')), 'read'),
        /路径不在工作区/,
      );
      await assert.rejects(
        files.read(ref(join(skillDir, 'SKILL.md'))),
        /路径不在工作区/,
      );

      files.setReadDirs('ws', [skillDir]);

      // 放开后：目录内文件可读（含嵌套 references）。
      await files.checkLocal(ref(join(skillDir, 'SKILL.md')), 'read');
      await files.checkLocal(
        ref(join(skillDir, 'references', 'pattern.md')),
        'read',
      );
      const items = await files.read(
        ref(join(skillDir, 'references', 'pattern.md')),
      );
      assert.match(JSON.stringify(items), /领域参考资料/);

      // 目录外路径仍拒。
      await assert.rejects(files.read(ref(outside)), /路径不在工作区/);
      // 路径穿越（..）逃出允许目录：拒绝。
      await assert.rejects(
        files.read(
          ref(join(skillDir, 'references', '..', '..', 'outside.txt')),
        ),
        /路径不在工作区/,
      );
      // 符号链接逃出允许目录：checkLocal 拒绝。
      if (symlinked) {
        await assert.rejects(
          files.checkLocal(
            ref(join(skillDir, 'references', 'escape.md')),
            'read',
          ),
          /路径不在允许目录/,
        );
      }
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('技能目录读取上限：超过 1MB 的资源直接省略', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-files-'));
  try {
    const workspace = join(base, 'workspace');
    const skillDir = join(base, 'plugin-data', 'skills', 'demo');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    const big = join(skillDir, 'references', 'big.md');
    mkdirSync(join(skillDir, 'references'), { recursive: true });
    writeFileSync(big, 'a'.repeat(1024 * 1024 + 16), 'utf-8');
    const files = new WorkspaceFiles(workspace);
    files.setReadDirs('ws', [skillDir]);
    await withWorkspace(workspace, async () => {
      const items = await files.read(pathToFileURL(big).toString());
      assert.equal(items.length, 1);
      assert.equal(items[0]?.truncated, true);
      assert.match(String(items[0]?.note ?? ''), /技能资源超过/);
      assert.equal(items[0]?.text, undefined);
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
