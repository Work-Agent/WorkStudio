/**
 * 工作区文件适配器：file:// ref ↔ 工作区目录。
 *
 * 只做枚举、读取与写入；不解释格式，也不做 codec / presenter。
 * 路径必须落在工作区根内；只有用户显式附加的工作区外文件（allowRead）
 * 才能作为读操作的例外。
 */

import { callingWorkspace } from '../workspace-context.ts';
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
/** 技能目录等只读放开目录的单次读取上限：超长资源直接省略，避免把上下文挤爆。 */
const MAX_ALLOWED_DIR_READ_BYTES = 1024 * 1024;

export class WorkspaceFiles implements ResourceAdapter {
  private root: string;
  /** 没有工作区来源的宿主操作可读取已登记目录。 */
  private roots: string[];
  /** 用户显式附加的工作区外文件：只放开这些路径的读取。 */
  private readonly allowed = new Map<string, Set<string>>();
  /** 只读放开的目录集（技能目录）：目录内可读，越界/符号链外逃仍拒。 */
  private readonly allowedDirs = new Map<string, Set<string>>();

  constructor(
    root: string,
    private readonly sitesDir?: (id: string) => string,
  ) {
    this.root = resolve(root);
    this.roots = [this.root];
  }

  forgetWorkspace(id: string): void {
    this.allowed.delete(id);
    this.allowedDirs.delete(id);
  }

  /** 登记附件路径：工作区外文件只有被用户附加过才可读。 */
  allowRead(workspaceId: string, paths: readonly string[]): void {
    const allowed = this.allowed.get(workspaceId) ?? new Set<string>();
    for (const path of paths) allowed.add(resolve(path));
    this.allowed.set(workspaceId, allowed);
  }

  /** 整目录只读放开（技能目录）：替换旧集合，路径限制在目录内。 */
  setReadDirs(workspaceId: string, dirs: readonly string[]): void {
    this.allowedDirs.set(workspaceId, new Set(dirs.map((dir) => resolve(dir))));
  }

  /** 命中的允许目录；只认目录内路径。 */
  private allowedDirOf(workspaceId: string, absolute: string): string | null {
    const dirs = this.allowedDirs.get(workspaceId);
    if (!dirs) return null;
    for (const dir of dirs) if (isWithin(dir, absolute)) return dir;
    return null;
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
    const scope = callingWorkspace();
    const allowedDir = scope ? this.allowedDirOf(scope.id, path) : null;
    if (allowedDir && info.size > MAX_ALLOWED_DIR_READ_BYTES) {
      return [
        {
          locator: ref,
          title: basename(path),
          bytes: info.size,
          truncated: true,
          note: `技能资源超过 ${Math.round(MAX_ALLOWED_DIR_READ_BYTES / 1024)}KB，已省略内容`,
        },
      ];
    }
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
    await this.checkLocal(ref, 'write');
    const path = this.pathOf(ref, 'write');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  /**
   * 按调用方的工作区解析读写路径，显式附件只在所属工作区开放读取。
   */
  private pathOf(ref: string, access: 'read' | 'write' = 'write'): string {
    const absolute = this.absoluteOf(ref);
    if (access === 'write') {
      if (!isWithin(callingWorkspace()?.path ?? this.root, absolute)) {
        throw new CallFailure('denied', `路径不在工作区：${ref}`);
      }
      return absolute;
    }
    const scope = callingWorkspace();
    const known = scope
      ? isWithin(scope.path, absolute) ||
        (this.sitesDir && isWithin(this.sitesDir(scope.id), absolute))
      : this.roots.some((root) => isWithin(root, absolute));
    const allowedDir =
      scope && access === 'read' ? this.allowedDirOf(scope.id, absolute) : null;
    if (
      !known &&
      !(scope && this.allowed.get(scope.id)?.has(absolute)) &&
      !allowedDir
    ) {
      throw new CallFailure('denied', `路径不在工作区：${ref}`);
    }
    return absolute;
  }

  /** 在格式插件或原生浏览器接手文件之前核对实际目录，包含符号链接。 */
  async checkLocal(ref: string, access: 'read' | 'write'): Promise<void> {
    const scope = callingWorkspace();
    if (!scope || !isLocalRef(ref)) return;
    const path = this.pathOf(ref, access);
    if (access === 'read' && this.allowed.get(scope.id)?.has(path)) return;
    const allowedRoot =
      access === 'read' ? this.allowedDirOf(scope.id, path) : null;
    if (allowedRoot) {
      // 目录内路径：以该目录为根校验真实路径，防符号链逃到目录外。
      const actualAllowed = await realpath(allowedRoot).catch(() => null);
      if (!actualAllowed) {
        throw new CallFailure('denied', `路径不在允许目录：${ref}`);
      }
      let current = path;
      while (true) {
        try {
          const resolved = await realpath(current);
          if (!isWithin(actualAllowed, resolved)) {
            throw new CallFailure('denied', `路径不在允许目录：${ref}`);
          }
          return;
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
            current === dirname(current) ||
            current === resolve(allowedRoot)
          )
            throw error;
          if (await lstat(current).catch(() => null))
            throw new CallFailure('denied', '目标链接不可用');
          current = dirname(current);
        }
      }
    }
    const sites = this.sitesDir?.(scope.id);
    const root =
      access === 'read' && sites && isWithin(sites, path) ? sites : scope.path;
    const actualRoot = await realpath(root);
    let current = path;
    while (true) {
      try {
        const resolved = await realpath(current);
        if (!isWithin(actualRoot, resolved))
          throw new CallFailure('denied', `路径不在工作区：${ref}`);
        return;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          current === dirname(current) ||
          current === resolve(root)
        )
          throw error;
        if (await lstat(current).catch(() => null))
          throw new CallFailure('denied', '目标链接不可用');
        current = dirname(current);
      }
    }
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
    return isAbsolute(ref)
      ? resolve(ref)
      : resolve(callingWorkspace()?.path ?? this.root, ref);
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
