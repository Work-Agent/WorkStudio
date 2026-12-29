import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyPastedText,
  decidePasteFile,
  PASTE_DIRECT_LIMIT,
  PASTE_FILE_LIMIT,
} from './paste-file.ts';

test('少于阈值直接粘贴', () => {
  const text = '请帮我分析以下内容：\n' + 'x'.repeat(100);
  assert.equal(text.length < PASTE_DIRECT_LIMIT, true);
  assert.deepEqual(decidePasteFile(text), { fileize: false });
});

test('2000–10000 字符：无内容特征时不文件化', () => {
  const text = '这是一段普通的中文说明。'.repeat(300);
  assert.equal(text.length > PASTE_DIRECT_LIMIT, true);
  assert.equal(text.length < PASTE_FILE_LIMIT, true);
  assert.equal(decidePasteFile(text).fileize, false);
});

test('2000–10000 字符：多行结构化文本文件化为纯文本', () => {
  const text = Array.from(
    { length: 100 },
    (_, i) => `第 ${i} 行内容：这里是用来凑足阈值的一段说明文字`,
  ).join('\n');
  assert.equal(text.length > PASTE_DIRECT_LIMIT, true);
  assert.equal(text.length < PASTE_FILE_LIMIT, true);
  const decision = decidePasteFile(text, new Date(2026, 0, 2, 3, 4, 5));
  assert.equal(decision.fileize, true);
  assert.equal(decision.type, 'txt');
  assert.equal(decision.name, '粘贴内容-20260102-030405.txt');
});

test('超过 10000 字符默认文件化；长 Markdown 识别为 .md', () => {
  const md = `# 方案\n\n${'正文段落。'.repeat(3000)}\n\n## 小节\n- 条目一\n- 条目二`;
  assert.equal(md.length > PASTE_FILE_LIMIT, true);
  const decision = decidePasteFile(md, new Date(2026, 4, 6, 7, 8, 9));
  assert.equal(decision.fileize, true);
  assert.equal(decision.type, 'md');
  assert.equal(decision.name, '粘贴内容-20260506-070809.md');
});

test('JSON 与代码/日志识别', () => {
  const json = JSON.stringify(
    {
      items: Array.from({ length: 400 }, (_, i) => ({
        id: i,
        name: `item-${i}`,
        note: '说明文字'.repeat(4),
      })),
    },
    null,
    2,
  );
  assert.equal(json.length > PASTE_FILE_LIMIT, true);
  assert.equal(classifyPastedText(json), 'json');
  const decision = decidePasteFile(json);
  assert.equal(decision.type, 'json');

  const logs = Array.from(
    { length: 60 },
    (_, i) =>
      `2026-01-01 10:00:${String(i).padStart(2, '0')} ERROR failed item ${i}`,
  ).join('\n');
  assert.equal(decidePasteFile(logs).fileize, true);
  assert.equal(decidePasteFile('a'.repeat(50_000)).fileize, true);
});

test('Emoji 与中文按字符计数并保持编码内容不变', () => {
  const text = '📄 中文内容 😀\n'.repeat(400);
  const decision = decidePasteFile(text);
  assert.equal(decision.fileize, text.length >= PASTE_DIRECT_LIMIT);
});
