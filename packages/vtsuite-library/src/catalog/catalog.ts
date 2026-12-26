import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { readFile, mkdir, open, rename, rm, lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { isScalar, parseDocument } from 'yaml';
import { type Catalog, type Model, type Source, checkSignal, fail, text, tags } from '../types.js';
import { RESOURCE_KINDS, parseResourceKind, sourceResourceKind } from '../resource-kinds.js';

export function defaultCatalogPath() {
  return path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'VTSuite', 'library', 'catalog.json');
}

function unquoteYamlString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

// Accept only literal paths and the two historical LOCALAPPDATA forms.
// Never evaluate a Profile's JavaScript tag, even for the current Profile.
export function resolveCatalogScalar(value: unknown, localAppData: string): string | undefined {
  if (!isScalar(value) || typeof value.value !== 'string') return undefined;
  let resolved: string | undefined;
  if (value.tag === 'tag:yaml.org,2002:js') {
    const expr = value.value;
    const concat = expr.trim().match(/^process\.env\.LOCALAPPDATA\s*\+\s*(['"])(.+)\1$/);
    if (concat) {
      resolved = localAppData + concat[2];
    } else {
      const joinCall = expr.trim().match(/^path\.join\(\s*process\.env\.LOCALAPPDATA\s*,\s*(.+)\)$/);
      if (joinCall) {
        const parts: string[] = [];
        const tokenRe = /(['"])([^'"]+)\1/g;
        let rest = joinCall[1];
        while (rest.trim()) {
          tokenRe.lastIndex = 0;
          const m = tokenRe.exec(rest.trimStart());
          if (!m || m.index !== 0) { parts.length = 0; break; }
          parts.push(m[2]);
          rest = rest.trimStart().slice(m[0].length).trimStart();
          if (rest.startsWith(',')) rest = rest.slice(1);
          else if (rest.length) { parts.length = 0; break; }
        }
        if (parts.length) resolved = path.join(localAppData, ...parts);
      } else {
        const literal = unquoteYamlString(expr);
        if (literal && literal !== expr.trim()) resolved = literal;
      }
    }
  } else {
    resolved = value.value;
  }
  if (!resolved || resolved.includes('\0') || !path.isAbsolute(resolved)) return undefined;
  return path.normalize(resolved);
}

export function parseCatalogPathFromPatch(content: string, localAppData: string): string | undefined {
  const doc = parseDocument(content);
  if (doc.errors.length) return undefined;
  const entries = doc.toJS();
  if (!Array.isArray(entries)) return undefined;
  let resolved: string | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry?.id !== 'vtsuite-library' || entry.config?.catalogPath === undefined) continue;
    // An unrelated later patch must not erase an earlier catalog override.
    resolved = resolveCatalogScalar(doc.getIn([index, 'config', 'catalogPath'], true), localAppData);
  }
  return resolved;
}

type CatalogOptions = { localAppData?: string; dshHome?: string; explicitPath?: string };

// Keep the default order in sync with Find-VTSuiteSharedCatalogPath. Never
// redirect an explicit path, including one on a temporarily unavailable drive.
export function resolveSharedCatalogSelection(options: CatalogOptions = {}) {
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local');
  const dshHome = options.dshHome ?? process.env.DSH_HOME ?? path.join(homedir(), '.dsh');
  const canonical = path.join(localAppData, 'VTSuite', 'library', 'catalog.json');
  const found = new Map<string, { path: string; source: string }>();
  const add = (file: string, source: string, explicit = false) => {
    try {
      const normalized = path.normalize(file);
      const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      if (!found.has(key) && (explicit || statSync(normalized).isFile())) found.set(key, { path: normalized, source });
    } catch { /* absent or offline candidate */ }
  };
  if (options.explicitPath) add(options.explicitPath, '显式配置', true);
  add(canonical, '标准型号库');
  for (const [profile, label] of [['desktop', 'Desktop 配置'], ['web', 'Web 配置']]) {
    try {
      const patch = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
      const candidate = parseCatalogPathFromPatch(readFileSync(patch, 'utf8'), localAppData);
      if (candidate) add(candidate, label);
    } catch { /* no readable profile */ }
  }
  try {
    const profiles = path.join(localAppData, 'VTSuite', 'profiles');
    const legacy: { file: string; mtimeMs: number }[] = [];
    for (const entry of readdirSync(profiles, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(profiles, entry.name, 'catalog.json');
      try {
        const info = statSync(file);
        if (info.isFile()) legacy.push({ file, mtimeMs: info.mtimeMs });
      } catch { /* absent or offline candidate */ }
    }
    legacy.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.file.localeCompare(b.file));
    for (const item of legacy) add(item.file, '历史 Profile');
  } catch { /* no historical profiles */ }
  const [selected, ...candidates] = found.values();
  return { ...(selected ?? { path: canonical, source: '默认新库' }), candidates };
}

export function resolveSharedCatalogPath(options?: CatalogOptions): string {
  return resolveSharedCatalogSelection(options).path;
}
function validatePurpose(source: Pick<Source, 'type' | 'absolutePath'>, kind: Source['resourceKind']) {
  if (source.type !== 'file') return;
  const extension = path.extname(source.absolutePath).toLowerCase();
  if (kind === 'tc_protocol' && !['.json', '.xml'].includes(extension)) fail('INVALID_ARGUMENT', '遥控协议请选择 JSON/XML 文件，或登记专用协议目录。');
  if (kind === 'command_library' && extension !== '.bin') fail('INVALID_ARGUMENT', '指令库请选择 BIN 文件，或登记 BIN 目录。');
  if (kind === 'test_specification' && !source.absolutePath.toLowerCase().endsWith('.vtspec.json')) {
    fail('INVALID_ARGUMENT', '测试细则请选择 .vtspec.json 文件，或登记专用目录。');
  }
}
export async function inspectSourcePath(value: unknown, signal: AbortSignal): Promise<{ absolutePath: string; type: Source['type'] }> {
  checkSignal(signal);
  // Preserve significant leading/trailing spaces in the path itself.
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || value.length > 32767) fail('INVALID_ARGUMENT', 'path 必须是 Host 上的绝对文件或目录路径。');
  if (process.platform === 'win32' && (!/^(?:[a-z]:[\\/]|\\\\[^?.][^\\]*\\[^\\]+)/i.test(value) || /:/.test(value.slice(2)))) fail('INVALID_ARGUMENT', '需要普通盘符或 UNC 路径，不支持设备路径及 ADS。');
  const absolutePath = path.normalize(value);
  const info = await lstat(absolutePath);
  checkSignal(signal);
  if (info.isSymbolicLink()) fail('OUTSIDE_REGISTERED_SCOPE', '请直接登记实际目录，不支持登记符号链接或 Junction。');
  if (!info.isFile() && !info.isDirectory()) fail('INVALID_ARGUMENT', '只支持普通文件或目录。');
  return { absolutePath, type: info.isDirectory() ? 'directory' : 'file' };
}

export class CatalogService {
  private pending: Promise<unknown> = Promise.resolve();
  readonly filename: string;
  readonly selection: ReturnType<typeof resolveSharedCatalogSelection>;
  constructor(filename?: string) {
    this.selection = resolveSharedCatalogSelection({ explicitPath: filename });
    this.filename = this.selection.path;
  }
  async revision(signal: AbortSignal) {
    checkSignal(signal);
    try {
      const info = await stat(this.filename, { bigint: true });
      checkSignal(signal);
      return `${info.ino}:${info.mtimeNs}:${info.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw error;
    }
  }
  async load(signal: AbortSignal): Promise<Catalog> {
    checkSignal(signal);
    let raw: string;
    try { raw = await readFile(this.filename, { encoding: 'utf8', signal }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, models: [], sources: [] }; throw e; }
    let data: Catalog;
    try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return fail('CATALOG_INVALID', '登记数据不是有效 JSON；已保留原文件，请修复或从备份恢复。'); }
    if (!data || data.schemaVersion !== 1 || !Array.isArray(data.models) || !Array.isArray(data.sources) || data.revokedSessionIds !== undefined && (!Array.isArray(data.revokedSessionIds) || data.revokedSessionIds.some(id => typeof id !== 'string')) || data.revokedWorkspaceIds !== undefined && (!Array.isArray(data.revokedWorkspaceIds) || data.revokedWorkspaceIds.some(id => typeof id !== 'string'))) fail('CATALOG_INVALID', '不支持此登记数据格式，原文件未修改。');
    const ids = new Set<string>();
    for (const m of data.models) {
      if (!m || ['id','code','name','description','createdAt','updatedAt'].some(k => typeof m[k as keyof Model] !== 'string') || !m.id || !m.name || ids.has(m.id)) fail('CATALOG_INVALID', '型号记录损坏，原文件未修改。');
      if (m.rootPath !== undefined && (typeof m.rootPath !== 'string' || !path.isAbsolute(m.rootPath)) || m.workspaceId !== undefined && typeof m.workspaceId !== 'string' || m.agentSessionIds !== undefined && (!Array.isArray(m.agentSessionIds) || m.agentSessionIds.some(id => typeof id !== 'string'))) fail('CATALOG_INVALID', '型号主目录或会话关联记录损坏，原文件未修改。');
      if (m.telemetryCategories !== undefined && (!Array.isArray(m.telemetryCategories) || m.telemetryCategories.some(name => typeof name !== 'string' || !name.trim()))) fail('CATALOG_INVALID', '遥测分类记录无效，原文件未修改。');
      ids.add(m.id);
    }
    const sourceIds = new Set<string>();
    for (const s of data.sources) {
      if (!s || ['id','modelId','absolutePath','displayName','category','createdAt','updatedAt'].some(k => typeof s[k as keyof Source] !== 'string') || !s.id || sourceIds.has(s.id) || !ids.has(s.modelId) || !['file','directory'].includes(s.type) || !path.isAbsolute(s.absolutePath) || !Array.isArray(s.tags) || s.tags.some(t => typeof t !== 'string')) fail('CATALOG_INVALID', '资料来源记录损坏，原文件未修改。');
      sourceIds.add(s.id);
      if (s.resourceKind !== undefined && !(RESOURCE_KINDS as readonly unknown[]).includes(s.resourceKind)) fail('CATALOG_INVALID', '资料用途记录无效，原文件未修改。');
    }
    return data;
  }
  change<T>(signal: AbortSignal, change: (data: Catalog) => T | Promise<T>): Promise<T> {
    const operation = this.pending.then(async () => {
      checkSignal(signal);
      await mkdir(path.dirname(this.filename), { recursive: true });
      let compromised: Error | undefined;
      const release = await lockfile.lock(this.filename, {
        realpath: false,
        retries: { retries: 120, minTimeout: 100, maxTimeout: 100, factor: 1 },
        onCompromised: error => { compromised = error; },
      }).catch(error => {
        if (error.code === 'ELOCKED') fail('CATALOG_BUSY', '另一个 VTSuite 窗口正在保存型号库，请稍后重试。');
        throw error;
      });
      const temp = `${this.filename}.${randomUUID()}.tmp`;
      try {
        const data = await this.load(signal);
        const before = JSON.stringify(data);
        const result = await change(data);
        checkSignal(signal);
        if (compromised) throw compromised;
        // A successful idempotent registration still returns its existing row.
        // Never replace the file (or bump its revision) on a no-op.
        if (JSON.stringify(data) === before) return result;
        const file = await open(temp, 'wx');
        try { await file.writeFile(JSON.stringify(data, null, 2), { encoding: 'utf8', signal }); await file.sync(); }
        finally { await file.close(); }
        for (let attempt = 0; ; ++attempt) {
          checkSignal(signal);
          if (compromised) throw compromised;
          try {
            await rename(temp, this.filename);
            break;
          } catch (error) {
            // On Windows an open reader may temporarily prevent replacing the catalog.
            const code = (error as NodeJS.ErrnoException).code;
            if (process.platform !== 'win32' || attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
            await delay(50, undefined, { signal });
          }
        }
        return result;
      } finally {
        try { await rm(temp, { force: true }); }
        finally { if (!compromised) await release(); }
      }
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
  create(args: Record<string, unknown>, signal: AbortSignal) {
    const name = text(args.name, 'name', true, 256), code = text(args.code, 'code', false, 128), description = text(args.description, 'description');
    return this.change(signal, data => {
      const now = new Date().toISOString();
      const model: Model = { id: randomUUID(), code, name, description, createdAt: now, updatedAt: now };
      data.models.push(model); return model;
    });
  }
  updateModel(args: Record<string, unknown>, signal: AbortSignal) {
    const id = text(args.modelId, 'modelId', true);
    const patch: Partial<Model> = {};
    for (const k of ['name','code','description'] as const) if (args[k] !== undefined) patch[k] = text(args[k], k, k === 'name', k === 'name' ? 256 : k === 'code' ? 128 : 2048);
    if (!Object.keys(patch).length) fail('INVALID_ARGUMENT', '至少提供一项需要修改的型号字段。');
    return this.change(signal, data => {
      const model = data.models.find(m => m.id === id) || fail('NOT_FOUND', '型号不存在。');
      Object.assign(model, patch, { updatedAt: new Date().toISOString() }); return model;
    });
  }
  async register(args: Record<string, unknown>, signal: AbortSignal) {
    return (await this.registerMany([args], signal))[0];
  }
  async registerMany(rows: Record<string, unknown>[], signal: AbortSignal) {
    const prepared: { modelId: string; location: Awaited<ReturnType<typeof inspectSourcePath>>; metadata: Pick<Source, "displayName" | "category" | "tags" | "resourceKind">; explicitKind: boolean }[] = [];
    for (const args of rows) {
      const modelId = text(args.modelId, 'modelId', true);
      const location = await inspectSourcePath(args.path, signal);
      const metadata = { displayName: text(args.displayName, 'displayName', false, 256), category: text(args.category, 'category', false, 128), tags: tags(args.tags), resourceKind: parseResourceKind(args.resourceKind === undefined ? 'unspecified' : args.resourceKind) };
      validatePurpose(location, metadata.resourceKind);
      prepared.push({ modelId, location, metadata, explicitKind: args.resourceKind !== undefined });
    }
    return this.change(signal, data => prepared.map(({ modelId, location, metadata, explicitKind }) => {
      if (!data.models.some(m => m.id === modelId)) fail('NOT_FOUND', '型号不存在。');
      const existing = data.sources.find(source => source.modelId === modelId && source.absolutePath.toLocaleLowerCase() === location.absolutePath.toLocaleLowerCase());
      if (existing) {
        if (explicitKind && metadata.resourceKind !== sourceResourceKind(existing)) fail('SOURCE_KIND_CONFLICT', '此路径已登记为其他用途，请修改现有登记的资料用途，不会重复登记或自动改类。');
        return existing;
      }
      const now = new Date().toISOString();
      const source: Source = { id: randomUUID(), modelId, ...location, ...metadata, createdAt: now, updatedAt: now };
      data.sources.push(source);
      return source;
    }));
  }
  async updateSource(args: Record<string, unknown>, signal: AbortSignal) {
    const id = text(args.sourceId, 'sourceId', true);
    const patch: Partial<Source> = args.path === undefined ? {} : await inspectSourcePath(args.path, signal);
    for (const k of ['displayName','category'] as const) if (args[k] !== undefined) patch[k] = text(args[k], k, false, k === 'category' ? 128 : 256);
    if (args.tags !== undefined) patch.tags = tags(args.tags);
    if (args.resourceKind !== undefined) patch.resourceKind = parseResourceKind(args.resourceKind);
    if (!Object.keys(patch).length) fail('INVALID_ARGUMENT', '至少提供一项需要修改的来源字段。');
    return this.change(signal, data => {
      const source = data.sources.find(s => s.id === id) || fail('NOT_FOUND', '资料来源不存在。');
      if (patch.absolutePath && patch.absolutePath.toLocaleLowerCase() !== source.absolutePath.toLocaleLowerCase() && data.sources.some(other => other.id !== id && other.modelId === source.modelId && other.absolutePath.toLocaleLowerCase() === patch.absolutePath!.toLocaleLowerCase())) fail('SOURCE_ALREADY_REGISTERED', '目标路径已有登记，请修改该登记，不能创建重复来源。');
      validatePurpose({ ...source, ...patch }, patch.resourceKind ?? sourceResourceKind(source));
      if (patch.absolutePath && patch.absolutePath !== source.absolutePath) delete source.previousBinPath;
      Object.assign(source, patch, { updatedAt: new Date().toISOString() }); return source;
    });
  }
  unregister(id: string, signal: AbortSignal) {
    return this.change(signal, data => {
      const index = data.sources.findIndex(s => s.id === id);
      if (index < 0) fail('NOT_FOUND', '资料来源不存在。');
      return data.sources.splice(index, 1)[0];
    });
  }
  bindSession(modelId: string, sessionId: string, signal: AbortSignal) {
    return this.change(signal, data => {
      const model = data.models.find(m => m.id === modelId) || fail('NOT_FOUND', '型号不存在。');
      for (const other of data.models) {
        if (other.id === modelId) continue;
        other.agentSessionIds = other.agentSessionIds?.filter(id => id !== sessionId);
        if (other.agentSessionId === sessionId) {
          const retained = other.agentSessionIds?.at(-1);
          if (retained) other.agentSessionId = retained; else delete other.agentSessionId;
        }
      }
      model.agentSessionIds = [...new Set([...(model.agentSessionIds ?? []), ...(model.agentSessionId ? [model.agentSessionId] : []), sessionId])];
      model.agentSessionId = sessionId;
      data.revokedSessionIds = (data.revokedSessionIds ?? []).filter(id => id !== sessionId);
      return model;
    });
  }
  removeModel(modelId: string, signal: AbortSignal, sessionIds: string[] = [], workspaceIds: string[] = []) {
    return this.change(signal, data => {
      const index = data.models.findIndex(m => m.id === modelId);
      if (index < 0) fail('NOT_FOUND', '型号不存在。');
      const model = data.models[index];
      const revoked = new Set(data.revokedSessionIds ?? []);
      for (const id of [...(model.agentSessionIds ?? []), ...(model.agentSessionId ? [model.agentSessionId] : []), ...sessionIds]) if (id) revoked.add(id);
      data.revokedSessionIds = [...revoked];
      data.revokedWorkspaceIds = [...new Set([...(data.revokedWorkspaceIds ?? []), ...(model.workspaceId ? [model.workspaceId] : []), ...workspaceIds])];
      data.models.splice(index, 1);
      const removedSources = data.sources.filter(s => s.modelId === modelId).length;
      data.sources = data.sources.filter(s => s.modelId !== modelId);
      return { modelId, removedSources, originalFilesUnchanged: true };
    });
  }
}
