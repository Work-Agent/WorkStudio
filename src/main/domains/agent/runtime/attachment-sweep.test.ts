import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepOrphanAttachments } from './attachment-sweep.ts';

async function withTemp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'ws-sweep-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const OLD = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

test('回收超期未引用的附件，保留被会话引用与宽限期内的文件', async () => {
  await withTemp(async (dir) => {
    const attachments = join(dir, 'attachments');
    const sessions = join(dir, 'sessions');
    await mkdir(attachments, { recursive: true });
    await mkdir(sessions, { recursive: true });

    const orphan = join(attachments, 'old-orphan.txt');
    const referenced = join(attachments, 'old-used.txt');
    const fresh = join(attachments, 'fresh.txt');
    await writeFile(orphan, 'orphan', 'utf8');
    await writeFile(referenced, 'used', 'utf8');
    await writeFile(fresh, 'fresh', 'utf8');
    await utimes(orphan, OLD, OLD);
    await utimes(referenced, OLD, OLD);
    // 会话文件把被引用的附件写在消息体里（[附件] ref）
    await writeFile(
      join(sessions, 's1.jsonl'),
      `${JSON.stringify({ text: '[附件] .workstudio/attachments/old-used.txt' })}\n`,
      'utf8',
    );

    const removed = await sweepOrphanAttachments({
      attachmentsDir: attachments,
      sessionsDir: sessions,
    });
    assert.equal(removed, 1);
    assert.equal(existsSync(orphan), false);
    assert.equal(existsSync(referenced), true);
    assert.equal(existsSync(fresh), true);
  });
});

test('会话目录不存在时不删任何附件', async () => {
  await withTemp(async (dir) => {
    const attachments = join(dir, 'attachments');
    await mkdir(attachments, { recursive: true });
    const orphan = join(attachments, 'old.txt');
    await writeFile(orphan, 'x', 'utf8');
    await utimes(orphan, OLD, OLD);
    const removed = await sweepOrphanAttachments({
      attachmentsDir: attachments,
      sessionsDir: join(dir, 'missing-sessions'),
    });
    assert.equal(removed, 0);
    assert.equal(existsSync(orphan), true);
  });
});
