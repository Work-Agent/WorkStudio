/**
 * 内置插件契约：Claim / 内容页 / 资源适配器能力分别验证。
 *
 * 认领某个扩展名 ≠ 具备读取与打开能力：.txt / .md 既要有认领插件和内容页文件，
 * 也要其 ResourceAdapter 真的提供 read 与 grep（助手完整读取依赖它们）。
 * 依赖 `pnpm plugins:sync` 同步出的 out/plugins；缺失时跳过。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { matchesClaim } from '../transport/resource.ts';

const PLUGINS_ROOT = resolve(process.cwd(), 'out/plugins');

interface Manifest {
  id: string;
  claims?: Array<{
    extensions?: string[];
    prefixes?: string[];
    priority?: number;
  }>;
  pages?: { content?: string; settings?: string };
}

function manifestOf(dir: string): Manifest {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    workstudio?: Manifest;
  };
  assert.ok(pkg.workstudio, `${dir} 缺少 workstudio 清单`);
  return pkg.workstudio;
}

function pluginClaiming(extension: string): {
  dir: string;
  manifest: Manifest;
} {
  for (const name of [
    'text-editor',
    'markdown-editor',
    'html-editor',
    'docx',
  ]) {
    const dir = join(PLUGINS_ROOT, name);
    if (!existsSync(join(dir, 'package.json'))) continue;
    const manifest = manifestOf(dir);
    const claimed = (manifest.claims ?? []).some(
      (claim) => claim.extensions?.includes(extension) ?? false,
    );
    if (claimed) return { dir, manifest };
  }
  throw new Error(`没有内置插件认领 .${extension}`);
}

for (const [extension, expected] of [
  ['txt', 'text-editor'],
  ['md', 'markdown-editor'],
] as const) {
  test(`.${extension} 命中 ${expected}，且内容页与 read / grep 能力齐备`, async (t) => {
    if (!existsSync(PLUGINS_ROOT)) {
      t.skip('缺少 out/plugins：先执行 pnpm plugins:sync');
      return;
    }
    const ref = `file:///tmp/workspace/sample.${extension}`;
    const { dir, manifest } = pluginClaiming(extension);
    assert.equal(manifest.id, expected);
    // Claim 命中
    assert.equal(
      manifest.claims?.some((claim) => matchesClaim(ref, claim)) ?? false,
      true,
    );
    // 内容页文件存在（打开由页面路由按 plugin://<id>/content?ref=… 生成）
    const content = manifest.pages?.content ?? '';
    assert.ok(content, `${expected} 缺少 pages.content`);
    assert.equal(
      existsSync(join(dir, content)),
      true,
      `${expected} 内容页文件不存在：${content}`,
    );
    // 适配器能力：至少一个 ResourceAdapter 同时实现 read 与 grep
    const entry = join(dir, 'dist/engine.js');
    assert.equal(existsSync(entry), true, `${expected} 缺少引擎入口`);
    const mod = (await import(pathToFileURL(entry).toString())) as {
      workstudio?: {
        resources?: Record<string, { read?: unknown; grep?: unknown }>;
      };
      default?: {
        resources?: Record<string, { read?: unknown; grep?: unknown }>;
      };
    };
    const contribution = mod.workstudio ?? mod.default;
    const adapters = Object.values(contribution?.resources ?? {});
    assert.ok(adapters.length > 0, `${expected} 未注册 ResourceAdapter`);
    assert.equal(
      adapters.some(
        (adapter) =>
          typeof adapter.read === 'function' &&
          typeof adapter.grep === 'function',
      ),
      true,
      `${expected} 的适配器缺少 read / grep`,
    );
  });
}
