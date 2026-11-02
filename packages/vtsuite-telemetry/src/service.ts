import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, stat, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { ResourceResolver, resourceId } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';

type Json = Record<string, any>;
export interface TelemetryReference { sourceId: string; packetId: string; telemetryId: string }
export interface TelemetryPage { id: string; name: string; references: TelemetryReference[]; layout: Json; order: number; saved: boolean; dirty?: boolean; revision: string; protocolResourceId?: string }
interface ModelState { schemaVersion: 1; revision: string; receivers: Record<string, Json>; pages: TelemetryPage[]; preferences: Json }
export interface TelemetryProposal { draftId: string; modelId: string; protocolResourceId: string; expectedVersion: string; protocolSourceId?: string; operation?: string; operationArguments?: Json; changes: Json[]; metadata?: Json; diff: Json[]; validation: Json; state: 'PROPOSED' | 'INVALID' | 'APPLIED'; result?: Json }
const nativeMethods = ['protocol.list', 'protocol.describe', 'protocol.open', 'protocol.close', 'protocol.snapshot', 'protocol.create', 'protocol.import', 'protocol.importPage', 'protocol.importValidate', 'protocol.importConfirm', 'protocol.importTablePage', 'protocol.importRemap', 'protocol.export', 'protocol.validate', 'protocol.update', 'protocol.patch', 'protocolSet.create', 'protocolSet.add', 'protocolSet.remove', 'protocolSet.rename', 'protocolSet.channel', 'protocolSet.replace', 'protocolSet.reimport', 'protocolSet.exportSource', 'protocolSet.pageSave', 'protocolSet.pageRemove', 'telemetry.search', 'telemetry.describe', 'telemetry.values', 'decode', 'formula.preview', 'source.start', 'source.stop', 'source.status', 'source.raw', 'source.captureNext', 'recording.start', 'recording.stop', 'recording.status', 'runtime.status', 'operation.status'].map(m => 'tm.' + m);
export const telemetryMethods = [...nativeMethods, ...['source.list', 'source.configure', 'source.remove', 'page.list', 'page.create', 'page.update', 'page.save', 'page.discard', 'page.saveToProtocolSet', 'page.remove', 'preferences.get', 'preferences.update', 'library.category.list', 'library.category.create', 'library.category.rename', 'library.category.remove', 'library.resource.rename', 'library.resource.move', 'library.resource.remove', 'library.resource.copy'].map(m => 'tm.' + m)];
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const requireValue = (ok: unknown, code: string, message: string): void => { if (!ok) throw new RuntimeFailure(code, message); };
const freshState = (): ModelState => ({ schemaVersion: 1, revision: '', receivers: {}, pages: [], preferences: { autoUpdateFollowing: false } });

/** UI and Agent share this service and the same Native TM capability. */
export class TelemetryService {
  readonly access: LibraryScopeResolver;
  private release?: () => Promise<void>;
  private startup?: Promise<void>;
  private disposed = false;
  private startupError?: Error;
  private epoch = randomUUID();
  private revisions = new Map<string, number>();
  private state = new Map<string, { root: string; value: ModelState }>();
  private savedPages = new Map<string, TelemetryPage[]>();
  private locks = new Map<string, Promise<unknown>>();
  constructor(readonly runtime: RuntimeManager, readonly library: ReturnType<typeof createServices>) { this.access = new LibraryScopeResolver(library); }
  initialize() {
    return this.startup ??= this.runtime.acquire('vtsuite-telemetry-host', ['tm']).then(async release => { if (this.disposed) await release(); else this.release = release; }).catch(e => { this.startupError = e; });
  }
  async dispose() { this.disposed = true; await this.startup; await this.release?.(); }
  async status() {
    await this.initialize(); const runtime = this.runtime.status();
    if (runtime.state !== 'READY') return { status: 'RUNTIME_UNAVAILABLE', message: this.startupError?.message ?? runtime.error ?? '遥测 Runtime 不可用。', runtime };
    const health = await this.runtime.call('runtime.health');
    return { status: (health.capabilities as Json)?.tm?.loaded ? 'OK' : 'CAPABILITY_UNAVAILABLE', runtime, health };
  }
  async restartForOperator() { await this.runtime.restart(); return this.status(); }
  private changed(modelId: string) { this.revisions.set(modelId, (this.revisions.get(modelId) ?? 0) + 1); }
  private checkedArguments(scope: NativeModelScope, args: Json) {
    // TM sourceId denotes a source embedded in a Protocol Set. Catalog source
    // ownership is checked through resource IDs and saveTo.sourceId instead.
    const { sourceId: protocolSourceId, ...rest } = args;
    this.access.checkReferences(scope, rest);
    if (args.sourceResourceId) this.access.checkReferences(scope, { resourceId: args.sourceResourceId });
    if (args.packetResourceId) this.access.checkReferences(scope, { resourceId: args.packetResourceId });
    if (args.saveTo?.sourceId) this.access.checkReferences(scope, { sourceId: args.saveTo.sourceId });
    const input = this.access.nativeArguments(scope, rest);
    if (protocolSourceId !== undefined) input.sourceId = protocolSourceId;
    return input;
  }
  private async modelState(scope: NativeModelScope): Promise<ModelState> {
    requireValue(scope.rootPath, 'ROOT_REQUIRED', '请先设置当前型号主文件夹。');
    const cached = this.state.get(scope.modelId); if (cached && cached.root === scope.rootPath) return cached.value;
    let value = freshState();
    try {
      const stored = JSON.parse(await readFile(path.join(scope.rootPath!, '.vtsuite', 'telemetry.json'), 'utf8'));
      requireValue(stored.schemaVersion === 1 && Array.isArray(stored.pages) && stored.receivers && typeof stored.receivers === 'object', 'CONFIGURATION_INVALID', '型号遥测配置格式无效，原文件已保留。');
      value = { ...value, ...stored };
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    this.savedPages.set(scope.modelId, clone(value.pages));
    this.state.set(scope.modelId, { root: scope.rootPath!, value }); return value;
  }
  private async persist(scope: NativeModelScope, value: ModelState) {
    const directory = path.join(scope.rootPath!, '.vtsuite'); await mkdir(directory, { recursive: true });
    const file = path.join(directory, 'telemetry.json'), temporary = file + '.' + randomUUID() + '.tmp';
    const prior = this.savedPages.get(scope.modelId) ?? [];
    const pages = value.pages.filter(p => p.saved).flatMap(p => p.dirty ? prior.filter(old => old.id === p.id) : [p]);
    await writeFile(temporary, JSON.stringify({ ...value, pages }, null, 2) + '\n');
    await rename(temporary, file);
    this.savedPages.set(scope.modelId, clone(pages));
  }
  private async serial<T>(modelId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(modelId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(action); this.locks.set(modelId, next);
    try { return await next; } finally { if (this.locks.get(modelId) === next) this.locks.delete(modelId); }
  }
  private references(value: unknown): TelemetryReference[] {
    requireValue(Array.isArray(value), 'INVALID_REFERENCES', 'references 必须为遥测引用数组。');
    return (value as Json[]).map(r => { requireValue(r && ['sourceId', 'packetId', 'telemetryId'].every(k => typeof r[k] === 'string') && r.telemetryId, 'INVALID_REFERENCES', '每个引用必须包含 sourceId、packetId、telemetryId。'); return { sourceId: r.sourceId, packetId: r.packetId, telemetryId: r.telemetryId }; });
  }
  private async libraryOperation(method: string, args: Json, scope: NativeModelScope, signal: AbortSignal): Promise<Json> {
    const catalog = await this.library.catalog.load(signal), model = catalog.models.find(m => m.id === scope.modelId)!;
    const categories = [...new Set([...(model.telemetryCategories ?? []), ...catalog.sources.filter(s => s.modelId === scope.modelId && s.resourceKind === 'tm_protocol').map(s => s.category).filter(Boolean)])];
    if (method === 'tm.library.category.list') return { status: 'OK', categories };
    if (method.startsWith('tm.library.category.')) {
      requireValue(typeof args.name === 'string' && args.name.trim() && args.name.length <= 128, 'INVALID_CATEGORY', '分类名称不能为空且最多128字符。');
      const name = args.name.trim(), operation = method.split('.').at(-1);
      const updated = await this.library.catalog.change(signal, data => {
        const current = data.models.find(m => m.id === scope.modelId)!;
        const names = [...new Set([...(current.telemetryCategories ?? []), ...data.sources.filter(s => s.modelId === scope.modelId && s.resourceKind === 'tm_protocol').map(s => s.category).filter(Boolean)])];
        if (operation === 'create') { requireValue(!names.includes(name), 'CATEGORY_EXISTS', '同名分类已存在。'); names.push(name); }
        else {
          requireValue(names.includes(name), 'CATEGORY_NOT_FOUND', '分类不存在。');
          const replacement = operation === 'rename' ? String(args.newName ?? '').trim() : '';
          if (operation === 'rename') requireValue(replacement && replacement.length <= 128 && !names.includes(replacement), 'INVALID_CATEGORY', '新分类名称为空、过长或已存在。');
          names.splice(names.indexOf(name), 1); if (replacement) names.push(replacement);
          for (const source of data.sources) if (source.modelId === scope.modelId && source.resourceKind === 'tm_protocol' && source.category === name) { source.category = replacement; source.updatedAt = new Date().toISOString(); }
        }
        current.telemetryCategories = names; current.updatedAt = new Date().toISOString(); return names;
      });
      this.changed(scope.modelId); return { status: 'OK', categories: updated };
    }
    const resource = await new ResourceResolver(this.library.catalog).resolve(String(args.resourceId ?? args.protocolResourceId), signal);
    requireValue(resource.modelId === scope.modelId, 'MODEL_SCOPE_DENIED', '资源不属于当前型号。');
    const exact = catalog.sources.find(s => s.modelId === scope.modelId && s.type === 'file' && s.absolutePath.toLocaleLowerCase() === resource.absolutePath.toLocaleLowerCase());
    const owner = exact ?? catalog.sources.find(s => s.id === resource.sourceId);
    requireValue(owner?.resourceKind === 'tm_protocol', 'RESOURCE_KIND_MISMATCH', '请选择当前型号的遥测协议条目。');
    if (method === 'tm.library.resource.copy') {
      requireValue(args.saveTo && typeof args.saveTo.sourceId === 'string' && typeof args.saveTo.relativePath === 'string', 'DESTINATION_REQUIRED', '复制需要当前型号登记目录及新文件名。');
      const result = await this.request('tm.protocol.export', { resourceId: resource.resourceId, saveTo: args.saveTo, overwrite: false }, scope, signal);
      this.changed(scope.modelId); return result;
    }
    const source = exact ?? await this.library.catalog.register({ modelId: scope.modelId, path: resource.absolutePath, resourceKind: 'tm_protocol', category: owner!.category, displayName: resource.filename }, signal);
    let patch: Json;
    if (method === 'tm.library.resource.rename') { requireValue(typeof args.displayName === 'string' && args.displayName.trim() && args.displayName.length <= 256, 'INVALID_ARGUMENT', '条目显示名不能为空且最多256字符。'); patch = { displayName: args.displayName.trim() }; }
    else if (method === 'tm.library.resource.move') { requireValue(typeof args.category === 'string' && (args.category === '' || categories.includes(args.category)), 'CATEGORY_NOT_FOUND', '请选择已有分类，或使用空字符串移至未分类。'); patch = { category: args.category }; }
    else if (method === 'tm.library.resource.remove') patch = { resourceKind: 'unspecified' };
    else throw new RuntimeFailure('METHOD_NOT_FOUND', '未知遥测协议库操作。');
    const updated = await this.library.catalog.updateSource({ sourceId: source.id, ...patch }, signal); this.changed(scope.modelId);
    return { status: 'OK', source: updated, resourceId: resourceId(updated.id, ''), sourceId: updated.id, removesFile: false, movesFile: false, removedFromTelemetry: method.endsWith('.remove') };
  }
  private async local(method: string, args: Json, scope: NativeModelScope): Promise<Json> {
    return this.serial(scope.modelId, async () => {
      const previous = await this.modelState(scope), next = clone(previous);
      if (method === 'tm.source.list') return { status: 'OK', configurations: Object.values(next.receivers), revision: next.revision };
      if (method === 'tm.page.list') return { status: 'OK', pages: next.pages, revision: next.revision };
      if (method === 'tm.preferences.get') return { status: 'OK', preferences: next.preferences };
      let result: Json = { status: 'OK' }, persist = true;
      if (method === 'tm.source.configure') {
        requireValue(args.expectedRevision === next.revision, 'VERSION_CONFLICT', '接收配置已变化，请重新读取。');
        const c = args.configuration;
        requireValue(c && typeof c === 'object' && ['telemetry', 'dynamics'].includes(c.channel) && typeof c.bindAddress === 'string' && isIP(c.bindAddress) && Number.isInteger(c.port) && c.port > 0 && c.port <= 65535, 'INVALID_CONFIGURATION', '接收配置需要 channel、bindAddress 和 1–65535 端口。');
        if (c.multicastGroup) requireValue(isIP(c.multicastGroup) === 4 && Number(c.multicastGroup.split('.')[0]) >= 224 && Number(c.multicastGroup.split('.')[0]) <= 239, 'INVALID_CONFIGURATION', 'multicastGroup 必须为 IPv4 组播地址。');
        if (c.interfaceAddress) requireValue(isIP(c.interfaceAddress), 'INVALID_CONFIGURATION', 'interfaceAddress 必须为本机 IP 地址。');
        const id = typeof c.id === 'string' && c.id ? c.id : randomUUID();
        next.receivers[id] = { id, name: String(c.name ?? id), channel: c.channel, bindAddress: c.bindAddress, port: c.port, multicastGroup: c.multicastGroup ?? '', interfaceAddress: c.interfaceAddress ?? '', enabled: c.enabled !== false };
        result.configuration = next.receivers[id];
      } else if (method === 'tm.source.remove') {
        requireValue(args.expectedRevision === next.revision, 'VERSION_CONFLICT', '接收配置已变化。');
        requireValue(next.receivers[args.configurationId], 'CONFIGURATION_NOT_FOUND', '接收配置不存在。'); delete next.receivers[args.configurationId];
      } else if (method === 'tm.preferences.update') {
        const preferences = args.preferences;
        requireValue(preferences && typeof preferences === 'object' && !Array.isArray(preferences), 'INVALID_ARGUMENT', 'preferences 必须为对象。');
        if ('autoUpdateFollowing' in preferences) {
          requireValue(typeof preferences.autoUpdateFollowing === 'boolean', 'INVALID_ARGUMENT', 'autoUpdateFollowing 必须为布尔值。'); next.preferences.autoUpdateFollowing = preferences.autoUpdateFollowing;
        }
        if ('plotTemplates' in preferences) {
          requireValue(Array.isArray(preferences.plotTemplates), 'INVALID_ARGUMENT', 'plotTemplates 必须为数组。');
          const ids = new Set<string>();
          next.preferences.plotTemplates = preferences.plotTemplates.map((template: Json) => {
            requireValue(template && typeof template.id === 'string' && template.id && typeof template.name === 'string' && template.name.trim() && typeof template.type === 'string', 'INVALID_ARGUMENT', '每个绘图模板必须包含 id、name 和 type。');
            requireValue(!ids.has(template.id), 'INVALID_ARGUMENT', '绘图模板 ID 重复。'); ids.add(template.id);
            return { ...clone(template), references: this.references(template.references) };
          });
        }
        if ('tableDisplay' in preferences) {
          const display = preferences.tableDisplay;
          requireValue(display && typeof display === 'object' && !Array.isArray(display), 'INVALID_ARGUMENT', 'tableDisplay 必须为显示设置对象。');
          if (display.widths !== undefined) requireValue(display.widths && typeof display.widths === 'object' && Object.values(display.widths).every(v => typeof v === 'number' && Number.isFinite(v) && v > 0), 'INVALID_ARGUMENT', '列宽必须为正数。');
          if (display.hiddenColumns !== undefined) requireValue(Array.isArray(display.hiddenColumns) && display.hiddenColumns.every((v: unknown) => typeof v === 'string'), 'INVALID_ARGUMENT', '隐藏列必须为列名数组。');
          if (display.twoColumns !== undefined) requireValue(typeof display.twoColumns === 'boolean', 'INVALID_ARGUMENT', 'twoColumns 必须为布尔值。');
          for (const key of ['fontSize', 'rowHeight']) if (display[key] !== undefined) requireValue(typeof display[key] === 'number' && Number.isFinite(display[key]) && display[key] > 0, 'INVALID_ARGUMENT', key + ' 必须为正数。');
          next.preferences.tableDisplay = { ...(next.preferences.tableDisplay ?? {}), ...clone(display) };
        }
        if ('saveLocations' in preferences) {
          const locations = preferences.saveLocations, remembered: Json = {};
          requireValue(locations && typeof locations === 'object' && !Array.isArray(locations), 'INVALID_ARGUMENT', 'saveLocations 必须为保存位置对象。');
          for (const [key, value] of Object.entries(locations)) {
            const location = value as Json;
            requireValue(['new', 'saveAs', 'export', 'record', 'raw'].includes(key), 'INVALID_ARGUMENT', '未知保存位置用途。');
            requireValue(location && typeof location === 'object' && !Array.isArray(location) && typeof location.sourceId === 'string' && typeof location.relativeDirectory === 'string' && !path.isAbsolute(location.relativeDirectory), 'INVALID_ARGUMENT', '保存位置需要 sourceId 和相对目录，不能保存绝对路径。');
            remembered[key] = { sourceId: location.sourceId, relativeDirectory: location.relativeDirectory };
          }
          // Remembering a choice grants no destination access. The next save
          // still resolves its source and relative path against the live scope.
          next.preferences.saveLocations = { ...(next.preferences.saveLocations ?? {}), ...remembered };
        }
        result.preferences = next.preferences;
      } else if (method === 'tm.page.create') {
        requireValue(typeof args.name === 'string' && args.name.trim(), 'INVALID_ARGUMENT', '请填写页面名称。');
        const page: TelemetryPage = { id: randomUUID(), name: args.name.trim(), references: this.references(args.references ?? []), layout: clone(args.layout ?? {}), order: next.pages.length, saved: false, revision: randomUUID(), ...(args.protocolResourceId ? { protocolResourceId: args.protocolResourceId } : {}) };
        next.pages.push(page); result.page = page; persist = false;
      } else if (method.startsWith('tm.page.')) {
        const index = next.pages.findIndex(p => p.id === args.pageId), page = next.pages[index];
        requireValue(page, 'PAGE_NOT_FOUND', '页面不存在。'); requireValue(page.revision === args.expectedRevision, 'VERSION_CONFLICT', '页面已由其他消费者修改，请重新读取。');
        if (method === 'tm.page.discard') {
          const saved = this.savedPages.get(scope.modelId)?.find(p => p.id === page.id);
          if (saved) { next.pages[index] = { ...clone(saved), dirty: false, revision: randomUUID() }; result.page = next.pages[index]; }
          else { next.pages.splice(index, 1); result.removed = true; }
          persist = false;
        } else if (method === 'tm.page.remove') { next.pages.splice(index, 1); result.removed = true; }
        else if (method === 'tm.page.update') {
          if (args.name !== undefined) { requireValue(typeof args.name === 'string' && args.name.trim(), 'INVALID_ARGUMENT', '页面名称不能为空。'); page.name = args.name.trim(); }
          if (args.references !== undefined) page.references = this.references(args.references);
          if (args.layout !== undefined) page.layout = clone(args.layout);
          if (args.order !== undefined) { requireValue(Number.isInteger(args.order) && args.order >= 0, 'INVALID_ARGUMENT', '页面顺序必须为非负整数。'); page.order = args.order; }
          page.dirty = true; page.revision = randomUUID(); result.page = page; persist = false;
        } else if (method === 'tm.page.save') { page.saved = true; page.dirty = false; page.revision = randomUUID(); result.page = page; }
        else throw new RuntimeFailure('METHOD_NOT_FOUND', '未知页面操作。');
      } else throw new RuntimeFailure('METHOD_NOT_FOUND', '未知遥测业务操作。');
      next.revision = randomUUID(); if (persist) await this.persist(scope, next);
      this.state.set(scope.modelId, { root: scope.rootPath!, value: next }); this.changed(scope.modelId);
      return { ...result, revision: next.revision };
    });
  }
  async request(method: string, args: Json, scope: NativeModelScope, signal: AbortSignal): Promise<Json> {
    signal.throwIfAborted(); requireValue(telemetryMethods.includes(method), 'METHOD_NOT_FOUND', '未开放此遥测 API。'); this.checkedArguments(scope, args);
    if (method.startsWith('tm.library.')) return this.libraryOperation(method, args, scope, signal);
    if (method === 'tm.page.saveToProtocolSet') {
      const page = await this.pageForSet(args, scope);
      const result = await this.request('tm.protocolSet.pageSave', { ...args, page }, scope, signal);
      if (result.status !== 'OK') return result;
      const saved = await this.local('tm.page.save', args, scope); return { ...result, page: saved.page };
    }
    if (!nativeMethods.includes(method)) return this.local(method, args, scope);
    await this.initialize(); requireValue(this.runtime.status().state === 'READY', 'RUNTIME_UNAVAILABLE', this.startupError?.message ?? '遥测 Runtime 不可用。');
    let operation: Json | undefined;
    if (method === 'tm.runtime.status') {
      const state = await this.runtime.call('tm.operation.status', this.checkedArguments(scope, {}), signal);
      operation = state.operation as Json | undefined;
      if (['RUNNING', 'CANCELLING'].includes(operation?.state)) {
        const current = this.runtime.status();
        const runtime = { state: current.state, consumers: current.consumers, ...(current.pid !== undefined ? { pid: current.pid } : {}), ...(current.error !== undefined ? { error: current.error } : {}) };
        const [source, health] = await Promise.all([
          this.runtime.call('tm.source.status', this.checkedArguments(scope, {}), signal, 30000),
          this.runtime.call('runtime.health', {}, signal),
        ]);
        return { ...source, state: operation!.state, operation, health, runtime };
      }
    }
    if (method.startsWith('tm.source.')) scope = { ...scope, receiverConfigurations: (await this.modelState(scope)).receivers };
    const normalized = { ...args, ...(args.protocolResourceId && !args.resourceId ? { resourceId: args.protocolResourceId } : {}), ...(args.expectedVersion && !args.version ? { version: args.expectedVersion } : {}), ...(method.startsWith('tm.protocolSet.') && args.sourceId && !args.protocolSourceId ? { protocolSourceId: args.sourceId } : {}) };
    let input = this.checkedArguments(scope, normalized), payloadFile: string | undefined;
    // Large editor operations keep the same Native validation and commit path.
    // Only this model-owned temporary payload crosses the IPC frame boundary.
    if (['tm.protocol.patch', 'tm.protocol.validate', 'tm.protocol.update', 'tm.protocol.create', 'tm.protocol.importValidate', 'tm.protocol.importConfirm'].includes(method) && Buffer.byteLength(JSON.stringify(input)) > 600000) {
      requireValue(scope.rootPath, 'ROOT_REQUIRED', '大型协议编辑需要当前型号主目录。');
      const payloadDraftId = randomUUID(), directory = path.join(scope.rootPath!, '.vtsuite', 'tm-drafts'); await mkdir(directory, { recursive: true });
      payloadFile = path.join(directory, payloadDraftId + '.payload.json');
      const payload: Json = {}; for (const key of ['changes', 'protocol', 'metadata', 'protocolSourceId']) if (key in input) { payload[key] = input[key]; delete input[key]; }
      await writeFile(payloadFile, JSON.stringify(payload)); input = { ...input, payloadDraftId };
    }
    let result: Json;
    const timeoutMs = ['tm.protocol.import', 'tm.protocol.importValidate', 'tm.protocol.importConfirm', 'tm.protocol.importRemap'].includes(method) ? 120000 : 30000;
    try { result = await this.runtime.call(method, input, signal, timeoutMs) as Json; }
    finally { if (payloadFile) await rm(payloadFile, { force: true }); }
    if (operation) result.operation = operation;
    if (method === 'tm.protocol.list' && result.status === 'OK') {
      const data = await this.library.catalog.load(signal);
      result.items = (result.items ?? []).map((item: Json) => {
        const owner = data.sources.find(s => s.id === item.sourceId && s.modelId === scope.modelId);
        return { ...item, displayName: owner?.type === 'file' ? owner.displayName || item.name : item.name, category: owner?.category ?? '' };
      });
      if (args.category !== undefined) result.items = result.items.filter((item: Json) => item.category === args.category);
      const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0, limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(1000, args.limit)) : 200;
      result.total = result.items.length; result.items = result.items.slice(offset, offset + limit); result.offset = offset; result.limit = limit; result.nextOffset = offset + limit < result.total ? offset + limit : null;
    }
    if (method === 'tm.protocol.open' && result.status === 'OK' && scope.rootPath) {
      const views = result.protocol?.displayViews ?? result.metadata?.displayViews;
      if (Array.isArray(views)) await this.serial(scope.modelId, async () => {
        const current = await this.modelState(scope), next = clone(current);
        for (const view of views) {
          const id = view.pageId ?? view.id; if (typeof id !== 'string' || !id) continue;
          const prior = next.pages.find(p => p.id === id); if (prior?.dirty) continue;
          const restored: TelemetryPage = { id, name: String(view.name ?? id), references: this.references(view.telemetry ?? view.references ?? []), layout: clone(view.layout ?? {}), order: Number.isInteger(view.order) ? view.order : next.pages.length, saved: true, dirty: false, revision: randomUUID(), protocolResourceId: result.resourceId };
          if (prior) next.pages[next.pages.indexOf(prior)] = restored; else next.pages.push(restored);
        }
        this.state.set(scope.modelId, { root: scope.rootPath!, value: next });
        const previousSaved = this.savedPages.get(scope.modelId) ?? [];
        this.savedPages.set(scope.modelId, next.pages.filter(p => p.saved).flatMap(p => p.dirty ? previousSaved.filter(old => old.id === p.id) : [clone(p)]));
        this.changed(scope.modelId);
      });
    }
    if (result.status === 'OK' && !args.dryRun && /tm\.(protocol\.(create|update|patch|export|importConfirm)|protocolSet\.)/.test(method)) {
      this.changed(scope.modelId);
      const file = typeof result.path === 'string' ? result.path : typeof result.file?.path === 'string' ? result.file.path : undefined;
      if (file) { const source = await this.library.catalog.register({ modelId: scope.modelId, path: file, resourceKind: 'tm_protocol', category: '协议与配置', tags: ['遥测协议'] }, signal); result.catalogResourceId = resourceId(source.id, ''); result.catalogSourceId = source.id; }
    }
    return result;
  }
  async forModel(method: string, args: Json, signal: AbortSignal) { return this.request(method, args, await this.access.forModel(args.modelId, signal), signal); }
  async forAgent(method: string, args: Json, agentId: string | undefined, signal: AbortSignal): Promise<Json> {
    const scope = await this.access.forAgent(agentId, args.modelId, signal); this.checkedArguments(scope, args);
    if (method === 'agent.protocol.propose') return this.propose(args, scope, signal);
    if (method === 'agent.protocol.review') return this.presentProposal(await this.review(args, scope, signal), args);
    if (method === 'tm.page.saveToProtocolSet') return this.proposeSetOperation('tm.protocolSet.pageSave', { ...args, page: await this.pageForSet(args, scope) }, scope, signal);
    if (method.startsWith('tm.protocolSet.') && !['tm.protocolSet.create', 'tm.protocolSet.exportSource'].includes(method)) return this.proposeSetOperation(method, args, scope, signal);
    requireValue(!['tm.protocol.update', 'tm.protocol.patch'].includes(method), 'DRAFT_REQUIRED', 'Agent 修改协议必须经过草稿、差异、正式校验和应用。');
    if (method === 'tm.protocol.create' || method === 'tm.protocol.importConfirm' || method.startsWith('tm.protocolSet.') || method === 'tm.protocol.export') requireValue(args.overwrite !== true, 'DRAFT_REQUIRED', 'Agent 不能直接覆盖协议；现有协议修改必须经过草稿应用。');
    return this.request(method, args, scope, signal);
  }
  async registerResource(args: Json, signal: AbortSignal) {
    const scope = await this.access.forModel(args.modelId, signal);
    const source = await this.library.catalog.register({ ...args, modelId: scope.modelId, resourceKind: args.resourceKind ?? 'tm_protocol' }, signal);
    this.changed(scope.modelId); return { status: 'OK', source, sourceId: source.id, resourceId: resourceId(source.id, ''), copiesFiles: false };
  }
  async synchronize(args: Json, signal: AbortSignal) {
    const scope = await this.access.forModel(args.modelId, signal); this.access.checkReferences(scope, args);
    let protocolStamp: string | undefined;
    if (args.protocolResourceId) { const r = await new ResourceResolver(this.library.catalog).resolve(args.protocolResourceId, signal); const s = await stat(r.absolutePath); protocolStamp = `${s.size}:${s.mtimeMs}`; }
    const sources = (await this.library.catalog.load(signal)).sources.filter(s => s.modelId === scope.modelId);
    return { status: 'OK', revision: `${this.epoch}:${this.revisions.get(scope.modelId) ?? 0}`, sourceRevision: sources.map(s => `${s.id}:${s.updatedAt}:${s.resourceKind}`).sort().join('|'), protocolStamp };
  }
  private draftFile(scope: NativeModelScope, draftId: string) {
    requireValue(scope.rootPath && /^[0-9a-f-]{36}$/i.test(draftId), 'INVALID_DRAFT_ID', '需要当前型号主目录和有效草稿 ID。');
    return path.join(scope.rootPath!, '.vtsuite', 'tm-drafts', draftId + '.json');
  }
  private async saveDraft(scope: NativeModelScope, proposal: TelemetryProposal) { const file = this.draftFile(scope, proposal.draftId); await mkdir(path.dirname(file), { recursive: true }); const temp = file + '.tmp'; await writeFile(temp, JSON.stringify(proposal, null, 2)); await rename(temp, file); }
  private presentProposal(proposal: TelemetryProposal, args: Json = {}) {
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0, limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 100;
    const { changes, diff, operationArguments, ...metadata } = proposal;
    const operationSummary = operationArguments ? Object.fromEntries(Object.entries(operationArguments).filter(([key]) => !['source', 'page', 'protocol', 'changes', 'scope'].includes(key))) : undefined;
    return { ...metadata, ...(operationSummary ? { operationArguments: operationSummary } : {}), changeCount: changes.length, diff: diff.slice(offset, offset + limit), diffTotal: diff.length, nextDiffOffset: offset + limit < diff.length ? offset + limit : null, draftPreserved: true };
  }
  private async review(args: Json, scope: NativeModelScope, signal: AbortSignal): Promise<TelemetryProposal> {
    signal.throwIfAborted(); let p: TelemetryProposal;
    try { p = JSON.parse(await readFile(this.draftFile(scope, args.draftId), 'utf8')); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new RuntimeFailure('DRAFT_NOT_FOUND', '当前型号无此草稿。'); throw e; }
    requireValue(p.modelId === scope.modelId, 'MODEL_SCOPE_DENIED', '草稿不属于当前型号。'); this.access.checkReferences(scope, p as unknown as Json); return p;
  }
  private async propose(args: Json, scope: NativeModelScope, signal: AbortSignal) {
    requireValue(typeof args.protocolResourceId === 'string' && typeof args.expectedVersion === 'string' && Array.isArray(args.changes) && args.changes.length, 'INVALID_ARGUMENT', '必须明确协议、版本和 changes。');
    const opened = await this.request('tm.protocol.describe', args, scope, signal);
    requireValue(opened.version === args.expectedVersion, 'VERSION_CONFLICT', '协议版本已变化。');
    const diff: Json[] = [], identity: (number | Json)[] = Array.from({ length: opened.total }, (_, i) => i);
    for (const change of args.changes) {
      requireValue(Number.isInteger(change.index) && change.index >= 0 && (change.definition === null || change.definition && typeof change.definition === 'object'), 'INVALID_ARGUMENT', '每项 change 需要 index 和 definition（删除用 null）。');
      requireValue(change.index <= identity.length && (change.definition !== null || change.index < identity.length), 'INVALID_ARGUMENT', '草稿字段索引越界。');
      let before: Json | null = null;
      const original = identity[change.index];
      if (!change.insert && typeof original === 'number') {
        const snapshot = await this.request('tm.protocol.snapshot', { resourceId: args.protocolResourceId, protocolSourceId: args.protocolSourceId, offset: original, limit: 1 }, scope, signal);
        requireValue(snapshot.version === args.expectedVersion, 'VERSION_CONFLICT', '读取草稿差异期间协议变化。'); before = snapshot.definitions?.[0] ?? null;
      } else if (!change.insert && original && typeof original === 'object') before = original;
      diff.push({ index: change.index, before, after: change.definition, insert: change.insert === true });
      if (change.definition === null) identity.splice(change.index, 1);
      else if (change.insert) identity.splice(change.index, 0, change.definition);
      else identity[change.index] = change.definition;
    }
    const proposal: TelemetryProposal = { draftId: randomUUID(), modelId: scope.modelId, protocolResourceId: args.protocolResourceId, expectedVersion: args.expectedVersion, ...(args.protocolSourceId ? { protocolSourceId: args.protocolSourceId } : {}), changes: clone(args.changes), ...(args.metadata ? { metadata: clone(args.metadata) } : {}), diff, validation: {}, state: 'PROPOSED' };
    proposal.validation = await this.request('tm.protocol.validate', { resourceId: args.protocolResourceId, protocolSourceId: proposal.protocolSourceId, version: args.expectedVersion, changes: proposal.changes, metadata: proposal.metadata }, scope, signal);
    if (proposal.validation.valid !== true) proposal.state = 'INVALID';
    await this.saveDraft(scope, proposal); return { ...this.presentProposal(proposal), status: proposal.state === 'PROPOSED' ? 'PROPOSED' : 'DRAFT_INVALID', writesFile: false };
  }
  private async proposeSetOperation(method: string, args: Json, scope: NativeModelScope, signal: AbortSignal) {
    requireValue(typeof (args.protocolResourceId ?? args.resourceId) === 'string' && typeof (args.expectedVersion ?? args.version) === 'string', 'INVALID_ARGUMENT', '协议集修改需要明确资源及版本。');
    const protocolResourceId = args.protocolResourceId ?? args.resourceId, expectedVersion = args.expectedVersion ?? args.version;
    const suppliedSourceId = method === 'tm.protocolSet.add' ? args.source?.sourceId ?? args.protocolSourceId ?? args.sourceId : args.protocolSourceId ?? args.sourceId;
    const protocolSourceId = suppliedSourceId ?? (method === 'tm.protocolSet.add' ? randomUUID() : undefined);
    const operationArguments: Json = clone({ ...args, resourceId: protocolResourceId, version: expectedVersion, ...(protocolSourceId !== undefined ? { protocolSourceId } : {}), dryRun: false });
    const validation = await this.request(method, { ...operationArguments, dryRun: true }, scope, signal);
    if (validation.sourceVersion) operationArguments.expectedSourceVersion = validation.sourceVersion;
    const difference: Json = {
      operation: method,
      ...(protocolSourceId !== undefined ? { protocolSourceId } : {}),
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.channel !== undefined ? { channel: args.channel } : {}),
      ...(args.sourceResourceId !== undefined ? { sourceResourceId: args.sourceResourceId } : {}),
    };
    const proposal: TelemetryProposal = { draftId: randomUUID(), modelId: scope.modelId, protocolResourceId, expectedVersion, operation: method, operationArguments, changes: [], diff: [difference], validation, state: validation.status === 'OK' && validation.valid !== false ? 'PROPOSED' : 'INVALID' };
    await this.saveDraft(scope, proposal); return { ...this.presentProposal(proposal), status: proposal.state === 'PROPOSED' ? 'PROPOSED' : 'DRAFT_INVALID', writesFile: false };
  }
  private async pageForSet(args: Json, scope: NativeModelScope) {
    const state = await this.modelState(scope), page = state.pages.find(p => p.id === args.pageId);
    requireValue(page, 'PAGE_NOT_FOUND', '页面不存在。');
    requireValue(page!.revision === args.expectedRevision, 'VERSION_CONFLICT', '页面已修改，请重新读取。'); return clone(page!);
  }
  async applyAgentProposal(args: Json, agentId: string | undefined, signal: AbortSignal, approve: (proposal: TelemetryProposal) => Promise<boolean>) {
    const scope = await this.access.forAgent(agentId, args.modelId, signal), proposal = await this.review(args, scope, signal);
    if (proposal.state === 'APPLIED') return { ...proposal.result, alreadyApplied: true, draftId: proposal.draftId };
    requireValue(proposal.state === 'PROPOSED', 'DRAFT_INVALID', '无效草稿不能应用。'); requireValue(args.expectedVersion === proposal.expectedVersion, 'VERSION_CONFLICT', '应用版本与草稿不一致。');
    requireValue(await approve(clone(proposal)), 'HUMAN_APPROVAL_REQUIRED', '未取得本次草稿应用审批；原协议未修改。');
    if (proposal.operation === 'tm.protocolSet.pageSave' && proposal.operationArguments?.pageId) await this.pageForSet(proposal.operationArguments, scope);
    const result = proposal.operation
      ? await this.request(proposal.operation, { ...proposal.operationArguments, version: proposal.expectedVersion, dryRun: false }, scope, signal)
      : await this.request('tm.protocol.patch', { resourceId: proposal.protocolResourceId, protocolSourceId: proposal.protocolSourceId, version: proposal.expectedVersion, changes: proposal.changes, metadata: proposal.metadata, overwrite: true }, scope, signal);
    if (result.status === 'OK') {
      if (proposal.operation === 'tm.protocolSet.pageSave' && proposal.operationArguments?.pageId) result.page = (await this.local('tm.page.save', proposal.operationArguments, scope)).page;
      proposal.state = 'APPLIED'; proposal.result = result; await this.saveDraft(scope, proposal);
    }
    return { ...result, draftId: proposal.draftId };
  }
}
