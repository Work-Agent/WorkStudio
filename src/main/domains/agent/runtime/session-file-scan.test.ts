import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { splitAssistantReply } from '../../../../shared/assistant-reply.ts';
import type { SessionMeta } from '../../../../shared/types.ts';
import { scanSessionFile } from './session-file-scan.ts';
import {
  composeSessionRows,
  piDefaultSessionDirPath,
  piFilterCwdEnabled,
} from './session-list-compose.ts';
import {
  clearSessionMetaCache,
  readSessionMeta,
  readSessionScan,
  sessionMetaStats,
} from './session-index.ts';

/**
 * Parity 测试说明（pi 升级必读）：
 * - 生产实现不再调用 SessionManager.list；它是本文件中的测试 oracle。
 * - oracle 语义基线：@earendil-works/pi-coding-agent@1.2.0（pnpm-lock 解析版本）。
 * - fixture 期望除动态 oracle 对照外，还包含与版本无关的硬编码断言；
 *   pi 升级导致下方“版本固定”测试失败时，必须重新核对 session-file-scan.ts
 *   的 header/content/session_info/cwd/时间/排序语义并更新 oracle 与硬编码期望。
 * - 真实语料 parity：默认自动读取开发档语料；可用 WA_SESSION_PARITY_DIR 指定其他语料目录，
 *   或 WA_SESSION_PARITY=0 跳过。
 * - 本地执行：
 *   node --experimental-strip-types --test \
 *     src/main/domains/agent/runtime/session-list-coordinator.test.ts \
 *     src/main/domains/agent/runtime/session-file-scan.test.ts
 */

const ORACLE_PI_VERSION = '1.2.0';

function installedPiVersion(): string {
  try {
    const pkgUrl = new URL(
      '../../../../../node_modules/@earendil-works/pi-coding-agent/package.json',
      import.meta.url,
    );
    const pkg = JSON.parse(readFileSync(pkgUrl, 'utf-8')) as {
      version?: string;
    };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

test('oracle 版本固定：pi 升级需重新核对扫描语义与 fixture', () => {
  assert.equal(
    installedPiVersion(),
    ORACLE_PI_VERSION,
    'pi-coding-agent 版本已变化：请重新核对 session-file-scan 语义、oracle 与 fixture 期望',
  );
});

// ─── 旧实现参照（SessionManager.list + 旧 readSessionMeta 三遍读取） ───

type J = Record<string, unknown>;

function readEntries(path: string): J[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf-8')
    .split('\n')
    .filter((l) => l.trim());
  return lines
    .map((line) => {
      try {
        const value = JSON.parse(line) as unknown;
        return value === null ? null : (value as J);
      } catch {
        return null;
      }
    })
    .filter((entry): entry is J => entry !== null);
}

function legacyMeta(path: string): SessionMeta {
  const entries = readEntries(path);
  let id: string | undefined;
  let createdAt = 0;
  let name: string | undefined;
  let messageCount = 0;
  for (const entry of entries) {
    if (
      entry['type'] === 'session' &&
      typeof entry['id'] === 'string' &&
      entry['id'].trim()
    )
      id = entry['id'];
    createdAt ||= Number(entry['timestamp'] ?? 0);
    if (entry['type'] === 'session_info' && typeof entry['name'] === 'string')
      name = entry['name'];
    if (entry['type'] === 'message') messageCount++;
  }
  const latest = entries.findLast(
    (entry) =>
      entry['type'] === 'message' &&
      typeof (entry['message'] as J | undefined)?.['timestamp'] === 'number',
  );
  const updatedAt = (latest?.['message'] as J | undefined)?.['timestamp'];
  let preview = '';
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry['type'] !== 'message' || !entry['message']) continue;
    const message = entry['message'] as J;
    if (message['role'] !== 'assistant') continue;
    const content = Array.isArray(message['content'])
      ? (message['content'] as Array<{ type?: unknown; text?: unknown }>)
      : [];
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j]!;
      if (
        block &&
        block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.trim()
      ) {
        const body = splitAssistantReply(block.text).body.trim();
        if (body) {
          preview = body.replace(/\s+/g, ' ').slice(0, 80);
          break;
        }
      }
    }
    if (preview) break;
  }
  let firstUser = '';
  for (const entry of entries) {
    if (entry['type'] !== 'message' || !entry['message']) continue;
    const message = entry['message'] as J;
    if (message['role'] !== 'user') continue;
    const content = Array.isArray(message['content'])
      ? (message['content'] as Array<{ type?: unknown; text?: unknown }>)
      : [];
    const text = content
      .filter(
        (block) =>
          block &&
          block.type === 'text' &&
          typeof block.text === 'string' &&
          block.text.trim(),
      )
      .map((block) => (block.text as string).trim())
      .join('\n');
    if (text) {
      firstUser = text;
      break;
    }
  }
  const first = firstUser
    .split('\n')
    .filter((line) => !line.startsWith('[附件] '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const fallback = first
    ? `${first.slice(0, 30)}${first.length > 30 ? '…' : ''}`
    : preview
      ? `${preview.slice(0, 30)}${preview.length > 30 ? '…' : ''}`
      : '未命名会话';
  const tokens = { input: 0, output: 0 };
  for (const entry of entries) {
    if (entry['type'] !== 'message' || !entry['message']) continue;
    const message = entry['message'] as J;
    if (message['role'] !== 'assistant') continue;
    const usage = message['usage'];
    if (!usage || typeof usage !== 'object') continue;
    tokens.input += Number((usage as J)['input'] ?? 0);
    tokens.output += Number((usage as J)['output'] ?? 0);
  }
  return {
    path,
    ...(id ? { id } : {}),
    name: name ?? fallback,
    createdAt,
    ...(typeof updatedAt === 'number' ? { updatedAt } : {}),
    preview,
    ...(tokens.input || tokens.output ? { tokens } : {}),
    messageCount,
  };
}

async function legacyList(
  workspacePath: string,
  sessionsDir: string,
): Promise<SessionMeta[]> {
  const infos = await SessionManager.list(workspacePath, sessionsDir);
  return infos
    .map((info) => {
      const meta = legacyMeta(info.path);
      return {
        path: info.path,
        ...(meta.id ? { id: meta.id } : {}),
        name: info.name ?? meta.name,
        createdAt: info.created.getTime(),
        updatedAt: meta.updatedAt ?? info.created.getTime(),
        ...(meta.preview ? { reply: meta.preview } : {}),
        preview: meta.preview || info.firstMessage,
        ...(meta.tokens ? { tokens: meta.tokens } : {}),
        messageCount: info.messageCount,
      };
    })
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

async function scanList(
  workspacePath: string,
  sessionsDir: string,
): Promise<SessionMeta[]> {
  const { readdir } = await import('node:fs/promises');
  const names = (await readdir(sessionsDir))
    .filter((name) => name.endsWith('.jsonl'))
    .sort((a, b) => b.localeCompare(a));
  const scanned = [];
  for (const name of names) {
    const path = join(sessionsDir, name);
    const info = await stat(path);
    scanned.push({
      path,
      scan: await scanSessionFile({ path, mtimeMs: info.mtimeMs }),
    });
  }
  return composeSessionRows(scanned, { workspacePath, sessionsDir });
}

function delta(before: ReturnType<typeof sessionMetaStats>) {
  const after = sessionMetaStats();
  return {
    cacheHits: after.cacheHits - before.cacheHits,
    cacheMisses: after.cacheMisses - before.cacheMisses,
    fileReads: after.fileReads - before.fileReads,
    linesParsed: after.linesParsed - before.linesParsed,
  };
}

test('fixture parity：文件集合、字段、过滤与排序与旧实现一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wa-scan-parity-'));
  const sessionsDir = join(root, 'sessions');
  await mkdir(sessionsDir, { recursive: true });
  try {
    const head = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 's1',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: root,
        ...extra,
      });
    const message = (
      role: string,
      content: unknown,
      ts = 1000,
      extra: Record<string, unknown> = {},
    ) =>
      JSON.stringify({
        type: 'message',
        id: `m-${Math.random()}`,
        parentId: null,
        timestamp: new Date(ts).toISOString(),
        message: { role, timestamp: ts, content, ...extra },
      });
    const fixtures: Record<string, string> = {
      'a-crlf.jsonl': [head(), message('user', 'hello   world'), ''].join(
        '\r\n',
      ),
      'b-no-trailing.jsonl':
        head() +
        '\n' +
        message('user', [
          { type: 'text', text: ' A ' },
          { type: 'text', text: 'B' },
        ]),
      'c-badline-before.jsonl':
        '\n{broken}\n' + head() + '\n' + message('user', 'ok'),
      'd-nonsession-first.jsonl':
        JSON.stringify({ type: 'message', id: 'x' }) + '\n' + head(),
      'e-no-header.jsonl': message('user', 'x') + '\n',
      'f-empty.jsonl': '',
      'g-name-clear.jsonl':
        head() +
        '\n' +
        JSON.stringify({ type: 'session_info', id: 'n1', name: '  Title  ' }) +
        '\n' +
        JSON.stringify({ type: 'session_info', id: 'n2', name: '   ' }) +
        '\n' +
        message('assistant', [{ type: 'text', text: 'reply' }]),
      'h-string-content.jsonl':
        head() +
        '\n' +
        message('assistant', 'assistant-first') +
        '\n' +
        message('user', 'user-string-content'),
      'i-bad-content.jsonl': head() + '\n' + message('user', 123),
      'j-cwd-mismatch.jsonl':
        head({ cwd: 'D:\\OTHER_DIR' }) + '\n' + message('user', 'x'),
      'k-ts-no-msg-ts.jsonl':
        head() +
        '\n' +
        JSON.stringify({
          type: 'message',
          id: 'm1',
          timestamp: '2026-02-02T00:00:00.000Z',
          message: { role: 'user', content: 'no-msg-ts' },
        }),
      'l-toolresult-only.jsonl':
        head() +
        '\n' +
        message('toolResult', [{ type: 'text', text: 'tool out' }], 2000, {
          toolCallId: 't1',
        }),
      // 假值 JSON 行（pi 跳过）后仍能识别 header
      'm-falsy-lines.jsonl':
        'null\n0\nfalse\n""\n' + head() + '\n' + message('user', 'after-falsy'),
      // 真值非对象首个有效记录（pi 判为非 session → 文件排除）
      'n-truthy-primitive.jsonl':
        '123\n' + head() + '\n' + message('user', 'x'),
      // session_info name 非字符串（pi 调用 .trim 抛错 → 整文件排除）
      'o-numeric-name.jsonl':
        head() +
        '\n' +
        JSON.stringify({ type: 'session_info', id: 'n1', name: 123 }) +
        '\n' +
        message('user', 'x'),
      // content 里有 null 块（pi filter 抛错 → 排除），meta 仍应容忍
      'p-null-block.jsonl':
        head() + '\n' + message('user', [null, { type: 'text', text: 'x' }]),
      // 单独 \r 行尾
      'q-lone-cr.jsonl': head() + '\r' + message('user', 'lone cr') + '\r',
      // updatedAt 相同的 tie-break：文件名倒序 + modified 倒序
      'tie-a.jsonl': head() + '\n' + message('user', 'tie-a', 5000),
      'tie-b.jsonl': head() + '\n' + message('user', 'tie-b', 5000),
    };
    // CRLF 跨 chunk 边界（1MB 处 \r 结尾，\n 落到下一 chunk）
    const headLine = head();
    const lineLen = (1 << 20) - headLine.length - 1 - 1;
    const bigText = 'x'.repeat(Math.max(1, lineLen - 80));
    const boundaryMsg = JSON.stringify({
      type: 'message',
      id: 'mb',
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', timestamp: 6000, content: bigText },
    });
    const padded = boundaryMsg.padEnd(lineLen, ' ');
    fixtures['s-crlf-boundary.jsonl'] =
      headLine +
      '\r\n' +
      padded +
      '\r\n' +
      message('assistant', [{ type: 'text', text: 'after boundary' }], 6001) +
      '\r\n';
    for (const [name, content] of Object.entries(fixtures)) {
      await writeFile(join(sessionsDir, name), content);
    }

    const oracle = await legacyList(root, sessionsDir);
    const rows = await scanList(root, sessionsDir);
    assert.equal(JSON.stringify(rows), JSON.stringify(oracle));

    // 与 pi 版本无关的硬编码期望（防止 oracle 与实现一起漂移）
    assert.deepEqual(
      rows.map((row) => basename(row.path)),
      [
        'k-ts-no-msg-ts.jsonl',
        'q-lone-cr.jsonl',
        's-crlf-boundary.jsonl',
        'tie-b.jsonl',
        'tie-a.jsonl',
        'l-toolresult-only.jsonl',
        'm-falsy-lines.jsonl',
        'h-string-content.jsonl',
        'g-name-clear.jsonl',
        'c-badline-before.jsonl',
        'b-no-trailing.jsonl',
        'a-crlf.jsonl',
      ],
    );
    const excluded = Object.keys(fixtures)
      .filter((name) => !rows.some((row) => basename(row.path) === name))
      .sort();
    assert.deepEqual(excluded, [
      'd-nonsession-first.jsonl',
      'e-no-header.jsonl',
      'f-empty.jsonl',
      'i-bad-content.jsonl',
      'j-cwd-mismatch.jsonl',
      'n-truthy-primitive.jsonl',
      'o-numeric-name.jsonl',
      'p-null-block.jsonl',
    ]);
    const byName = new Map(
      rows.map((row) => [basename(row.path), row] as const),
    );
    assert.equal(byName.get('g-name-clear.jsonl')?.name, '   ');
    assert.equal(byName.get('g-name-clear.jsonl')?.preview, 'reply');
    assert.equal(byName.get('b-no-trailing.jsonl')?.name, 'A B');
    assert.equal(byName.get('b-no-trailing.jsonl')?.preview, ' A  B');
    assert.equal(byName.get('a-crlf.jsonl')?.preview, 'hello   world');
    assert.equal(
      byName.get('h-string-content.jsonl')?.preview,
      'user-string-content',
    );
    assert.equal(
      byName.get('l-toolresult-only.jsonl')?.preview,
      '(no messages)',
    );
    assert.equal(byName.get('l-toolresult-only.jsonl')?.messageCount, 1);
    assert.equal(byName.get('s-crlf-boundary.jsonl')?.messageCount, 2);
    assert.equal(byName.get('s-crlf-boundary.jsonl')?.name, 'after boundary');

    // 扫描器 meta 与旧 readSessionMeta 对每个文件一致（含被 pi 排除的文件）
    for (const name of Object.keys(fixtures)) {
      const path = join(sessionsDir, name);
      const info = await stat(path);
      const scan = await scanSessionFile({ path, mtimeMs: info.mtimeMs });
      assert.deepEqual(scan.meta, legacyMeta(path), `${name} meta`);
    }

    // filterCwd 判定：自定义目录 true；等于 pi 默认目录时 false
    assert.equal(piFilterCwdEnabled(sessionsDir, root), true);
    assert.equal(
      piFilterCwdEnabled(piDefaultSessionDirPath(root), root),
      false,
    );
    // 与 cwd 不匹配的文件在 filterCwd=false 时被保留
    const mismatchPath = join(sessionsDir, 'j-cwd-mismatch.jsonl');
    const mismatchInfo = await stat(mismatchPath);
    const mismatchScan = await scanSessionFile({
      path: mismatchPath,
      mtimeMs: mismatchInfo.mtimeMs,
    });
    const included = composeSessionRows(
      [{ path: mismatchPath, scan: mismatchScan }],
      { workspacePath: root, sessionsDir: piDefaultSessionDirPath(root) },
    );
    assert.equal(included.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('扫描缓存：命中、并发去重、追加与同尺寸改写失效、fresh 与删除', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wa-scan-cache-'));
  const file = join(root, 's.jsonl');
  const head = JSON.stringify({
    type: 'session',
    version: 3,
    id: 's1',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: root,
  });
  const msg = (text: string, ts: number) =>
    JSON.stringify({
      type: 'message',
      id: 'm',
      parentId: null,
      timestamp: new Date(ts).toISOString(),
      message: {
        role: 'assistant',
        timestamp: ts,
        content: [{ type: 'text', text }],
        usage: { input: 1, output: 2 },
      },
    });
  try {
    await writeFile(file, `${head}\n${msg('first', 1000)}\n`);
    clearSessionMetaCache();

    const s0 = sessionMetaStats();
    const first = await readSessionScan(file);
    const d1 = delta(s0);
    assert.equal(d1.fileReads, 1);
    assert.equal(first.meta.preview, 'first');
    assert.equal(first.pi?.messageCount, 1);

    // 未变化：命中缓存
    const s1 = sessionMetaStats();
    await readSessionScan(file);
    assert.deepEqual(delta(s1), {
      cacheHits: 1,
      cacheMisses: 0,
      fileReads: 0,
      linesParsed: 0,
    });

    // 并发解析去重（清缓存后两路同时请求）
    clearSessionMetaCache();
    const s2 = sessionMetaStats();
    const [c1, c2] = await Promise.all([
      readSessionScan(file),
      readSessionScan(file),
    ]);
    assert.equal(delta(s2).fileReads, 1);
    assert.deepEqual(c1.meta, c2.meta);

    // 追加消息：只重读该文件一次，字段更新
    await writeFile(
      file,
      `${head}\n${msg('first', 1000)}\n${msg('second', 2000)}\n`,
    );
    const s3 = sessionMetaStats();
    const appended = await readSessionScan(file);
    assert.deepEqual(delta(s3), {
      cacheHits: 0,
      cacheMisses: 1,
      fileReads: 1,
      linesParsed: 3,
    });
    assert.equal(appended.meta.preview, 'second');
    assert.equal(appended.meta.updatedAt, 2000);
    assert.deepEqual(appended.meta.tokens, { input: 2, output: 4 });

    // 同尺寸内容改写（mtime 变化）仍会失效
    const same1 = `${head}\n${JSON.stringify({ type: 'session_info', id: 'n', name: 'AAAA' })}\n`;
    const same2 = `${head}\n${JSON.stringify({ type: 'session_info', id: 'n', name: 'BBBB' })}\n`;
    await writeFile(file, same1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const base = await readSessionScan(file);
    assert.equal(base.pi?.name, 'AAAA');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(file, same2);
    const s4 = sessionMetaStats();
    const changed = await readSessionScan(file);
    assert.equal(changed.pi?.name, 'BBBB');
    assert.equal(delta(s4).fileReads, 1);

    // fresh 强制重读
    const s5 = sessionMetaStats();
    await readSessionMeta(file, { fresh: true });
    assert.equal(delta(s5).fileReads, 1);

    // 删除：返回空元数据
    await rm(file);
    const missing = await readSessionScan(file);
    assert.equal(missing.meta.name, '未命名会话');
    assert.equal(missing.pi, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('真实会话语料 parity（存在开发档数据时运行，可用 WA_SESSION_PARITY=0 跳过）', async (t) => {
  if (process.env['WA_SESSION_PARITY'] === '0') {
    t.skip('WA_SESSION_PARITY=0');
    return;
  }
  const candidate =
    process.env['WA_SESSION_PARITY_DIR'] ??
    (process.env['APPDATA']
      ? join(
          process.env['APPDATA'],
          'WorkStudio Dev',
          'data',
          'workspaces',
          '35a8eb35191d',
          'sessions',
        )
      : '');
  if (!candidate || !existsSync(candidate)) {
    t.skip('无真实会话语料');
    return;
  }
  const workspaceFile = join(candidate, '..', 'workspace.json');
  if (!existsSync(workspaceFile)) {
    t.skip('缺少 workspace.json，无法确定 cwd 过滤路径');
    return;
  }
  const workspacePath = String(
    JSON.parse(await readFile(workspaceFile, 'utf-8')).path ?? '',
  );
  if (!workspacePath) {
    t.skip('workspace.json 缺少 path');
    return;
  }
  const oracle = await legacyList(workspacePath, candidate);
  const rows = await scanList(workspacePath, candidate);
  assert.equal(JSON.stringify(rows), JSON.stringify(oracle));
  assert.ok(rows.length > 0);
});
