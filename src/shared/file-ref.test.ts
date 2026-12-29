import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readableFileLabel, readableRef } from './file-ref.ts';

test('file:// ref 解码为可读路径', () => {
  assert.equal(
    readableRef('file:///D:/A_TEST/%E7%A9%BA%E7%99%BD%E8%A1%A8%E6%A0%BC.xlsx'),
    'D:/A_TEST/空白表格.xlsx',
  );
  assert.equal(
    readableRef('file:///Users/me/My%20Docs/%E6%8A%A5%E5%91%8A.md'),
    '/Users/me/My Docs/报告.md',
  );
  assert.equal(
    readableRef('file://server/share/a%20b.txt'),
    '//server/share/a b.txt',
  );
});

test('相对路径与其它 scheme 不改变结构；非法转义保持原样', () => {
  assert.equal(
    readableRef('.workstudio/attachments/%E6%8A%A5%E5%91%8A.txt'),
    '.workstudio/attachments/报告.txt',
  );
  assert.equal(
    readableRef('sites://example.com/a%20b.md'),
    'sites://example.com/a b.md',
  );
  assert.equal(readableRef('https://example.com/a'), 'https://example.com/a');
  assert.equal(readableRef('literal%E0%A4%A'), 'literal%E0%A4%A');
  assert.equal(readableRef(''), '');
});

test('物化附件隐藏落盘前缀的时间戳与 uuid', () => {
  const ref =
    '.workstudio/attachments/1767849600000-0f8c2a1b-4c3d-4e5f-9a1b-2c3d4e5f6a7b-粘贴内容-20261229-130405.txt';
  assert.equal(
    readableFileLabel(ref),
    '.workstudio/attachments/粘贴内容-20261229-130405.txt',
  );
  // 普通文件路径不动
  assert.equal(
    readableFileLabel('file:///D:/A_TEST/report.md'),
    'D:/A_TEST/report.md',
  );
});
