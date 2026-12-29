import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractAssistantFiles } from './assistant-files.ts';

test('识别整行 Markdown 文件链接并从正文移除', () => {
  const text = [
    '已生成报告。',
    '',
    '- [季度报告.md](file:///tmp/ws/docs/季度报告.md)',
    '- [数据.xlsx](file:///tmp/ws/docs/data.xlsx)',
  ].join('\n');
  const { body, files } = extractAssistantFiles(text);
  assert.equal(body, '已生成报告。');
  assert.deepEqual(files, [
    { name: '季度报告.md', ref: 'file:///tmp/ws/docs/季度报告.md' },
    { name: '数据.xlsx', ref: 'file:///tmp/ws/docs/data.xlsx' },
  ]);
});

test('行内链接与裸 ref 去重；非本地链接保留', () => {
  const text =
    '先看 [说明](file:///tmp/a.md) 再打开 `file:///tmp/b.md`，重复 [说明](file:///tmp/a.md) 不展开。' +
    '\n参考 [网站](https://example.com)。\n裸链接 file:///tmp/c.txt 结束。';
  const { body, files } = extractAssistantFiles(text);
  assert.deepEqual(
    files.map((file) => file.ref),
    ['file:///tmp/a.md', 'file:///tmp/b.md', 'file:///tmp/c.txt'],
  );
  assert.equal(files[2]!.name, 'c.txt');
  assert.ok(body.includes('[网站](https://example.com)'));
  assert.ok(!body.includes('file:///tmp/'));
});

test('全角括号与尖括号里的 ref 同样识别', () => {
  const text =
    '已生成（file:///D:/A_TEST/空白表格.xlsx），另见 <file:///tmp/d.md>。';
  const { body, files } = extractAssistantFiles(text);
  assert.deepEqual(files.map((file) => file.name).sort(), [
    'd.md',
    '空白表格.xlsx',
  ]);
  assert.ok(!body.includes('file://'));
});

test('没有文件引用时正文保持不变', () => {
  const text = '## 结果\n\n完成，无附件。';
  const { body, files } = extractAssistantFiles(text);
  assert.equal(body, text);
  assert.equal(files.length, 0);
});
