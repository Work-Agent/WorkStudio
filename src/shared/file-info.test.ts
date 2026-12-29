import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileKindOf, formatFileSize } from './file-info.ts';

test('扩展名映射到展示类型与图标分组', () => {
  assert.deepEqual(fileKindOf('销售数据分析报告.xlsx'), {
    kind: 'Excel 工作簿',
    badge: 'excel',
  });
  assert.deepEqual(fileKindOf('分析结论.md'), {
    kind: 'Markdown 文档',
    badge: 'md',
  });
  assert.equal(
    fileKindOf('file:///D:/A_TEST/%E7%A9%BA%E7%99%BD%E8%A1%A8%E6%A0%BC.xlsx')
      .kind,
    'Excel 工作簿',
  );
  assert.equal(fileKindOf('REPORT.PDF').kind, 'PDF 文档');
  assert.equal(fileKindOf('data.json').badge, 'json');
  assert.equal(fileKindOf('no-extension').kind, '文件');
  assert.equal(fileKindOf('.gitignore').kind, '文件');
});

test('文件大小按 KB / MB 格式化', () => {
  assert.equal(formatFileSize(0), '0 B');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2.4 * 1024 * 1024), '2.4 MB');
  assert.equal(formatFileSize(18 * 1024), '18 KB');
  assert.equal(formatFileSize(1024 * 1024 * 1024), '1 GB');
  assert.equal(formatFileSize(Number.NaN), '');
});
