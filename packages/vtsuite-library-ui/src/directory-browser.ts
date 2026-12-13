import path from 'node:path';
import { lstat, opendir, realpath } from 'node:fs/promises';
import type { Source } from '../../vtsuite-library/src/types.js';
import { isLooseCommand } from './registered-directory.js';
import { COMMAND_CATEGORY, RECORDING_SUBDIRECTORY, isRecordingSidecar, resourceCategory } from '../../vtsuite-library/src/resource-kinds.js';
import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';

export interface DirectoryBrowseChild {
  browseId: string;
  name: string;
  directory: boolean;
  relativePath: string;
  resourceId?: string;
  registeredSourceId?: string;
  recordings?: boolean;
}

export interface DirectoryBrowsePage {
  status: 'OK';
  children: DirectoryBrowseChild[];
  totalChildren: number;
  nextCursor: string | null;
}

export class DirectoryBrowseError extends Error {
  constructor(readonly status: 'INVALID_ARGUMENT' | 'OUTSIDE_REGISTERED_SCOPE' | 'NOT_FOUND' | 'PERMISSION_DENIED', message: string) {
    super(message);
  }
}

function normalizeRelativePath(value: unknown): string[] {
  if (value === undefined || value === '') return [];
  if (typeof value !== 'string' || value.length > 8192 || value.includes('\0')) {
    throw new DirectoryBrowseError('INVALID_ARGUMENT', '目录相对路径无效。');
  }
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || path.posix.isAbsolute(normalized)) {
    throw new DirectoryBrowseError('OUTSIDE_REGISTERED_SCOPE', '目录相对路径不能离开已登记目录。');
  }
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new DirectoryBrowseError('OUTSIDE_REGISTERED_SCOPE', '目录相对路径不能离开已登记目录。');
  }
  return parts;
}

function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function directoryAccessError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') return new DirectoryBrowseError('PERMISSION_DENIED', 'Host 无权读取此目录。');
  if (code === 'ENOENT' || code === 'ENOTDIR') return new DirectoryBrowseError('NOT_FOUND', '此目录已移动或删除。');
  if (code === 'ELOOP') return new DirectoryBrowseError('OUTSIDE_REGISTERED_SCOPE', '目录路径包含循环链接。');
  return undefined;
}

function normalizedAbsolutePath(value: string) {
  return path.normalize(value).replaceAll('\\', '/').replace(/\/$/, '').toLocaleLowerCase('en-US');
}

function compareName(left: string, right: string) {
  return left.localeCompare(right, 'zh-CN', { sensitivity: 'base' }) || left.localeCompare(right, 'zh-CN');
}

function compareChild(left: Pick<DirectoryBrowseChild, 'directory' | 'name'>, right: Pick<DirectoryBrowseChild, 'directory' | 'name'>) {
  return Number(right.directory) - Number(left.directory) || compareName(left.name, right.name);
}

function encodeCursor(child: Pick<DirectoryBrowseChild, 'directory' | 'name'>) {
  return Buffer.from(JSON.stringify([child.directory, child.name]), 'utf8').toString('base64url');
}

function browseIdentity(sourceId: string, relativePath: string) {
  return 'vtd1.' + Buffer.from(JSON.stringify([sourceId, relativePath]), 'utf8').toString('base64url');
}

function decodeCursor(value: unknown): { directory: boolean; name: string } | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 512) throw new DirectoryBrowseError('INVALID_ARGUMENT', '目录分页游标无效。');
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'boolean' || typeof parsed[1] !== 'string' || !parsed[1]) throw new Error('Invalid cursor');
    return { directory: parsed[0], name: parsed[1] };
  } catch {
    throw new DirectoryBrowseError('INVALID_ARGUMENT', '目录分页游标无效。');
  }
}

export async function listRegisteredDirectoryChildren(input: {
  source: Source;
  modelRoot?: string;
  recordings?: boolean;
  relativePath?: unknown;
  cursor?: unknown;
  limit?: unknown;
  registeredSources: readonly Source[];
  signal: AbortSignal;
}): Promise<DirectoryBrowsePage> {
  const { source, signal } = input;
  if (source.type !== 'directory') throw new DirectoryBrowseError('INVALID_ARGUMENT', '请选择已登记目录。');

  const parts = normalizeRelativePath(input.relativePath);
  const cursor = decodeCursor(input.cursor);
  const limit = input.limit === undefined ? 100 : input.limit;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new DirectoryBrowseError('INVALID_ARGUMENT', '目录分页数量必须是 1 到 500 的整数。');
  }

  signal.throwIfAborted();
  const root = await sourceRoot(source, signal);
  const registeredByPath = new Map<string, Source[]>();
  for (const candidate of input.registeredSources) {
    if (candidate.modelId !== source.modelId) continue;
    const key = `${candidate.modelId}\0${normalizedAbsolutePath(candidate.absolutePath)}`;
    const matches = registeredByPath.get(key) ?? [];
    matches.push(candidate);
    registeredByPath.set(key, matches);
  }

  const category = resourceCategory(source);
  const managedRoot = (folder: string) => !!input.modelRoot && !parts.length
    && path.relative(path.join(input.modelRoot, folder), source.absolutePath) === '';
  const managedCommands = category === COMMAND_CATEGORY && managedRoot(COMMAND_CATEGORY);
  const managedData = category === '试验数据' && managedRoot('数据');

  async function readDirectory(parts: string[]) {
    let target = root;
    for (const part of parts) {
      signal.throwIfAborted();
      target = path.join(target, part);
      let info;
      try { info = await lstat(target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
          throw new DirectoryBrowseError('NOT_FOUND', '此目录已移动或删除。');
        }
        if ((error as NodeJS.ErrnoException).code === 'EACCES' || (error as NodeJS.ErrnoException).code === 'EPERM') {
          throw new DirectoryBrowseError('PERMISSION_DENIED', 'Host 无权读取此目录。');
        }
        throw error;
      }
      if (info.isSymbolicLink()) throw new DirectoryBrowseError('OUTSIDE_REGISTERED_SCOPE', '不允许通过符号链接或 Junction 浏览目录。');
      if (!info.isDirectory()) throw new DirectoryBrowseError('NOT_FOUND', '相对路径中的一项不是文件夹。');
      let resolved: string;
      try { resolved = await realpath(target); }
      catch (error) { throw directoryAccessError(error) ?? error; }
      if (!inside(root, resolved)) throw new DirectoryBrowseError('OUTSIDE_REGISTERED_SCOPE', '目录真实路径超出已登记范围。');
      target = resolved;
    }

    const entries: DirectoryBrowseChild[] = [];
    let directory;
    try { directory = await opendir(target); }
    catch (error) { throw directoryAccessError(error) ?? error; }
    try {
      for await (const child of directory) {
        signal.throwIfAborted();
        if (child.isSymbolicLink() || (!child.isDirectory() && !child.isFile())) continue;
        if (isRecordingSidecar(child.name, child.isDirectory())) continue;
        const relativeChildPath = [...parts, child.name].join('/');
        const childPath = path.join(target, child.name);
        const matches = registeredByPath.get(`${source.modelId}\0${normalizedAbsolutePath(childPath)}`);
        const registered = matches?.find(candidate => resourceCategory(candidate) === category);
        if (matches && !registered) continue;
        if (managedCommands && registered && isLooseCommand(registered)) continue;
        entries.push({
          browseId: browseIdentity(source.id, relativeChildPath),
          name: child.name,
          directory: child.isDirectory(),
          relativePath: relativeChildPath,
          ...(!child.isDirectory() ? { resourceId: resourceId(source.id, relativeChildPath) } : {}),
          ...(registered ? { registeredSourceId: registered.id } : {}),
        });
      }
    } catch (error) { throw directoryAccessError(error) ?? error; }
    return entries;
  }

  let entries = await readDirectory(parts);
  if (managedData) {
    const database = entries.find(child => child.directory && child.name.toLowerCase() === RECORDING_SUBDIRECTORY);
    const sqlite = new Set(entries.filter(child => !child.directory && /\.sqlite$/i.test(child.name))
      .map(child => child.name.toLowerCase()));
    const legacy = entries.filter(child => !child.directory
      && sqlite.has(child.name.toLowerCase().replace(/\.protocol\.json$/, '.sqlite')));
    if (input.recordings) {
      entries = database ? await readDirectory([database.name]) : [];
      const names = new Set(entries.map(child => child.name.toLowerCase()));
      for (const file of legacy) {
        if (names.has(file.name.toLowerCase())) file.name += '（旧目录）';
        entries.push(file);
      }
    } else if (database || legacy.length) {
      const hidden = new Set([...legacy, database]);
      entries = entries.filter(child => !hidden.has(child));
      entries.push({
        browseId: browseIdentity(source.id, '\0recordings'), recordings: true,
        directory: true, name: '数据库', relativePath: '',
      });
    }
  }
  entries.sort(compareChild);

  let start = 0;
  if (cursor) {
    const next = entries.findIndex(child => compareChild(child, cursor) > 0);
    start = next === -1 ? entries.length : next;
  }
  const children = entries.slice(start, start + limit);
  const last = children.at(-1);
  const nextCursor = last && start + children.length < entries.length ? encodeCursor(last) : null;
  return { status: 'OK', children, totalChildren: entries.length, nextCursor };
}
