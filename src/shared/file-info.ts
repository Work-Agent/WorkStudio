/**
 * 文件类型与大小展示（纯函数）：助手生成文件卡片的副标题与图标分组。
 */

export type FileBadge =
  | 'excel'
  | 'word'
  | 'ppt'
  | 'pdf'
  | 'md'
  | 'json'
  | 'text'
  | 'code'
  | 'image'
  | 'archive'
  | 'file';

export interface FileKind {
  /** 展示类型名，如「Excel 工作簿」。 */
  kind: string;
  badge: FileBadge;
}

const KINDS: Record<string, FileKind> = {
  xlsx: { kind: 'Excel 工作簿', badge: 'excel' },
  xls: { kind: 'Excel 工作簿', badge: 'excel' },
  xlsm: { kind: 'Excel 工作簿', badge: 'excel' },
  xlsb: { kind: 'Excel 工作簿', badge: 'excel' },
  csv: { kind: 'CSV 表格', badge: 'excel' },
  docx: { kind: 'Word 文档', badge: 'word' },
  doc: { kind: 'Word 文档', badge: 'word' },
  pptx: { kind: '演示文稿', badge: 'ppt' },
  ppt: { kind: '演示文稿', badge: 'ppt' },
  pdf: { kind: 'PDF 文档', badge: 'pdf' },
  md: { kind: 'Markdown 文档', badge: 'md' },
  markdown: { kind: 'Markdown 文档', badge: 'md' },
  mdown: { kind: 'Markdown 文档', badge: 'md' },
  mkd: { kind: 'Markdown 文档', badge: 'md' },
  json: { kind: 'JSON 文件', badge: 'json' },
  txt: { kind: '文本文件', badge: 'text' },
  text: { kind: '文本文件', badge: 'text' },
  log: { kind: '文本文件', badge: 'text' },
  ini: { kind: '文本文件', badge: 'text' },
  cfg: { kind: '文本文件', badge: 'text' },
  conf: { kind: '文本文件', badge: 'text' },
  env: { kind: '文本文件', badge: 'text' },
  yaml: { kind: '配置文件', badge: 'text' },
  yml: { kind: '配置文件', badge: 'text' },
  toml: { kind: '配置文件', badge: 'text' },
  html: { kind: '网页', badge: 'code' },
  htm: { kind: '网页', badge: 'code' },
  js: { kind: '代码文件', badge: 'code' },
  mjs: { kind: '代码文件', badge: 'code' },
  cjs: { kind: '代码文件', badge: 'code' },
  ts: { kind: '代码文件', badge: 'code' },
  tsx: { kind: '代码文件', badge: 'code' },
  jsx: { kind: '代码文件', badge: 'code' },
  py: { kind: '代码文件', badge: 'code' },
  java: { kind: '代码文件', badge: 'code' },
  go: { kind: '代码文件', badge: 'code' },
  rs: { kind: '代码文件', badge: 'code' },
  c: { kind: '代码文件', badge: 'code' },
  cpp: { kind: '代码文件', badge: 'code' },
  h: { kind: '代码文件', badge: 'code' },
  css: { kind: '代码文件', badge: 'code' },
  scss: { kind: '代码文件', badge: 'code' },
  sql: { kind: '代码文件', badge: 'code' },
  sh: { kind: '代码文件', badge: 'code' },
  bash: { kind: '代码文件', badge: 'code' },
  png: { kind: '图片', badge: 'image' },
  jpg: { kind: '图片', badge: 'image' },
  jpeg: { kind: '图片', badge: 'image' },
  gif: { kind: '图片', badge: 'image' },
  webp: { kind: '图片', badge: 'image' },
  bmp: { kind: '图片', badge: 'image' },
  svg: { kind: '图片', badge: 'image' },
  ico: { kind: '图片', badge: 'image' },
  zip: { kind: '压缩包', badge: 'archive' },
  rar: { kind: '压缩包', badge: 'archive' },
  '7z': { kind: '压缩包', badge: 'archive' },
  tar: { kind: '压缩包', badge: 'archive' },
  gz: { kind: '压缩包', badge: 'archive' },
};

const FALLBACK: FileKind = { kind: '文件', badge: 'file' };

/** 按文件名 / ref 的扩展名定展示类型；未知扩展名归「文件」。 */
export function fileKindOf(nameOrRef: string): FileKind {
  const clean = String(nameOrRef ?? '').split(/[?#]/, 1)[0] ?? '';
  let name = clean;
  try {
    name = decodeURIComponent(clean);
  } catch {
    /* 保持原样 */
  }
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return FALLBACK;
  const ext = base.slice(dot + 1).toLowerCase();
  return KINDS[ext] ?? FALLBACK;
}

/** 字节数 → 人类可读大小（与资源管理器口径一致：KB/MB/GB，保留一位小数）。 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const rounded = value >= 100 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${units[index]}`;
}
