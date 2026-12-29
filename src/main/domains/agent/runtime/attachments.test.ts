import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ATTACHMENTS_DIR, materializedAttachmentPath } from './attachments.ts';

const ROOT = resolve('/tmp/workspace');

test('附件目录内的文件解析为绝对路径', () => {
  const rel = `${ATTACHMENTS_DIR}/1700000000000-uuid-粘贴内容.txt`;
  const expected = join(ROOT, rel);
  assert.equal(materializedAttachmentPath(ROOT, rel), expected);
  assert.equal(
    materializedAttachmentPath(ROOT, pathToFileURL(expected).toString()),
    expected,
  );
});

test('工作区文件、外部文件、越界路径与目录本身不属于物化附件', () => {
  assert.equal(materializedAttachmentPath(ROOT, 'docs/report.md'), null);
  assert.equal(
    materializedAttachmentPath(
      ROOT,
      pathToFileURL('/Users/me/a.txt').toString(),
    ),
    null,
  );
  assert.equal(
    materializedAttachmentPath(ROOT, `${ATTACHMENTS_DIR}/../secrets.txt`),
    null,
  );
  assert.equal(materializedAttachmentPath(ROOT, ATTACHMENTS_DIR), null);
  assert.equal(
    materializedAttachmentPath(ROOT, `.workstudio/attachments/sub/x.txt`),
    null,
  );
  assert.equal(materializedAttachmentPath(ROOT, ''), null);
});
