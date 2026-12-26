import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import type { ParameterDefinition, TableInfo } from '../../vtsuite-core/src/telecommand/parameter-table.js';

type Scope = Pick<NativeModelScope, 'modelId' | 'rootPath'>;
export interface Table extends TableInfo { schemaVersion: 1; modelId: string; rows: ParameterDefinition[] }

export async function statOptional(file: string) {
  try { return await lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
export async function cacheFile(scope: Scope) {
  if (!scope.rootPath) throw new Error('请先为当前型号设置主目录');
  const directory = path.join(await realpath(scope.rootPath), '.vtsuite');
  const info = await statOptional(directory);
  if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new Error('型号配置目录必须是普通目录');
  return path.join(directory, 'parameter-table.json');
}

// Shared reader for UI and headless API. Parsing spreadsheets remains UI-only.
export class ParameterCache {
  private cache?: { file: string; stamp: string; table: Table };
  async load(modelId: string, file: string) {
    const info = await statOptional(file);
    if (!info) return undefined;
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('参数总表缓存必须是普通文件');
    const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/');
    if (this.cache?.file === file && this.cache.stamp === stamp && this.cache.table.modelId === modelId) return this.cache.table;
    const table = JSON.parse(await readFile(file, 'utf8')) as Table;
    if (table.modelId !== modelId) throw new Error('总表属于其他型号，请检查型号主目录');
    if (table.schemaVersion !== 1 || !table.revision || !Array.isArray(table.rows) || table.rows.length !== table.count)
      throw new Error('参数总表缓存无效，原文件已保留');
    this.cache = { file, stamp, table };
    return table;
  }

  invalidate() { this.cache = undefined; }
}
