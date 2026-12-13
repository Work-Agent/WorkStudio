/**
 * 工作区文件适配器：file:// ref ↔ 工作区目录。
 *
 * 只做枚举、读取与写入；不解释格式，也不做 codec / presenter。
 * 路径必须落在工作区根内；只有用户显式附加的工作区外文件（allowRead）
 * 才能作为读操作的例外。
 */

import type { Stats } from 'node:fs';
import {
  mkdir,
  lstat,
  readFile,
  readdir,
  rename,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CallFailure } from '../contract.ts';
import { MAX_IMAGE_BYTES, imageMimeOf, imageSizeOf } from './image-bytes.ts';
import { searchable } from './listing.ts';
import type {
  Entry,
  Item,
  ListOptions,
  ReadOptions,
  ResourceAdapter,
} from './resource.ts';

const MAX_ITEMS = 500;
const MAX_GREP_BYTES = 4 * 1024 * 1024;

export class WorkspaceFiles implements ResourceAdapter {
  private root: string;
  /** 已登记的工作区根：读操作可跨工作区（多窗口并行）。 */
  private roots: string[];
  /** 用户显式附加的工作区外文件：只放开这些路径的读取。 */
  private readonly allowed = new Set<string>();

  constructor(root: string) {
    this.root = resolve(root);
    this.roots = [this.root];
  }

  /** 登记附件路径：工作区外文件只有被用户附加过才可读。 */
  allowRead(paths: readonly string[]): void {
    for (const path of paths) this.allowed.add(resolve(path));
  }

  /** 工作区切换：只换根，不重建适配器。 */
  setRoot(root: string): void {
    this.root = resolve(root);
  }

  setRoots(roots: readonly string[]): void {
    this.roots = roots.map((root) => resolve(root));
  }

  refOf(path: string): string {
    return pathToFileURL(resolve(path)).toString();
  }

  /**
   * 本地 ref 归一：`file://`、工作区相对路径、绝对路径 → 绝对 `file://`。
   * 其它协议（`sites://`、`work://`、`plugin:` 等）原样返回，由认领它的域解释。
   *
   * 页面地址与命令参数都从这里过：同一份文件只有一种写法，标签身份、
   * 订阅 key 与插件拿到的 ref 才不会各写各的。
   */
  canonical(ref: string): string {
    if (!isLocalRef(ref)) return ref;
    try {
      return this.refOf(this.absoluteOf(ref));
    } catch {
      // 形如本地路径但解析不了（畸形 file://）：保留原样，让实际使用它的
      // 域/插件给出具体错误，归一本身不接管校验。
      return ref;
    }
  }

  async ls(ref: string, options: ListOptions = {}): Promise<Entry[]> {
    const path = this.pathOf(ref, 'read');
    const info = await stat(path).catch(() => null);
    if (!info?.isDirectory()) return [];
    const names = await readdir(path);
    const bounded = names.slice(
      0,
      Math.min(options.limit ?? MAX_ITEMS, MAX_ITEMS),
    );
    const result: Entry[] = [];
    for (const name of bounded) {
      const child = join(path, name);
      const childInfo = await stat(child).catch(() => null);
      if (!childInfo) continue;
      result.push({
        name,
        type: childInfo.isDirectory()
          ? 'dir'
          : childInfo.isFile()
            ? 'file'
            : 'other',
        ...(childInfo.isFile() ? { size: childInfo.size } : {}),
        modifiedAt: childInfo.mtimeMs,
        ref: this.refOf(child),
      });
    }
    return result;
  }

  async listForContentIndex(ref: string, after: string): Promise<Entry[]> {
    const path = await this.indexPath(ref);
    const children = (await readdir(path, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.name > after &&
          searchable(entry.name) &&
          (entry.isDirectory() || entry.isFile()),
      )
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .slice(0, MAX_ITEMS);
    const result: Entry[] = [];
    for (const child of children) {
      const childPath = join(path, child.name);
      const info = await lstat(childPath).catch(() => null);
      result.push({
        name: child.name,
        type: info?.isDirectory() ? 'dir' : info?.isFile() ? 'file' : 'other',
        ref: this.refOf(childPath),
        ...(info?.isFile()
          ? { size: info.size, modifiedAt: info.mtimeMs }
          : {}),
      });
    }
    return result;
  }

  async projectText(ref: string): Promise<Item[]> {
    const path = await this.indexPath(ref);
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_GREP_BYTES) {
      return [{ locator: ref, segments: [], partial: true }];
    }
    const bytes = await readFile(path);
    if (bytes.includes(0)) return [{ locator: ref, segments: [] }];
    const lines = decodeText(bytes).split(/\r?\n/);
    const limit = Math.min(lines.length, 250_000);
    return [
      {
        locator: ref,
        partial: limit < lines.length,
        segments: lines
          .slice(0, limit)
          .flatMap((text, i) =>
            text.trim()
              ? [{ locator: `${ref}#L${i + 1}`, text, line: i + 1 }]
              : [],
          ),
      },
    ];
  }

  async assertIndexFile(ref: string): Promise<void> {
    const path = await this.indexPath(ref);
    if (!(await lstat(path)).isFile()) {
      throw new CallFailure('not_found', `索引目标不是普通文件：${ref}`);
    }
  }

  private async indexPath(ref: string): Promise<string> {
    const path = this.pathOf(ref, 'read');
    const root = this.roots
      .filter((entry) => isWithin(entry, path))
      .sort((a, b) => b.length - a.length)[0];
    if (!root) throw new CallFailure('denied', `路径不在工作区：${ref}`);
    const [resolved, resolvedRoot] = await Promise.all([
      realpath(path),
      realpath(root),
    ]);
    if (!isWithin(resolvedRoot, resolved)) {
      throw new CallFailure('denied', `路径不在工作区：${ref}`);
    }
    return path;
  }

  async find(ref: string, query: string): Promise<Entry[]> {
    const root = this.pathOf(ref, 'read');
    const searchPath = (value: string): string =>
      sep === '\\' ? value.replace(/\\/g, '/') : value;
    const matcher = globToRegExp(searchPath(query));
    const result: Entry[] = [];
    await this.walk(root, async (path, info) => {
      if (result.length >= MAX_ITEMS) return false;
      const name = basename(path);
      if (!matcher.test(name) && !matcher.test(searchPath(path))) return true;
      result.push({
        name,
        type: info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other',
        ...(info.isFile() ? { size: info.size } : {}),
        modifiedAt: info.mtimeMs,
        ref: this.refOf(path),
      });
      return true;
    });
    return result;
  }

  async read(ref: string, options: ReadOptions = {}): Promise<Item[]> {
    const path = this.pathOf(ref, 'read');
    const info = await stat(path).catch(() => null);
    if (!info?.isFile())
      throw new CallFailure('not_found', `文件不存在：${ref}`);
    const bytes = await readFile(path);
    // 图像不走文本解码：PNG 被当 utf-8 切片是有损的，这里先认字节。
    const mime = imageMimeOf(bytes);
    if (mime) {
      const size = imageSizeOf(bytes);
      const head = {
        locator: ref,
        title: basename(path),
        mimeType: mime,
        bytes: bytes.byteLength,
        ...(size ? { width: size.width, height: size.height } : {}),
      };
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        return [
          {
            ...head,
            note: `图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB，已省略内容`,
          },
        ];
      }
      return [
        {
          ...head,
          image: {
            data: Buffer.from(bytes).toString('base64'),
            mimeType: mime,
          },
        },
      ];
    }
    const text = decodeText(bytes);
    const lines = text.split('\n');
    const offset = Math.max(0, (options.offset ?? 1) - 1);
    const limit = Math.max(1, Math.min(options.limit ?? 200, 2000));
    const content = lines.slice(offset, offset + limit).join('\n');
    return [
      {
        locator: `${ref}#L${offset + 1}`,
        text: content,
        ...(text.length !== content.length
          ? { truncated: true, totalLines: lines.length }
          : {}),
      },
    ];
  }

  async grep(ref: string, query: string): Promise<Item[]> {
    const root = this.pathOf(ref, 'read');
    const regex = new RegExp(query, 'i');
    const result: Item[] = [];
    await this.walk(root, async (path, info) => {
      if (!info.isFile() || info.size > MAX_GREP_BYTES) return true;
      const bytes = await readFile(path).catch(() => null);
      if (!bytes || bytes.includes(0)) return true;
      const text = decodeText(bytes);
      const lines = text.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!regex.test(line)) continue;
        result.push({
          locator: `${this.refOf(path)}#L${index + 1}`,
          ref: this.refOf(path),
          line: index + 1,
          snippet: line.slice(0, 240),
        });
        if (result.length >= MAX_ITEMS) return false;
      }
      return true;
    });
    return result;
  }

  /** 重命名同目录下的条目；只允许可写根内的路径。 */
  async renameRef(ref: string, name: string): Promise<{ ref: string }> {
    const value = name.trim();
    if (!value || value === '.' || value === '..' || /[\\/]/.test(value)) {
      throw new CallFailure('invalid', `文件名不合法：${name}`);
    }
    const path = this.pathOf(ref, 'write');
    const target = join(dirname(path), value);
    if (target === path) return { ref };
    if (!isWithin(dirname(path), target)) {
      throw new CallFailure('denied', `不能移出当前目录：${name}`);
    }
    const exists = await stat(target).catch(() => null);
    if (exists) throw new CallFailure('invalid', `同名已存在：${value}`);
    await rename(path, target);
    return { ref: this.refOf(target) };
  }

  /** 删除条目；目录递归删除，只在可写根内生效。 */
  async removeRef(ref: string): Promise<void> {
    const path = this.pathOf(ref, 'write');
    await rm(path, { recursive: true, force: false });
  }

  async readBytes(ref: string): Promise<Uint8Array> {
    return readFile(this.pathOf(ref, 'read'));
  }

  async writeBytes(ref: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathOf(ref, 'write');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  /**
   * 读操作认所有已登记工作区，外加用户显式附加的外部文件；
   * 写操作只认当前工作区。
   */
  private pathOf(ref: string, access: 'read' | 'write' = 'write'): string {
    const absolute = this.absoluteOf(ref);
    if (access === 'write') {
      if (!isWithin(this.root, absolute)) {
        throw new CallFailure('denied', `路径不在工作区：${ref}`);
      }
      return absolute;
    }
    const known = this.roots.some((root) => isWithin(root, absolute));
    if (!known && !this.allowed.has(absolute)) {
      throw new CallFailure('denied', `路径不在工作区：${ref}`);
    }
    return absolute;
  }

  /** ref 可以是 file:// 地址，也可以是工作区相对路径或绝对路径。 */
  private absoluteOf(ref: string): string {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) {
      try {
        return resolve(fileURLToPath(ref));
      } catch {
        throw new CallFailure('invalid', `不是 file:// 地址：${ref}`);
      }
    }
    return isAbsolute(ref) ? resolve(ref) : resolve(this.root, ref);
  }

  private async walk(
    root: string,
    visit: (path: string, info: Stats) => Promise<boolean>,
  ): Promise<boolean> {
    const info = await stat(root).catch(() => null);
    if (!info) return true;
    if (!info.isDirectory()) return visit(root, info);
    const names = await readdir(root).catch(() => []);
    for (const name of names) {
      if (!searchable(name)) continue;
      const path = join(root, name);
      const child = await lstat(path).catch(() => null);
      if (!child || child.isSymbolicLink()) continue;
      if (!(await visit(path, child))) return false;
      if (child.isDirectory() && !(await this.walk(path, visit))) return false;
    }
    return true;
  }
}

function isWithin(root: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  const rel = relative(root, path);
  // Windows 的不同盘符或共享目录会返回绝对路径。
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * 本地引用：没有协议前缀的路径，或 `file://`、Windows 盘符路径。
 * `sites://`、`work://`、`web:` 这类交给各自的域，不在这里改写。
 */
function isLocalRef(ref: string): boolean {
  if (!ref) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(ref);
  if (!scheme) return true;
  if (scheme[1]!.toLowerCase() === 'file') return true;
  // `D:\x` / `D:/x` 也会被上一个正则当成协议，按盘符路径放行。
  return /^[a-z]:[\\/]/i.test(ref);
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}
