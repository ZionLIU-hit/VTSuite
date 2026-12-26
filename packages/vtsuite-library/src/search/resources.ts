import { createSearchMatcher } from './matcher.js';
import path from 'node:path';
import { lstat, realpath, opendir } from 'node:fs/promises';
import { type Source, type Resource, fail, checkSignal, errorResult, integer } from '../types.js';
import { CatalogService } from '../catalog/catalog.js';
import { isMasterManifest, MasterCommandPaths } from './master-commands.js';
import { isRecordingSidecar } from '../resource-kinds.js';

export function resourceId(sourceId: string, relativePath: string) {
  return 'vts1.' + Buffer.from(JSON.stringify([sourceId, relativePath.replaceAll('\\', '/')])).toString('base64url');
}
export function decodeResourceId(id: string): [string, string] {
  if (typeof id !== 'string' || !id.startsWith('vts1.') || id.length > 48000) fail('INVALID_RESOURCE_ID', 'resourceId 无效，请重新搜索获取。');
  let parts: unknown;
  try { parts = JSON.parse(Buffer.from(id.slice(5), 'base64url').toString('utf8')); } catch { return fail('INVALID_RESOURCE_ID', 'resourceId 无效，请重新搜索获取。'); }
  if (!Array.isArray(parts) || parts.length !== 2 || parts.some(p => typeof p !== 'string') || !parts[0]) fail('INVALID_RESOURCE_ID', 'resourceId 无效。');
  const [sourceId, relative] = parts as [string, string];
  if (relative && (relative.includes('\\') || relative.includes(':') || relative.includes('\0') || path.isAbsolute(relative) || relative.split('/').some(p => !p || p === '..' || p === '.'))) fail('OUTSIDE_REGISTERED_SCOPE', '相对路径不在登记范围内。');
  return [sourceId, relative];
}
function inside(root: string, target: string) {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
export async function sourceRoot(source: Pick<Source, 'absolutePath' | 'type'>, signal: AbortSignal) {
  checkSignal(signal);
  let info;
  try { info = await lstat(source.absolutePath); }
  catch (e) { if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code || '')) fail('SOURCE_MISSING', '登记来源暂时不可访问；登记已保留。'); throw e; }
  if (info.isSymbolicLink()) fail('OUTSIDE_REGISTERED_SCOPE', '登记来源已被替换为符号链接或 Junction。');
  if ((source.type === 'file' && !info.isFile()) || (source.type === 'directory' && !info.isDirectory())) fail('SOURCE_MISSING', '登记来源类型已变化，请更新登记路径。');
  return realpath(source.absolutePath);
}
async function checkedFile(root: string, rel: string, signal: AbortSignal) {
  const target = rel ? path.resolve(root, ...rel.split('/')) : root;
  if (!inside(root, target)) fail('OUTSIDE_REGISTERED_SCOPE', '文件不在登记范围内。');
  // Junctions and file symlinks are skipped even when they point back into the root.
  let cursor = root;
  if (rel) for (const part of rel.split('/')) {
    checkSignal(signal); cursor = path.join(cursor, part);
    if ((await lstat(cursor)).isSymbolicLink()) fail('OUTSIDE_REGISTERED_SCOPE', '不允许通过符号链接或 Junction 访问资料。');
  }
  const actual = await realpath(target);
  if (!inside(root, actual)) fail('OUTSIDE_REGISTERED_SCOPE', '真实文件路径超出登记范围。');
  const info = await lstat(actual);
  if (!info.isFile()) fail('NOT_FOUND', '目标不是普通文件。');
  checkSignal(signal);
  return { actual, info };
}
export async function stableResourceId(source: Pick<Source, 'id' | 'absolutePath' | 'type' | 'resourceKind'>, relativePath: string, signal: AbortSignal) {
  if (source.type !== 'directory' || source.resourceKind !== 'command_library') return resourceId(source.id, relativePath);
  const root = await sourceRoot(source, signal);
  const { identity, physical } = await new MasterCommandPaths().resolve(source, root, relativePath, signal);
  if (identity !== physical) await checkedFile(root, physical, signal);
  return resourceId(source.id, identity);
}
export async function validateResource(source: Source, rel: string, signal: AbortSignal, paths = new MasterCommandPaths()): Promise<Resource> {
  const root = await sourceRoot(source, signal);
  if (source.type === 'file' && rel !== '' || source.type === 'directory' && rel === '') fail('OUTSIDE_REGISTERED_SCOPE', 'resourceId 与来源类型不匹配。');
  const { identity, physical } = await paths.resolve(source, root, rel, signal);
  const { actual, info } = await checkedFile(root, physical, signal);
  return { resourceId: resourceId(source.id, identity), sourceId: source.id, modelId: source.modelId, filename: path.basename(actual), relativePath: physical,
    absolutePath: actual, extension: path.extname(actual).toLowerCase().slice(1), size: info.size, modifiedAt: info.mtime.toISOString(), exists: true };
}
export class ResourceResolver {
  constructor(readonly catalog: CatalogService) {}
  async resolve(id: string, signal: AbortSignal) {
    const [sid, rel] = decodeResourceId(id);
    const data = await this.catalog.load(signal);
    const source = data.sources.find(s => s.id === sid) || fail('NOT_FOUND', '来源已取消登记或 resourceId 无效。');
    return validateResource(source, rel, signal);
  }
}
export interface SearchLimits { maxEntries: number; maxDepth: number; timeoutMs: number }
export class ResourceSearchService {
  constructor(readonly catalog: CatalogService, readonly limits: SearchLimits = { maxEntries: 50000, maxDepth: 12, timeoutMs: 15000 }) {}
  async search(args: { query: string; modelId?: string; sourceId?: string; limit?: number; offset?: number }, signal: AbortSignal, snapshot?: import("../types.js").Catalog) {
    const limit = integer(args.limit, 30, 1, 100, 'limit');
    const offset = integer(args.offset, 0, 0, 100000, 'offset');
    let matches = 0;
    const data = snapshot ?? await this.catalog.load(signal);
    if (args.modelId && !data.models.some(m => m.id === args.modelId)) fail('NOT_FOUND', '型号不存在。');
    if (args.sourceId && !data.sources.some(s => s.id === args.sourceId && (!args.modelId || s.modelId === args.modelId))) fail('NOT_FOUND', '指定范围中没有此资料来源。');
    const sources = data.sources.filter(s => (!args.modelId || s.modelId === args.modelId) && (!args.sourceId || s.id === args.sourceId));
    const results: Resource[] = [], warnings: { sourceId: string; status: string; message: unknown }[] = [];
    const reasons = new Set<string>();
    const deadline = Date.now() + this.limits.timeoutMs;
    let visited = 0;
    const stop = () => {
      checkSignal(signal);
      if (visited >= this.limits.maxEntries) reasons.add('MAX_ENTRIES');
      if (Date.now() >= deadline) reasons.add('TIMEOUT');
      if (results.length >= limit) reasons.add('MAX_RESULTS');
      return reasons.has('MAX_ENTRIES') || reasons.has('TIMEOUT') || reasons.has('MAX_RESULTS');
    };
    const paths = new MasterCommandPaths();
    const matchesQuery = createSearchMatcher(args.query);
    const add = async (s: Source, rel: string) => {
      if (isMasterManifest(s, rel) || !matchesQuery([s.displayName, s.category, ...s.tags, rel, path.basename(s.absolutePath)])) return;
      if (matches++ >= offset) results.push(await validateResource(s, rel, signal, paths));
    };
    const report = (s: Source, error: unknown) => {
      checkSignal(signal); const e = errorResult(error); reasons.add('UNAVAILABLE_ENTRY');
      if (warnings.length < 25) warnings.push({ sourceId: s.id, status: e.status, message: e.message });
    };
    const walk = async (s: Source, dir: string, rel: string, depth: number): Promise<void> => {
      if (stop()) return;
      const entries = await opendir(dir);
      for await (const entry of entries) {
        if (stop()) break;
        visited++;
        if (entry.name === '.git' || entry.name.startsWith('~$') || entry.isSymbolicLink() || isRecordingSidecar(entry.name, entry.isDirectory())) continue;
        const next = rel ? rel + '/' + entry.name : entry.name;
        try {
          if (entry.isDirectory()) {
            if (depth >= this.limits.maxDepth) { reasons.add('MAX_DEPTH'); continue; }
            const child = path.join(dir, entry.name);
            if ((await lstat(child)).isSymbolicLink()) continue;
            await walk(s, child, next, depth + 1);
          } else if (entry.isFile()) await add(s, next);
        } catch (e) { report(s, e); }
      }
    };
    for (const s of sources) {
      if (stop()) break;
      try {
        if (isRecordingSidecar(path.basename(s.absolutePath), s.type === 'directory')) continue;
        const root = await sourceRoot(s, signal);
        if (s.type === 'file') { visited++; await add(s, ''); } else await walk(s, root, '', 0);
      }
      catch (e) { report(s, e); }
    }
    checkSignal(signal);
    return { status: reasons.size ? 'PARTIAL_RESULT' : 'OK', results, nextOffset: reasons.has('MAX_RESULTS') ? offset + results.length : null, visited, partial: reasons.size > 0, truncated: reasons.size > 0, reasons: [...reasons], warnings };
  }
}
