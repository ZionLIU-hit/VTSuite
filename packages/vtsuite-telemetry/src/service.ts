import { replaceConfiguration, withConfigurationLock } from '../../vtsuite-library/src/catalog/configuration-commit.js';
import {emptyOrganization,organize,movePacket} from './packet-organization.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, stat, rm, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { ResourceResolver, resourceId } from '../../vtsuite-library/src/search/resources.js';
import { isProtocolDirectory, RECORDING_SUBDIRECTORY, recordingSubdirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { experimentDataSource, recordingDirectory } from '../../vtsuite-library/src/catalog/recording-directory.js';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { businessPayloadBytes, LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import type { VtPolicy } from '../../vtsuite-runtime-host/src/vt-policy.js';

type Json = Record<string, any>;
export interface TelemetryReference { sourceId: string; packetId: string; telemetryId: string }
export interface TelemetryPage { id: string; name: string; references: TelemetryReference[]; layout: Json; order: number; saved: boolean; dirty?: boolean; revision: string; protocolResourceId?: string }
interface ModelState { schemaVersion: 1; revision: string; receiverRevision: string; receivers: Record<string, Json>; pages: TelemetryPage[]; preferences: Json }
export interface TelemetryProposal { draftId: string; modelId: string; protocolResourceId: string; expectedVersion: string; protocolSourceId?: string; operation?: string; operationArguments?: Json; changes: Json[]; metadata?: Json; diff: Json[]; validation: Json; state: 'PROPOSED' | 'INVALID' | 'APPLIED'; result?: Json }
interface PickedProtocolSource { modelId: string; fileName: string; protocol: Json; expiresAt: number }
const nativeMethods = [...['list','get','save','validate','bind','remove','start','pause','resume','stop','stopAll','status','acknowledge','sessions','events','clearEvents','export','exportEvents','import','templates','template.save','template.update','template.export','template.import','template.remove','template.instantiate','template.compose','template.folder'].map(m => 'monitor.' + m), 'protocol.list', 'protocol.describe', 'protocol.open', 'protocol.close', 'protocol.snapshot', 'protocol.create', 'protocol.import', 'protocol.importPage', 'protocol.importSource', 'protocol.importValidate', 'protocol.importConfirm', 'protocol.importTablePage', 'protocol.importRemap', 'protocol.export', 'protocol.validate', 'protocol.update', 'protocol.patch', 'protocolSet.create', 'protocolSet.add', 'protocolSet.remove', 'protocolSet.rename', 'protocolSet.channel', 'protocolSet.replace', 'protocolSet.reimport', 'protocolSet.exportSource', 'protocolSet.pageSave', 'protocolSet.pageRemove', 'telemetry.search', 'telemetry.describe', 'telemetry.values', 'samples.read', 'decode', 'formula.preview', 'source.validate', 'source.interfaces', 'source.start', 'source.stop', 'source.status', 'source.raw', 'source.captureNext', 'source.captureNextRejected', 'source.captureStatus', 'source.captureCancel', 'recording.start', 'recording.stop', 'recording.status', 'runtime.status', 'operation.status'].map(m => 'tm.' + m);
export const telemetryMethods = ['tm.packet.organize', ...nativeMethods, ...['source.list', 'source.configure', 'source.configureBatch', 'source.startAll', 'source.stopAll', 'source.remove', 'page.list', 'page.create', 'page.update', 'page.save', 'page.discard', 'page.saveToProtocolSet', 'page.remove', 'preferences.get', 'preferences.update', 'library.category.list', 'library.category.create', 'library.category.rename', 'library.category.remove', 'library.resource.rename', 'library.resource.move', 'library.resource.remove', 'library.resource.copy'].map(m => 'tm.' + m)];
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value as Json).sort()
    .map(key => JSON.stringify(key) + ':' + stableJson((value as Json)[key])).join(',') + '}';
  return JSON.stringify(value) ?? 'undefined';
};
const requireValue = (ok: unknown, code: string, message: string): void => { if (!ok) throw new RuntimeFailure(code, message); };
const freshState = (): ModelState => ({ schemaVersion: 1, revision: '', receiverRevision: '', receivers: {}, pages: [], preferences: { autoUpdateFollowing: false } });

/** UI and Agent share this service and the same Native TM capability. */
export class TelemetryService {
  readonly access: LibraryScopeResolver;
  readonly policy: VtPolicy;
  private release?: () => Promise<void>;
  private startup?: Promise<void>;
  private disposed = false;
  private startupError?: Error;
  private epoch = randomUUID();
  private revisions = new Map<string, number>();
  private state = new Map<string, { root: string; value: ModelState }>();
  // The discard baseline may come from a protocol view. Only the actual
  // telemetry.json snapshot is a valid compare-and-swap baseline.
  private diskPages = new Map<string, TelemetryPage[]>();
  private savedPages = new Map<string, TelemetryPage[]>();
  private get telemetryDocumentKinds() { return this.library.telemetryDocumentKinds; }
  private readonly pickedProtocolSources = new Map<string, PickedProtocolSource>();
  private locks = new Map<string, Promise<unknown>>();
  constructor(readonly runtime: RuntimeManager, readonly library: ReturnType<typeof createServices>) {
    this.access = new LibraryScopeResolver(library);
    this.policy = runtime.policy;
  }
  initialize() {
    void this.policy.load().catch(() => {});
    return this.startup ??= this.runtime.acquire('vtsuite-telemetry-host', ['tm']).then(async release => { if (this.disposed) await release(); else this.release = release; }).catch(e => { this.startupError = e; });
  }
  async dispose() { this.disposed = true; this.pickedProtocolSources.clear(); await this.startup; await this.release?.(); }
  async status() {
    await this.initialize(); const runtime = this.runtime.status();
    if (runtime.state !== 'READY') return { status: 'RUNTIME_UNAVAILABLE', message: this.startupError?.message ?? runtime.error ?? '遥测 Runtime 不可用。', runtime };
    const health = await this.runtime.call('runtime.health');
    return { status: (health.capabilities as Json)?.tm?.loaded ? 'OK' : 'CAPABILITY_UNAVAILABLE', runtime, health };
  }
  // The Host also owns pages edited by detached panels and by the Agent.
  async pendingPages() {
    await Promise.allSettled(this.locks.values());
    return [...this.state].flatMap(([modelId, { value }]) => value.pages
      .filter(page => !page.saved || page.dirty)
      .map(({ id, name, revision }) => ({ modelId, id, name, revision })));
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
    const value = await this.readStored(scope);
    this.diskPages.set(scope.modelId, clone(value.pages));
    this.savedPages.set(scope.modelId, clone(value.pages));
    this.state.set(scope.modelId, { root: scope.rootPath!, value });
    return value;
  }
  private async readStored(scope: NativeModelScope): Promise<ModelState> {
    let value = freshState();
    try {
      const stored = JSON.parse(await readFile(path.join(scope.rootPath!, '.vtsuite', 'telemetry.json'), 'utf8'));
      requireValue(stored.schemaVersion === 1 && Array.isArray(stored.pages) && stored.receivers && typeof stored.receivers === 'object', 'CONFIGURATION_INVALID', '型号遥测配置格式无效，原文件已保留。');
      value = { ...value, ...stored, receiverRevision: stored.receiverRevision ?? stored.revision ?? '' };
      value.receivers = Object.fromEntries(Object.entries(value.receivers).map(([id, raw]) => {
        const receiver = raw as Json;
        if (typeof receiver.listenAddress === 'string') return [id, receiver];
        // Existing model files stored one telemetry/dynamics endpoint per entry.
        // Preserve those endpoints and leave their source binding explicit.
        return [id, { id, name: receiver.name ?? id,
          listenAddress: receiver.bindAddress ?? '0.0.0.0', port: receiver.port,
          multicastGroup: receiver.multicastGroup ?? '', interfaceName: receiver.interfaceName ?? receiver.interfaceAddress ?? '',
          shareAddress: receiver.shareAddress !== false, protocolSourceIds: receiver.protocolSourceIds ?? [], enabled: receiver.enabled !== false }];
      }));
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    return value;
  }
  private async persist(scope: NativeModelScope, value: ModelState, previous: ModelState, remappedSaved?: TelemetryPage[]) {
    const { modelId } = scope;
    const file = path.join(scope.rootPath!, '.vtsuite', 'telemetry.json');
    const prior = this.savedPages.get(modelId) ?? [];
    const baseline = this.diskPages.get(modelId) ?? [];
    const saved = remappedSaved ?? prior;
    const desired = value.pages.filter(p => p.saved).flatMap(p => p.dirty ? saved.filter(old => old.id === p.id) : [p]);
    const before = new Map(prior.map(p => [p.id, p]));
    const after = new Map(desired.map(p => [p.id, p]));
    await withConfigurationLock(file, async check => {
      const latest = await this.readStored(scope);
      const unchangedRoot = () => this.state.get(modelId)?.root === scope.rootPath;
      requireValue(unchangedRoot(), 'VERSION_CONFLICT', '型号主目录已切换，请重新打开配置。');
      if (value.receiverRevision !== previous.receiverRevision) {
        if (latest.receiverRevision !== previous.receiverRevision || stableJson(latest.receivers) !== stableJson(previous.receivers)) {
          previous.receiverRevision = latest.receiverRevision;
          previous.receivers = latest.receivers;
          throw new RuntimeFailure('VERSION_CONFLICT', '接收配置已在其他窗口变化，请重新读取。');
        }
        latest.receivers = value.receivers;
        latest.receiverRevision = value.receiverRevision;
      }
      for (const key of new Set([...Object.keys(previous.preferences), ...Object.keys(value.preferences)])) {
        if (stableJson(previous.preferences[key]) === stableJson(value.preferences[key])) continue;
        requireValue(stableJson(latest.preferences[key]) === stableJson(previous.preferences[key]),
          'VERSION_CONFLICT', '遥测偏好已由其他窗口修改，未覆盖。');
        if (key in value.preferences) latest.preferences[key] = value.preferences[key];
        else delete latest.preferences[key];
      }
      const disk = new Map(baseline.map(p => [p.id, p]));
      const pages = new Map(latest.pages.map(p => [p.id, p]));
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        const page = after.get(id);
        if (stableJson(before.get(id)) === stableJson(page)) continue;
        requireValue(stableJson(disk.get(id)) === stableJson(pages.get(id)), 'VERSION_CONFLICT',
          '此页面已由其他窗口修改，当前草稿已保留。');
        if (page) { pages.set(id, page); disk.set(id, page); }
        else { pages.delete(id); disk.delete(id); }
      }
      latest.pages = [...pages.values()];
      latest.revision = value.revision;
      await replaceConfiguration(file, latest, () => {
        check();
        requireValue(unchangedRoot(), 'VERSION_CONFLICT', '型号主目录已切换，未写入。');
      });
      value.receivers = latest.receivers;
      value.receiverRevision = latest.receiverRevision;
      value.preferences = latest.preferences;
      this.diskPages.set(modelId, clone([...disk.values()]));
      this.savedPages.set(modelId, clone(desired));
    });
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
  private async libraryOperation(method: string, scope: NativeModelScope, signal: AbortSignal) {
    requireValue(method === 'tm.library.category.list', 'MODEL_LIBRARY_REQUIRED', '请在型号库统一管理资料登记和分类。');
    const catalog = await this.library.catalog.load(signal);
    const model = catalog.models.find(item => item.id === scope.modelId)!;
    const categories = [...new Set([...(model.telemetryCategories ?? []),
      ...catalog.sources.filter(source => source.modelId === scope.modelId && source.resourceKind === 'tm_protocol').map(source => source.category).filter(Boolean)])];
    return { status: 'OK', categories };
  }
  private normalizeReceiver(input: Json, protocolResourceId: string, rowIndex: number): Json {
    const rowLabel = `第 ${rowIndex + 1} 行接收通道`;
    requireValue(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_CONFIGURATION', `${rowLabel}配置格式无效。`);
    const legacy = typeof input.channel === 'string';
    const id = typeof input.id === 'string' && input.id.trim() ? input.id : randomUUID();
    const configuration: Json = legacy
      ? { ...input, id, name: input.name || input.id || input.channel,
        listenAddress: input.bindAddress, interfaceName: input.interfaceName ?? input.interfaceAddress,
        protocolSourceIds: input.protocolSourceIds ?? [] }
      : { ...input, id };
    configuration.protocolResourceId = protocolResourceId;
    const listenAddress = String(configuration.listenAddress ?? '');
    const multicastGroup = String(configuration.multicastGroup ?? '');
    const port = Number(configuration.port);
    requireValue(typeof configuration.name === 'string' && configuration.name.trim(), 'INVALID_CONFIGURATION', `${rowLabel}缺少名称。`);
    const channel = `通道「${configuration.name.trim()}」`;
    requireValue(isIP(listenAddress), 'INVALID_CONFIGURATION', `${channel}的监听地址无效。`);
    requireValue(Number.isInteger(port) && port >= 1 && port <= 65535, 'INVALID_CONFIGURATION', `${channel}的 UDP 端口必须在 1–65535 范围内。`);
    requireValue(configuration.enabled === undefined || typeof configuration.enabled === 'boolean',
      'INVALID_CONFIGURATION', `${channel}的启用状态无效。`);
    requireValue(configuration.shareAddress === undefined || typeof configuration.shareAddress === 'boolean',
      'INVALID_CONFIGURATION', `${channel}的地址复用设置无效。`);
    requireValue(Array.isArray(configuration.protocolSourceIds)
      && (protocolResourceId ? configuration.protocolSourceIds.length > 0 : configuration.protocolSourceIds.length === 0)
      && configuration.protocolSourceIds.every((sourceId: unknown) => typeof sourceId === 'string' && sourceId.trim())
      && new Set(configuration.protocolSourceIds).size === configuration.protocolSourceIds.length,
    'INVALID_CONFIGURATION', protocolResourceId ? `${channel}必须绑定至少一个不重复的协议来源。` : `${channel}属于独立协议，不能绑定协议集来源。`);
    requireValue(!multicastGroup || isIP(multicastGroup) === 4
      && Number(multicastGroup.split('.')[0]) >= 224 && Number(multicastGroup.split('.')[0]) <= 239,
    'INVALID_CONFIGURATION', `${channel}的组播地址必须是 IPv4 组播目的地址。`);
    requireValue(configuration.interfaceName === undefined || typeof configuration.interfaceName === 'string'
      && configuration.interfaceName.trim().length <= 128,
    'INVALID_CONFIGURATION', `${channel}的网络接口必须是本机接口名称。`);
    return { ...configuration, name: configuration.name.trim(), listenAddress, port,
      multicastGroup, interfaceName: String(configuration.interfaceName ?? '').trim(),
      shareAddress: configuration.shareAddress === true,
      enabled: configuration.enabled !== false,
      protocolSourceIds: [...configuration.protocolSourceIds] };
  }
  private validateReceiverEndpoints(receivers: Record<string, Json>) {
    const active = Object.values(receivers).filter(receiver => receiver.enabled !== false);
    const wildcard = (address: string) => address === '0.0.0.0' || address === '::';
    for (let index = 0; index < active.length; index++) for (let otherIndex = index + 1; otherIndex < active.length; otherIndex++) {
      const left = active[index]!, right = active[otherIndex]!;
      if (String(left.protocolResourceId ?? '') !== String(right.protocolResourceId ?? '')) continue;
      const samePort = left.port === right.port;
      const overlaps = left.listenAddress === right.listenAddress || wildcard(left.listenAddress) || wildcard(right.listenAddress);
      if (samePort && overlaps) requireValue(left.shareAddress && right.shareAddress
        && !!left.multicastGroup && !!right.multicastGroup,
      'ENDPOINT_CONFLICT', `接收通道“${left.name}”和“${right.name}”的监听地址与端口冲突。`);
    }
  }
  private async validateReceiverConfiguration(configuration: Json, receiverConfigurations: Record<string, Json>,
    scope: NativeModelScope, signal: AbortSignal) {
    const protocolResourceId = String(configuration.protocolResourceId ?? '');
    if (protocolResourceId) {
      this.access.checkReferences(scope, { protocolResourceId });
      const resource = await new ResourceResolver(this.library.catalog).resolve(protocolResourceId, signal);
      const resourceScope = scope.sources.find(source => source.id === resource.sourceId);
      requireValue(resourceScope?.resourceKind === 'tm_protocol', 'MODEL_LIBRARY_REQUIRED', '协议集必须属于当前型号已登记的遥测协议目录。');
      const document = await this.telemetryDocumentKinds.inspect(resource.absolutePath);
      requireValue(document?.kind === 'set' && document.valid, 'PROTOCOL_SET_REQUIRED', '接收通道只能绑定有效的遥测协议集。');
      const protocol = JSON.parse((await readFile(resource.absolutePath, 'utf8')).replace(/^\uFEFF/, '')) as Json;
      const available = new Set<string>((protocol.sources ?? []).map((source: Json) => source.sourceId).filter((id: unknown): id is string => typeof id === 'string'));
      requireValue(configuration.protocolSourceIds.every((id: string) => available.has(id)),
        'INVALID_SOURCE_BINDING', '请为接收通道选择属于所选协议集的来源。');
    } else {
      requireValue(configuration.protocolSourceIds.length === 0, 'PROTOCOL_SET_REQUIRED', '独立协议通道不能绑定协议集来源。');
      await this.initialize();
      requireValue(this.runtime.status().state === 'READY', 'RUNTIME_UNAVAILABLE', this.startupError?.message ?? '遥测 Runtime 不可用。');
      const result = await this.request('tm.source.validate', { configuration, configurationId: configuration.id },
        { ...scope, receiverConfigurations }, signal);
      configuration.interfaceName = String(result.interfaceName ?? configuration.interfaceName ?? '');
      return result;
    }
    await this.initialize();
    requireValue(this.runtime.status().state === 'READY', 'RUNTIME_UNAVAILABLE', this.startupError?.message ?? '遥测 Runtime 不可用。');
    const result = await this.request('tm.source.validate', { configuration, configurationId: configuration.id, protocolResourceId },
      { ...scope, receiverConfigurations }, signal);
    configuration.interfaceName = String(result.interfaceName ?? configuration.interfaceName ?? '');
    return result;
  }
  private async configureReceiverBatch(args: Json, scope: NativeModelScope, signal: AbortSignal) {
    return this.serial(scope.modelId, async () => {
      const current = await this.modelState(scope);
      requireValue(args.expectedRevision === current.receiverRevision, 'VERSION_CONFLICT', '数据源配置已变化，请重新读取后再保存。');
      const protocolResourceId = String(args.protocolResourceId ?? '');
      requireValue(!protocolResourceId || typeof protocolResourceId === 'string', 'PROTOCOL_SET_REQUIRED', '请先选择目标协议集。');
      if (protocolResourceId) this.access.checkReferences(scope, { protocolResourceId });
      const currentIds = Object.values(current.receivers)
        .filter(receiver => String(receiver.protocolResourceId ?? '') === protocolResourceId).map(receiver => String(receiver.id));
      const removeIds = Array.isArray(args.removeIds) ? args.removeIds.map(String) : [];
      requireValue(new Set(removeIds).size === removeIds.length && removeIds.every(id => currentIds.includes(id)),
        'CONFIGURATION_NOT_FOUND', '待删除的通道已变化，请重新读取后再保存。');
      const incoming = Array.isArray(args.configurations) ? args.configurations : [];
      requireValue(incoming.length > 0 || removeIds.length > 0, 'INVALID_CONFIGURATION', '配置表必须至少包含一条通道。');
      const configurations = incoming.map((value: Json, index: number) => this.normalizeReceiver(value, protocolResourceId, index));
      const incomingIds = configurations.map(configuration => String(configuration.id));
      requireValue(new Set(incomingIds).size === incomingIds.length, 'INVALID_CONFIGURATION', '通道 ID 不能重复。');
      requireValue(incomingIds.every(id => !removeIds.includes(id)), 'INVALID_CONFIGURATION', '同一通道不能同时保存和删除。');
      requireValue(incomingIds.every(id => !current.receivers[id] || currentIds.includes(id)),
        'MODEL_SCOPE_DENIED', '不能从其他协议集覆盖接收通道。');
      const omittedIds = currentIds.filter(id => !incomingIds.includes(id));
      requireValue(omittedIds.length === removeIds.length && omittedIds.every(id => removeIds.includes(id)),
        'INVALID_CONFIGURATION', '必须明确提交已删除的通道，避免保存时意外丢失配置。');
      const nextReceivers = Object.fromEntries(Object.entries(current.receivers)
        .filter(([id]) => !removeIds.includes(id)));
      for (const configuration of configurations) nextReceivers[configuration.id] = configuration;
      this.validateReceiverEndpoints(nextReceivers);
      const status = this.runtime.status().state === 'READY'
        ? await this.request('tm.source.status', {}, scope, signal) : { receivers: [] };
      const running = new Set<string>((status.receivers ?? []).filter((item: Json) => item.running).map((item: Json) => String(item.configurationId ?? item.channelId ?? item.id ?? '')));
      requireValue(removeIds.every(id => !running.has(id)), 'RECEIVER_RUNNING', '请先断开正在运行的通道，再删除该通道。');
      for (const configuration of configurations) {
        try {
          await this.validateReceiverConfiguration(configuration, nextReceivers, scope, signal);
        } catch (error) {
          if (!(error instanceof RuntimeFailure)) throw error;
          throw new RuntimeFailure(error.code, `通道「${configuration.name}」：${error.message}`, error.detail);
        }
      }
      const revision = randomUUID();
      const next = { ...clone(current), receivers: nextReceivers, revision, receiverRevision: revision };
      await this.persist(scope, next, current);
      this.state.set(scope.modelId, { root: scope.rootPath!, value: next });
      this.changed(scope.modelId);
      return { status: 'OK', revision, configurations, removedIds: removeIds };
    });
  }
  private async connectReceiverSet(protocolResourceId: string, scope: NativeModelScope, signal: AbortSignal) {
    requireValue(protocolResourceId, 'PROTOCOL_REQUIRED', '请先加载要连接的遥测协议。');
    const model = await this.modelState(scope);
    const description = await this.request('tm.protocol.describe', { resourceId: protocolResourceId, saved: true, limit: 1 }, scope, signal);
    const document = description.protocol ?? description.metadata ?? {};
    requireValue(document.documentType === 'vtm.protocol-set', 'PROTOCOL_SET_REQUIRED', '批量连接只适用于当前已加载的遥测协议集。');
    const boundSetId = protocolResourceId;
    const target = Object.values(model.receivers).filter(receiver => receiver.enabled !== false
      && String(receiver.protocolResourceId ?? '') === boundSetId);
    requireValue(target.length > 0, 'NO_ENABLED_CHANNELS', boundSetId
      ? '所选协议集没有启用的接收通道。' : '当前独立协议没有启用的接收通道。');
    this.validateReceiverEndpoints(Object.fromEntries(target.map(configuration => [configuration.id, configuration])));
    const status = await this.request('tm.source.status', {}, scope, signal);
    requireValue(status.activeResourceId === protocolResourceId, 'PROTOCOL_NOT_ACTIVE', '请先加载此遥测协议，再统一连接它的通道。');
    const running = new Set<string>((status.receivers ?? []).filter((item: Json) => item.running)
      .map((item: Json) => String(item.configurationId ?? item.channelId ?? item.id ?? '')));
    for (const configuration of target) await this.validateReceiverConfiguration(configuration, model.receivers, scope, signal);
    const started: string[] = [], alreadyRunning = target.filter(configuration => running.has(configuration.id)).map(configuration => configuration.name);
    try {
      for (const configuration of target) {
        if (running.has(configuration.id)) continue;
        const result = await this.request('tm.source.start', { configurationId: configuration.id, resourceId: protocolResourceId }, scope, signal);
        const channel = (result.receivers ?? []).find((item: Json) => item.configurationId === configuration.id);
        requireValue(channel?.running === true, 'RECEIVER_START_FAILED', `通道“${configuration.name}”没有成功启动。`);
        started.push(configuration.id);
      }
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const id of started.reverse()) {
        try { await this.request('tm.source.stop', { configurationId: id }, scope, new AbortController().signal); }
        catch (rollbackError) { rollbackErrors.push(String(rollbackError)); }
      }
      const failure = error instanceof Error ? error.message : String(error);
      throw new RuntimeFailure('SOURCE_CONNECT_FAILED', `接收通道启动失败，已回滚本次启动的通道。${failure}${rollbackErrors.length ? ' 回滚错误：' + rollbackErrors.join('；') : ''}`);
    }
    return { status: 'OK', started, alreadyRunning, connected: target.map(configuration => configuration.name) };
  }
  private async disconnectReceiverSet(protocolResourceId: string, scope: NativeModelScope, signal: AbortSignal) {
    requireValue(protocolResourceId, 'PROTOCOL_REQUIRED', '请选择要断开的遥测协议。');
    const model = await this.modelState(scope);
    const description = await this.request('tm.protocol.describe', { resourceId: protocolResourceId, saved: true, limit: 1 }, scope, signal);
    const document = description.protocol ?? description.metadata ?? {};
    requireValue(document.documentType === 'vtm.protocol-set', 'PROTOCOL_SET_REQUIRED', '批量断开只适用于当前已加载的遥测协议集。');
    const boundSetId = protocolResourceId;
    const target = new Set(Object.values(model.receivers).filter(receiver => String(receiver.protocolResourceId ?? '') === boundSetId)
      .map(receiver => String(receiver.id)));
    const status = await this.request('tm.source.status', {}, scope, signal);
    const running = (status.receivers ?? []).filter((item: Json) => item.running && target.has(String(item.configurationId ?? item.channelId ?? item.id ?? '')));
    const stopped: string[] = [], failures: string[] = [];
    for (const receiver of running) {
      const id = String(receiver.configurationId ?? receiver.channelId ?? receiver.id);
      try { await this.request('tm.source.stop', { configurationId: id }, scope, signal); stopped.push(String(receiver.name ?? id)); }
      catch (error) { failures.push(`${receiver.name ?? id}：${error instanceof Error ? error.message : String(error)}`); }
    }
    if (failures.length) throw new RuntimeFailure('SOURCE_DISCONNECT_FAILED', `已断开 ${stopped.length} 条通道，以下通道断开失败：${failures.join('；')}`);
    return { status: 'OK', stopped };
  }
  private async local(method: string, args: Json, scope: NativeModelScope, signal = new AbortController().signal): Promise<Json> {
    return this.serial(scope.modelId, async () => {
      const previous = await this.modelState(scope), next = clone(previous);
      if (method === 'tm.source.list') return { status: 'OK', configurations: Object.values(next.receivers), revision: next.receiverRevision };
      if (method === 'tm.page.list') return { status: 'OK', pages: next.pages, revision: next.revision };
      if (method === 'tm.preferences.get') return { status: 'OK', preferences: next.preferences };
      let result: Json = { status: 'OK' }, persist = true;
      if (method === 'tm.source.configure') {
        requireValue(args.expectedRevision === next.receiverRevision, 'VERSION_CONFLICT', '接收配置已变化，请重新读取。');
        const input = args.configuration;
        requireValue(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_CONFIGURATION', '接收通道配置格式无效。');
        const legacy = typeof input.channel === 'string';
        const id = typeof input.id === 'string' && input.id ? input.id : randomUUID();
        const c = legacy ? { ...input, id, name: input.name || input.id || input.channel, listenAddress: input.bindAddress, interfaceName: input.interfaceName ?? input.interfaceAddress, protocolSourceIds: input.protocolSourceIds ?? [] } : { ...input, id };
        requireValue(typeof c.name === 'string' && c.name.trim() && typeof c.listenAddress === 'string' && isIP(c.listenAddress) && Number.isInteger(c.port) && c.port > 0 && c.port <= 65535, 'INVALID_CONFIGURATION', '接收通道需要名称、监听地址和 1–65535 端口。');
        requireValue(c.enabled === undefined || typeof c.enabled === 'boolean', 'INVALID_CONFIGURATION', 'enabled 必须为布尔值。');
        requireValue(c.shareAddress === undefined || typeof c.shareAddress === 'boolean', 'INVALID_CONFIGURATION', 'shareAddress 必须为布尔值。');
        requireValue(c.protocolSourceIds === undefined || Array.isArray(c.protocolSourceIds) && c.protocolSourceIds.every((id: unknown) => typeof id === 'string' && id.trim()) && new Set(c.protocolSourceIds).size === c.protocolSourceIds.length, 'INVALID_CONFIGURATION', '协议来源必须为不重复的来源 ID 数组。');
        if (c.multicastGroup) requireValue(isIP(c.multicastGroup) === 4 && Number(c.multicastGroup.split('.')[0]) >= 224 && Number(c.multicastGroup.split('.')[0]) <= 239, 'INVALID_CONFIGURATION', 'multicastGroup 必须为 IPv4 组播地址。');
        if (c.interfaceName) requireValue(typeof c.interfaceName === 'string' && c.interfaceName.trim().length <= 128, 'INVALID_CONFIGURATION', 'interfaceName 必须为本机网卡名称或 IP 地址。');
        next.receivers[id] = { id, name: c.name.trim(), protocolResourceId: c.protocolResourceId ?? '', listenAddress: c.listenAddress, port: c.port, multicastGroup: c.multicastGroup ?? '', interfaceName: c.interfaceName ?? '', shareAddress: c.shareAddress !== false, protocolSourceIds: [...(c.protocolSourceIds ?? [])], enabled: c.enabled !== false, ...(legacy ? { channel: input.channel, bindAddress: c.listenAddress, interfaceAddress: c.interfaceName ?? '' } : {}) };
        result.configuration = next.receivers[id];
      } else if (method === 'tm.source.remove') {
        requireValue(args.expectedRevision === next.receiverRevision, 'VERSION_CONFLICT', '接收配置已变化。');
        requireValue(next.receivers[args.configurationId], 'CONFIGURATION_NOT_FOUND', '接收配置不存在。');
        if (this.runtime.status().state === 'READY') {
          const status = await this.request('tm.source.status', {}, scope, signal);
          requireValue(!(status.receivers ?? []).some((receiver: Json) =>
            (receiver.configurationId ?? receiver.channelId ?? receiver.id) === args.configurationId && receiver.running),
          'RECEIVER_RUNNING', '请先断开正在运行的通道，再删除该通道。');
        }
        delete next.receivers[args.configurationId];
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
          if (display.columnOrder !== undefined) requireValue(Array.isArray(display.columnOrder) && display.columnOrder.every((v: unknown) => typeof v === 'string') && new Set(display.columnOrder).size === display.columnOrder.length, 'INVALID_ARGUMENT', '列顺序必须为无重复项的列名数组。');
          if (display.twoColumns !== undefined) requireValue(typeof display.twoColumns === 'boolean', 'INVALID_ARGUMENT', 'twoColumns 必须为布尔值。');
          for (const key of ['fontSize', 'rowHeight']) if (display[key] !== undefined) requireValue(typeof display[key] === 'number' && Number.isFinite(display[key]) && display[key] > 0, 'INVALID_ARGUMENT', key + ' 必须为正数。');
          next.preferences.tableDisplay = { ...(next.preferences.tableDisplay ?? {}), ...clone(display) };
        }
        if ('workspaceDock' in preferences) {
          const dock = preferences.workspaceDock;
          requireValue(dock && typeof dock === 'object' && !Array.isArray(dock),
            'INVALID_ARGUMENT', 'workspaceDock 必须为页面工作区状态对象。');
          const ratio = dock.splitRatio;
          requireValue(typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= 0.25 && ratio <= 0.75,
            'INVALID_ARGUMENT', 'workspaceDock.splitRatio 必须在 0.25 到 0.75 之间。');
          requireValue(typeof dock.primary === 'string' && dock.primary.trim(),
            'INVALID_ARGUMENT', 'workspaceDock.primary 不能为空。');
          for (const field of ['rightPages', 'detached'])
            requireValue(Array.isArray(dock[field]) && dock[field].every((id: unknown) => typeof id === 'string' && id),
              'INVALID_ARGUMENT', `workspaceDock.${field} 必须为页面 ID 数组。`);
          const savedIds = new Set(next.pages.filter(page => page.saved && !page.dirty).map(page => page.id));
          const primary = dock.primary === 'live' || savedIds.has(dock.primary) ? dock.primary : 'live';
          const rightPages = [...new Set((dock.rightPages as string[]).filter(id => savedIds.has(id) && id !== primary))];
          const detached = [...new Set((dock.detached as string[]).filter(id => savedIds.has(id) && id !== primary && !rightPages.includes(id)))];
          const activeRight = typeof dock.activeRight === 'string' && rightPages.includes(dock.activeRight)
            ? dock.activeRight : rightPages.at(-1);
          next.preferences.workspaceDock = { primary, rightPages, activeRight, detached, splitRatio: ratio };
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
        if ('workspaceView' in preferences) {
          const view = preferences.workspaceView;
          if (view === null) delete next.preferences.workspaceView;
          else {
            requireValue(view && typeof view === 'object' && !Array.isArray(view)
              && typeof view.resourceId === 'string' && view.resourceId
              && typeof view.version === 'string' && view.version.length <= 256
              && typeof view.packet === 'string' && view.packet.length <= 4096,
              'INVALID_ARGUMENT', '遥测工作区需要协议集资源、版本和分包。');
            this.access.checkReferences(scope, { resourceId: view.resourceId });
            next.preferences.workspaceView = { resourceId: view.resourceId, version: view.version, packet: view.packet };
          }
        }
        result.preferences = next.preferences;
      } else if (method === 'tm.page.create') {
        const page: TelemetryPage = { id: randomUUID(), name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '临时页面', references: this.references(args.references ?? []), layout: clone(args.layout ?? {}), order: next.pages.length, saved: false, revision: randomUUID(), ...(args.protocolResourceId ? { protocolResourceId: args.protocolResourceId } : {}) };
        next.pages.push(page); result.page = page; persist = false;
      } else if (method.startsWith('tm.page.')) {
        const index = next.pages.findIndex(p => p.id === args.pageId), page = next.pages[index];
        requireValue(page, 'PAGE_NOT_FOUND', '页面不存在。'); requireValue(page.revision === args.expectedRevision, 'VERSION_CONFLICT', '页面已由其他消费者修改，请重新读取。');
        if (method === 'tm.page.discard') {
          const baseline = this.diskPages.get(scope.modelId) ?? [];
          const prior = this.savedPages.get(scope.modelId) ?? [];
          const original = baseline.find(p => p.id === page.id);
          const latest = (await this.readStored(scope)).pages.find(p => p.id === page.id);
          const saved = stableJson(original) === stableJson(latest) ? prior.find(p => p.id === page.id) : latest;
          this.diskPages.set(scope.modelId, [...baseline.filter(p => p.id !== page.id), ...(latest ? [latest] : [])]);
          if (saved) {
            next.pages[index] = { ...clone(saved), dirty: false, revision: randomUUID() };
            result.page = next.pages[index];
          } else { next.pages.splice(index, 1); result.removed = true; }
          this.savedPages.set(scope.modelId, [...prior.filter(p => p.id !== page.id), ...(saved ? [clone(next.pages[index])] : [])]);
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
      next.revision = randomUUID();
      if (method === 'tm.source.configure' || method === 'tm.source.remove') next.receiverRevision = next.revision;
      if (persist) await this.persist(scope, next, previous);
      this.state.set(scope.modelId, { root: scope.rootPath!, value: next }); this.changed(scope.modelId);
      return { ...result, revision: next.revision };
    });
  }
  async importPickedProtocol(scope: NativeModelScope, file: string, signal: AbortSignal) {
    const sourceId = randomUUID();
    const selectedScope: NativeModelScope = { ...scope, sources: [...scope.sources, {
      id: sourceId, modelId: scope.modelId, absolutePath: file, type: 'file', displayName: path.basename(file),
      category: '', resourceKind: 'tm_protocol',
    }] };
    return this.request('tm.protocol.import', { resourceId: resourceId(sourceId, ''), limit: 200 }, selectedScope, signal, true);
  }
  async authorizePickedProtocolSource(scope: NativeModelScope, file: string, signal: AbortSignal) {
    const inspected = await inspectSourcePath(file, signal);
    requireValue(inspected.type === 'file', 'SOURCE_FORMAT_UNSUPPORTED', '只能选择普通遥测协议文件。');
    const classification = await this.telemetryDocumentKinds.inspect(inspected.absolutePath);
    requireValue(classification?.kind === 'protocol' && classification.valid,
      classification?.kind === 'set' ? 'SOURCE_IS_PROTOCOL_SET' : 'SOURCE_DOCUMENT_INVALID',
      classification?.kind === 'set' ? '不能把遥测协议集作为普通协议来源。'
        : classification?.reason ?? '所选文件不是有效的普通遥测 JSON 协议。');
    const raw = JSON.parse((await readFile(inspected.absolutePath, 'utf8')).replace(/^\uFEFF/, '')) as Json;
    const fileName = path.basename(inspected.absolutePath);
    const protocol = clone(raw);
    if (typeof protocol.protocolName !== 'string' || !protocol.protocolName.trim()) protocol.protocolName = fileName;
    const validation = await this.request('tm.protocol.validate', { protocol }, scope, signal);
    if (validation.valid !== true) {
      const details = (validation.issues ?? []).filter((issue: Json) => issue.severity === 'error')
        .slice(0, 5).map((issue: Json) => issue.message).filter(Boolean).join('；');
      throw new RuntimeFailure('SOURCE_PROTOCOL_INVALID', details || '所选遥测协议未通过完整校验。');
    }
    const now = Date.now();
    for (const [token, picked] of this.pickedProtocolSources) if (picked.expiresAt <= now) this.pickedProtocolSources.delete(token);
    const sourceFileToken = randomUUID();
    this.pickedProtocolSources.set(sourceFileToken, { modelId: scope.modelId, fileName, protocol, expiresAt: now + 10 * 60 * 1000 });
    return { status: 'OK', sourceFileToken, fileName, protocolName: protocol.protocolName, telemetryCount: protocol.telemetry.length };
  }
  async request(method: string, args: Json, scope: NativeModelScope, signal: AbortSignal, transientImport = false): Promise<Json> {
    signal.throwIfAborted(); requireValue(telemetryMethods.includes(method), 'METHOD_NOT_FOUND', '未开放此遥测 API。'); this.checkedArguments(scope, args);
    if (method === 'tm.source.start' || method === 'tm.source.startAll')
      requireValue(this.runtime.options?.tmEnabled !== false, 'CAPABILITY_DISABLED', '遥测通信已关闭，不能启动接收。');
    let pickedProtocolSourceToken: string | undefined;
    if (typeof args.sourceFileToken === 'string' && ['tm.protocolSet.add', 'tm.protocolSet.replace', 'tm.protocolSet.reimport'].includes(method)) {
      requireValue(!args.sourceResourceId, 'INVALID_ARGUMENT', '普通协议来源不能同时指定文件资源和单文件授权。');
      const token = args.sourceFileToken, picked = this.pickedProtocolSources.get(token);
      if (picked && picked.expiresAt <= Date.now()) this.pickedProtocolSources.delete(token);
      requireValue(picked && picked.modelId === scope.modelId && picked.expiresAt > Date.now(),
        'SOURCE_AUTHORIZATION_EXPIRED', '所选普通协议文件的临时授权已过期，请重新选择文件。');
      args = { ...args, source: { ...((args.source && typeof args.source === 'object') ? args.source : {}),
        originalFilename: picked!.fileName, protocol: clone(picked!.protocol) } };
      delete args.sourceFileToken;
      pickedProtocolSourceToken = token;
    }
    if (method === 'tm.packet.organize') return this.packetOrganization(args, scope, signal);
    if (method === 'tm.protocolSet.remove') {
      const sourceId = args.protocolSourceId ?? args.sourceId;
      const model = await this.modelState(scope);
      requireValue(!model.pages.some(page => (!page.protocolResourceId || page.protocolResourceId === args.resourceId)
        && page.references.some(ref => ref.sourceId === sourceId)),
        'SOURCE_IN_USE', '临时页面仍引用此来源，请先移除相应的遥测引用。');
      requireValue(!Object.values(model.receivers).some(receiver => (!receiver.protocolResourceId || receiver.protocolResourceId === args.resourceId)
        && (receiver.protocolSourceIds ?? []).includes(sourceId)),
        'SOURCE_IN_USE', '接收通道仍绑定此来源，请先调整接收通道绑定。');
    }
    if (['tm.protocolSet.replace', 'tm.protocolSet.reimport'].includes(method) && args.dryRun !== true) {
      const impact = await this.sourceReplacementImpact(String(args.resourceId), String(args.protocolSourceId),
        String(args.sourceResourceId ?? ''), scope, signal, args.source?.protocol);
      const impactMessage = '替换来源会影响 ' + impact.affectedReferences.length + ' 项页面引用和 '
        + impact.receiverChannels.length + ' 个接收通道绑定。请先查看替换预览并明确确认。';
      requireValue((impact.affectedReferences.length === 0 && impact.receiverChannels.length === 0)
        || args.acknowledgeSourceImpact === true, 'SOURCE_REFERENCES_AFFECTED', impactMessage);
    }
    if (method.startsWith('tm.library.')) return this.libraryOperation(method, scope, signal);
    if (method === 'tm.source.configureBatch')
      return this.configureReceiverBatch(args, scope, signal);
    if (method === 'tm.source.startAll')
      return this.connectReceiverSet(String(args.protocolResourceId ?? ''), scope, signal);
    if (method === 'tm.source.stopAll')
      return this.disconnectReceiverSet(String(args.protocolResourceId ?? ''), scope, signal);
    if (method === 'tm.source.list') {
      const model = await this.modelState(scope);
      const authorized = scope.sources.filter(source => source.resourceKind === 'tm_protocol');
      const candidates = new Set(authorized.filter(source => source.type === 'file').map(source => resourceId(source.id, '')));
      if (authorized.some(source => source.type === 'directory')) {
        try {
          let offset = 0;
          for (;;) {
            const page = await this.request('tm.protocol.list', { protocolSetsOnly: true, offset, limit: 200 }, scope, signal);
            for (const item of page.items ?? []) candidates.add(item.resourceId);
            if (page.nextOffset == null) break;
            requireValue(page.nextOffset > offset, 'PROTOCOL_PAGE_INCOMPLETE', '接收通道协议集分页没有前进。');
            offset = page.nextOffset;
          }
        } catch (error) {
          if (signal.aborted || !(error instanceof RuntimeFailure) || error.code !== 'RUNTIME_UNAVAILABLE') throw error;
        }
      }
      const resolver = new ResourceResolver(this.library.catalog);
      const sets: Json[] = [], emitted = new Set<string>();
      for (const id of candidates) {
        try {
          const file = await resolver.resolve(id, signal);
          if (emitted.has(file.absolutePath)) continue;
          const classification = await this.telemetryDocumentKinds.inspect(file.absolutePath);
          if (classification?.kind !== 'set') continue;
          const protocol = JSON.parse((await readFile(file.absolutePath, 'utf8')).replace(/^﻿/, '')) as Json;
          if (protocol.documentType !== 'vtm.protocol-set' || !Array.isArray(protocol.sources) || !protocol.sources.length) continue;
          emitted.add(file.absolutePath);
          sets.push({ resourceId: file.resourceId, name: protocol.protocolSetName ?? classification.name,
            sources: protocol.sources.map((entry: Json) => ({
              sourceId: entry.sourceId, groupName: entry.groupName, originalFilename: entry.originalFilename,
            })) });
        } catch (error) {
          if (signal.aborted) throw error;
        }
      }
      return { status: 'OK', configurations: Object.values(model.receivers), revision: model.receiverRevision, protocolSets: sets };
    }
    if (method === 'tm.source.configure') {
      const configuration = args.configuration as Json;
      const sourceIds = configuration?.protocolSourceIds;
      const protocolResourceId = configuration?.protocolResourceId;
      if (protocolResourceId) {
        this.access.checkReferences(scope, { protocolResourceId });
        const resource = await new ResourceResolver(this.library.catalog).resolve(protocolResourceId, signal);
        const source = scope.sources.find(item => item.id === resource.sourceId);
        requireValue(source?.resourceKind === 'tm_protocol', 'MODEL_LIBRARY_REQUIRED', '协议集必须属于当前型号登记的遥测协议资源。');
        const protocol = JSON.parse(await readFile(resource.absolutePath, 'utf8')) as Json;
        requireValue(protocol.documentType === 'vtm.protocol-set' && Array.isArray(protocol.sources), 'PROTOCOL_SET_REQUIRED', '接收通道只能绑定正式协议集。');
        const available = new Set(protocol.sources.map((entry: Json) => entry.sourceId).filter((id: unknown): id is string => typeof id === 'string'));
        requireValue(Array.isArray(sourceIds) && sourceIds.length > 0 && sourceIds.every((id: string) => available.has(id)), 'INVALID_SOURCE_BINDING', '请为接收通道选择属于该协议集的来源。');
      } else requireValue(!Array.isArray(sourceIds) || sourceIds.length === 0, 'PROTOCOL_SET_REQUIRED', '选择协议来源前请先指定协议集。');
      const model = await this.modelState(scope);const id=typeof configuration.id==='string'&&configuration.id?configuration.id:randomUUID();
      const candidate:Json={...configuration,id};const receivers={...model.receivers,[id]:candidate};
      const addressOf=(value:Json)=>String(value.listenAddress??value.bindAddress??'0.0.0.0'),wildcard=(address:string)=>address==='0.0.0.0'||address==='::';
      for(const [otherId,otherValue] of Object.entries(receivers))if(otherId!==id){const other=otherValue as Json;const samePort=other.port===candidate.port;const a=addressOf(other),b=addressOf(candidate);const overlap=a===b||wildcard(a)||wildcard(b);if(samePort&&overlap)requireValue(candidate.shareAddress===true&&other.shareAddress===true&&Boolean(candidate.multicastGroup)&&Boolean(other.multicastGroup),'ENDPOINT_CONFLICT','同地址和端口只能在双方启用地址复用并配置组播时共享。');}
      if(protocolResourceId){await this.initialize();requireValue(this.runtime.status().state==='READY','RUNTIME_UNAVAILABLE',this.startupError?.message??'遥测 Runtime 不可用。');const validationScope={...scope,receiverConfigurations:receivers};await this.runtime.call('tm.source.validate',this.checkedArguments(validationScope,{configuration:candidate,configurationId:id,protocolResourceId}),signal);}
      args.configuration=candidate;
    }
    if (method === 'tm.page.saveToProtocolSet') {
      const page = await this.pageForSet(args, scope);
      const result = await this.request('tm.protocolSet.pageSave', { ...args, page }, scope, signal);
      if (result.status !== 'OK') return result;
      const saved = await this.local('tm.page.save', args, scope); return { ...result, page: saved.page };
    }
    const createsProtocol = method === 'tm.protocol.create' || method === 'tm.protocolSet.create';
    const savesProtocolCopy = method === 'tm.protocol.patch' && !!args.saveTo;
    const savesImport = method === 'tm.protocol.importConfirm' && !!args.saveTo;
    const destination = args.saveTo && scope.sources.find(source => source.id === args.saveTo.sourceId);
    if (args.saveTo && (createsProtocol || ['tm.protocol.update', 'tm.protocol.patch', 'tm.protocol.importConfirm'].includes(method))) {
      requireValue(destination && isProtocolDirectory(destination, 'tm_protocol'),
        'MODEL_LIBRARY_REQUIRED', '请选择型号库中的协议目录或已登记的遥测协议目录。');
      if (destination && typeof args.saveTo.relativePath === 'string') {
        const target = path.resolve(destination.absolutePath, args.saveTo.relativePath).toLocaleLowerCase();
        requireValue(!scope.sources.some(source => source.type === 'file' && source.resourceKind !== 'tm_protocol'
          && source.absolutePath.toLocaleLowerCase() === target), 'RESOURCE_KIND_MISMATCH',
        '目标文件已登记为其他用途，请选择其他文件名。');
      }
    }
    if (!nativeMethods.includes(method)) return this.local(method, args, scope, signal);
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
    if (method.startsWith('tm.source.') || method === 'tm.decode') {
      const model = await this.modelState(scope);
      scope = { ...scope, receiverConfigurations: model.receivers };
      if (method === 'tm.source.start') {
        const remembered = model.preferences.saveLocations?.record;
        const directories = scope.sources.filter(source => source.type === 'directory');
        const configured = directories.find(source => source.id === remembered?.sourceId);
        const data = experimentDataSource(directories, scope.rootPath);
        const destination = configured ?? data ?? directories[0];
        requireValue(destination, 'RECORDING_DIRECTORY_REQUIRED', '请先在当前型号登记记录目录。');
        const previous = configured ? remembered?.relativeDirectory ?? '' : '';
        const directory = recordingSubdirectory(previous, destination === data);
        if (data && destination === data && directory === RECORDING_SUBDIRECTORY) await recordingDirectory(data, signal, true);
        args = { ...args, automaticRecordingTo: {
          sourceId: destination.id, relativePath: directory ? directory + '/recording.sqlite' : 'recording.sqlite',
        } };
      }
    }
    if (method === 'tm.recording.start' && typeof args.saveTo?.relativePath === 'string') {
      const data = experimentDataSource(scope.sources, scope.rootPath);
      if (data && args.saveTo.sourceId === data.id) {
        // Older dialogs submit just the file name. Native creates all session files in its parent.
        const target = args.saveTo.relativePath.replaceAll('\\', '/');
        const directory = path.posix.dirname(target);
        const name = path.posix.basename(target);
        if (name && name !== '.' && name !== '..' && !target.endsWith('/')
            && (directory === '.' || directory === RECORDING_SUBDIRECTORY)) {
          await recordingDirectory(data, signal, true);
          args = { ...args, saveTo: { ...args.saveTo, relativePath: RECORDING_SUBDIRECTORY + '/' + name } };
        }
      }
    }
    const normalized = { ...args, ...(args.protocolResourceId && !args.resourceId ? { resourceId: args.protocolResourceId } : {}), ...(args.expectedVersion && !args.version ? { version: args.expectedVersion } : {}), ...(method.startsWith('tm.protocolSet.') && args.sourceId && !args.protocolSourceId ? { protocolSourceId: args.sourceId } : {}) };
    let input = this.checkedArguments(scope, normalized), payloadFile: string | undefined;
    delete input.payloadDraftId;
    delete input.transientImport;
    if (transientImport) input.transientImport = true;
    const stagedMethods = ['tm.protocol.patch', 'tm.protocol.validate', 'tm.protocol.update', 'tm.protocol.create',
      'tm.protocol.importValidate', 'tm.protocol.importConfirm', 'tm.protocol.importSource', 'tm.protocolSet.create', 'tm.protocolSet.add',
      'tm.protocolSet.replace', 'tm.protocolSet.pageSave'];
    let result: Json;
    const timeoutMs = ['tm.protocol.import', 'tm.protocol.importValidate', 'tm.protocol.importConfirm', 'tm.protocol.importRemap'].includes(method) ? 120000 : 30000;
    try {
      if (stagedMethods.includes(method) && businessPayloadBytes(input) > 600000) {
        requireValue(scope.rootPath, 'ROOT_REQUIRED', '大型协议编辑需要当前型号主目录。');
        const root = await realpath(scope.rootPath!);
        const directory = path.join(root, '.vtsuite', 'tm-drafts');
        await mkdir(directory, { recursive: true });
        const actualDirectory = await realpath(directory);
        requireValue(path.relative(directory, actualDirectory) === '', 'OUTSIDE_REGISTERED_SCOPE', '协议草稿目录不能重定向。');
        const payloadDraftId = randomUUID();
        payloadFile = path.join(directory, payloadDraftId + '.payload.json');
        const payload: Json = {};
        for (const key of ['changes', 'protocol', 'metadata', 'protocolSourceId', 'source', 'page']) {
          if (key in input) { payload[key] = input[key]; delete input[key]; }
        }
        await writeFile(payloadFile, JSON.stringify(payload), { flag: 'wx' });
        input = { ...input, payloadDraftId };
      }
      result = await this.runtime.call(method, input, signal, timeoutMs) as Json;
    } finally { if (payloadFile) await rm(payloadFile, { force: true }); }
    if (pickedProtocolSourceToken && result.status === 'OK' && args.dryRun !== true)
      this.pickedProtocolSources.delete(pickedProtocolSourceToken);
    if (method === 'tm.protocol.list' && result.status === 'OK' && Array.isArray(result.items)) {
      const resolver = new ResourceResolver(this.library.catalog);
      const identified: Json[] = [];
      for (const item of result.items as Json[]) {
        try {
          if (typeof item.resourceId !== 'string') { identified.push(item); continue; }
          const resource = await resolver.resolve(item.resourceId, signal);
          const classification = await this.telemetryDocumentKinds.inspect(resource.absolutePath);
          if (!classification?.kind) continue;
          if (args.protocolSetsOnly && classification.kind !== 'set') continue;
          if (args.protocolsOnly && classification.kind !== 'protocol') continue;
          identified.push({ ...item, telemetryKind: classification.kind, documentValid: classification.valid,
            ...(classification.documentType === undefined ? {} : { documentType: classification.documentType }),
            ...(classification.name === undefined ? {} : { telemetryName: classification.name }),
            ...(classification.reason === undefined ? {} : { documentError: classification.reason }) });
        } catch (error) {
          if (signal.aborted) throw error;
        }
      }
      result.items = identified;
    }
    if (result.status === 'OK' && (createsProtocol || savesProtocolCopy || savesImport)) {
      const file = String(result.file?.path ?? '');
      try {
        const source = await this.library.catalog.register({
          modelId: scope.modelId,
          path: file,
          displayName: path.basename(file),
          resourceKind: 'tm_protocol',
          category: destination?.category || '协议与配置',
        }, signal);
        result.sourceId = source.id;
        result.catalogResourceId = resourceId(source.id, '');
      } catch (error) {
        throw new RuntimeFailure('CATALOG_REGISTRATION_PENDING', `协议已保存到 ${file}，型号库登记失败，请在型号库添加此文件。`, { path: file, cause: error instanceof Error ? error.message : String(error) });
      }
    }
    if (result.status === 'OK' && method === 'tm.protocolSet.replace' && args.dryRun === true) {
      result.sourceReplacementPreview = await this.sourceReplacementImpact(String(args.resourceId),
        String(args.protocolSourceId), String(args.sourceResourceId ?? ''), scope, signal, args.source?.protocol);
    }
    if (result.status === 'OK' && /tm\.(protocol\.(create|update|patch|importConfirm)|protocolSet\.)/.test(method)) {
      const file = String(result.file?.path ?? '');
      if (file) this.telemetryDocumentKinds.invalidate(file);
      else if (typeof result.resourceId === 'string') {
        try { this.telemetryDocumentKinds.invalidate((await new ResourceResolver(this.library.catalog).resolve(result.resourceId, signal)).absolutePath); }
        catch (error) { if (signal.aborted) throw error; }
      }
    }
    if (operation) result.operation = operation;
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

    }
    return result;
  }
  private async sourceReplacementImpact(resourceId: string, sourceId: string, incomingResourceId: string,
    scope: NativeModelScope, signal: AbortSignal, incomingProtocol?: Json) {
    const target = await this.request('tm.protocol.describe', { resourceId, saved: true, limit: 1 }, scope, signal);
    const protocol = target.protocol ?? target.metadata ?? {};
    const current = protocol.sources?.find((item: Json) => item.sourceId === sourceId);
    requireValue(current, 'SOURCE_NOT_FOUND', '替换来源已经改变，请重新读取协议集。');
    const readDefinitions = async (targetResourceId: string, targetSourceId?: string) => {
      const definitions: Json[] = [];
      let offset = 0;
      let version = '';
      for (;;) {
        const page = await this.request('tm.protocol.snapshot', { resourceId: targetResourceId,
          ...(targetSourceId ? { protocolSourceId: targetSourceId } : {}), saved: true, offset, limit: 500 }, scope, signal);
        if (offset === 0) version = String(page.version ?? '');
        definitions.push(...(page.definitions ?? page.telemetry ?? []));
        const total = Number(page.total ?? definitions.length);
        if (definitions.length >= total) return { definitions, version };
        requireValue(definitions.length > offset, 'PROTOCOL_PAGE_INCOMPLETE', '来源替换检查的定义分页不完整。');
        offset = definitions.length;
      }
    };
    const [before, after, model] = await Promise.all([
      readDefinitions(resourceId, sourceId),
      incomingResourceId ? readDefinitions(incomingResourceId) : Promise.resolve({
        definitions: (incomingProtocol?.telemetry ?? []) as Json[], version: 'picked',
      }),
      this.modelState(scope),
    ]);
    const indexById = (definitions: Json[]) => {
      const index = new Map<string, Json[]>();
      for (const definition of definitions) {
        const id = String(definition.id ?? definition.telemetryId ?? '');
        if (id) index.set(id, [...(index.get(id) ?? []), definition]);
      }
      return index;
    };
    const oldById = indexById(before.definitions), newById = indexById(after.definitions);
    const added: Json[] = [], modified: Json[] = [], deleted: Json[] = [], conflicts: Json[] = [];
    const impactedIds = new Set<string>();
    const describe = (id: string, definition?: Json) => ({ id, name: String(definition?.name ?? definition?.telemetryName ?? '') });
    const comparable = (definition: Json) => {
      const value = { ...definition }; delete value.identity; delete value.index; delete value.sourceId; delete value.protocolSourceId;
      return stableJson(value);
    };
    for (const id of new Set([...oldById.keys(), ...newById.keys()])) {
      const oldRows = oldById.get(id) ?? [], newRows = newById.get(id) ?? [];
      if (oldRows.length > 1 || newRows.length > 1) {
        conflicts.push(describe(id, newRows[0] ?? oldRows[0])); impactedIds.add(id);
      } else if (!oldRows.length) added.push(describe(id, newRows[0]));
      else if (!newRows.length) { deleted.push(describe(id, oldRows[0])); impactedIds.add(id); }
      else if (comparable(oldRows[0]) !== comparable(newRows[0])) { modified.push(describe(id, newRows[0])); impactedIds.add(id); }
    }
    const affectedReferences = model.pages.flatMap(page => page.references
      .filter(ref => (!page.protocolResourceId || page.protocolResourceId === resourceId)
        && ref.sourceId === sourceId && impactedIds.has(ref.telemetryId))
      .map(ref => ({ page: page.name, telemetryId: ref.telemetryId, saved: page.saved })));
    for (const view of protocol.displayViews ?? []) for (const reference of view.telemetry ?? view.references ?? []) {
      if (reference.sourceId === sourceId && impactedIds.has(String(reference.telemetryId ?? '')))
        affectedReferences.push({ page: String(view.name ?? view.pageId ?? '协议集显示页'), telemetryId: String(reference.telemetryId), saved: true });
    }
    const receiverChannels = Object.values(model.receivers)
      .filter(receiver => (!receiver.protocolResourceId || receiver.protocolResourceId === resourceId)
        && (receiver.protocolSourceIds ?? []).includes(sourceId))
      .map(receiver => String(receiver.name ?? receiver.id ?? '接收通道'));
    return { targetVersion: target.version, sourceVersion: after.version, sourceName: current.groupName,
      added, modified, deleted, conflicts, affectedReferences, receiverChannels };
  }
  private async packetOrganization(args:Json,scope:NativeModelScope,signal:AbortSignal):Promise<Json> {
    const rid=String(args.resourceId??'');this.access.checkReferences(scope,{resourceId:rid});
    return this.serial(scope.modelId,async()=>{
      const previous=await this.modelState(scope),next=clone(previous),savedBefore=clone(this.savedPages.get(scope.modelId)??[]);
      const key=JSON.stringify([rid,args.protocolSourceId??'']);
      const organizations=next.preferences.packetOrganizations??={};
      if(args.action==='list')return {status:'OK',organization:organizations[key]??emptyOrganization()};
      const snapshot=await this.request('tm.protocol.snapshot',{resourceId:rid,saved:true,limit:1},scope,signal);
      requireValue(args.version===snapshot.version,'VERSION_CONFLICT','协议已变化，请重新加载后操作。');
      const root=snapshot.protocol??snapshot.metadata;
      const source=root.documentType==='vtm.protocol-set'?root.sources?.find((v:Json)=>v.sourceId===(args.protocolSourceId??''))?.protocol:args.protocolSourceId?undefined:root;
      requireValue(source,'SOURCE_NOT_FOUND','协议来源不存在。');
      if(args.action==='assign')requireValue(source.telemetryModel?.packets?.some((v:Json)=>v.id===args.packetId),'PACKET_NOT_FOUND','分包已不存在，请重新加载。');
      if(args.action!=='move'){

        organizations[key]=organize(organizations[key]??emptyOrganization(),args);
        next.revision=randomUUID();await this.persist(scope,next,previous);this.state.set(scope.modelId,{root:scope.rootPath!,value:next});this.changed(scope.modelId);
        return {status:'OK',organization:organizations[key]};
      }
      const status=await this.request('tm.runtime.status',{},scope,signal),monitors=await this.request('tm.monitor.list',{},scope,signal);
      requireValue(!status.running&&!status.recording?.active&&!monitors.activeCount,'RUNTIME_BUSY','请先停止接收、记录和状态监视，再跨来源移动分包。');
      const resolved=await new ResourceResolver(this.library.catalog).resolve(rid,signal);
      const document=JSON.parse(await readFile(resolved.absolutePath,'utf8'));
      const moved=movePacket(document,args.protocolSourceId,args.targetSourceId,args.packetId,args.packetName);
      const checked=await this.request('tm.protocol.validate',{protocol:moved.protocol},scope,signal);
      requireValue(checked.valid,'PROTOCOL_INVALID',(checked.issues??[]).map((i:Json)=>i.message).join('；'));
      const remapPage=(page:TelemetryPage)=>page.protocolResourceId&&page.protocolResourceId!==rid?page:{...page,references:moved.remap(page.references),revision:randomUUID()};
      next.pages=next.pages.map(remapPage);
      next.preferences.plotTemplates=moved.remap(next.preferences.plotTemplates??[]);
      if(organizations[key])delete organizations[key].assignments[args.packetId];
      next.revision=randomUUID();
      await this.persist(scope,next,previous,savedBefore.map(remapPage));
      try {
        const result=await this.request('tm.protocol.update',{resourceId:rid,version:args.version,protocol:moved.protocol},scope,signal);
        requireValue(result.status==='OK','PACKET_MOVE_FAILED',result.message??'分包移动失败。');
        this.state.set(scope.modelId,{root:scope.rootPath!,value:next});this.changed(scope.modelId);return {...result,telemetryIds:moved.telemetryIds};
      } catch (error) {
        // Restore only the edited partitions. Receiver and other preference
        // changes merged from concurrent Hosts must survive a failed move.
        const rollback = clone(next);
        rollback.pages = previous.pages;
        rollback.revision = randomUUID();
        for (const key of ['packetOrganizations', 'plotTemplates']) {
          if (key in previous.preferences) rollback.preferences[key] = previous.preferences[key];
          else delete rollback.preferences[key];
        }
        await this.persist(scope, rollback, next, savedBefore);
        this.state.set(scope.modelId, { root: scope.rootPath!, value: rollback });
        throw error;
      }
    });
  }
  private async liveSnapshot(args: Json, scope: NativeModelScope, signal: AbortSignal): Promise<Json> {
    const ids: unknown = args.variableIds ?? [];
    requireValue(Array.isArray(ids) && ids.length <= 100 && ids.every(id => typeof id === 'string' && id.trim()),
      'INVALID_ARGUMENT', 'variableIds 必须是至多 100 个非空遥测 ID。');
    const variableIds = [...new Set((ids as string[]).map(id => id.trim()))];
    const status = await this.request('tm.runtime.status', {}, scope, signal);
    if (status.status !== 'OK') return status;
    const protocolResourceId = status.activeResourceId;
    const reception = Object.fromEntries(['state', 'running', 'port', 'receivedDatagrams', 'rejectedPackets', 'valueUpdates']
      .filter(key => status[key] !== undefined).map(key => [key, status[key]]));
    if (!variableIds.length) return { status: 'OK', protocolResourceId: protocolResourceId ?? null, reception, values: [] };
    requireValue(typeof protocolResourceId === 'string' && protocolResourceId, 'PROTOCOL_REQUIRED', '请先在遥测界面加载协议。');
    const references: Json[] = [];
    const unresolved: Json[] = [];
    for (const telemetryId of variableIds) {
      const result = await this.request('tm.telemetry.describe', { protocolResourceId, reference: { telemetryId }, limit: 2 }, scope, signal);
      if (result.status !== 'OK') return result;
      if (result.total === 1 && result.items?.[0]?.identity) references.push(result.items[0].identity);
      else unresolved.push({ telemetryId, reason: result.total ? 'AMBIGUOUS' : 'NOT_FOUND',
        candidates: (result.items ?? []).map((item: Json) => item.identity) });
    }
    const values: Json[] = [];
    if (references.length) {
      let offset = 0;
      for (;;) {
        const result = await this.request('tm.telemetry.values', { protocolResourceId, references, offset }, scope, signal);
        if (result.status !== 'OK') return result;
        for (const item of result.items) {
          if (item.quality === 'REFERENCE_INVALID') {
            unresolved.push({ ...item.identity, reason: 'REFERENCE_INVALID' });
            continue;
          }
          const summary = Object.fromEntries(['rawValue', 'engineeringValue', 'displayValue', 'unit', 'sampleTimeNs',
            'receiveTimeNs', 'source', 'streamEpoch', 'protocolVersion', 'quality', 'hasData', 'updateSequence'].filter(key => item[key] !== undefined)
            .map(key => [key, item[key]]));
          values.push({ ...item.identity, ...summary });
        }
        if (result.nextOffset == null) break;
        requireValue(result.nextOffset > offset, 'INCOMPLETE_VALUES', '当前值分页游标未前进。');
        offset = result.nextOffset;
      }
    }
    return { status: unresolved.length ? 'PARTIAL' : 'OK', protocolResourceId, reception, values, unresolved };
  }

  async forModel(method: string, args: Json, signal: AbortSignal) { return this.request(method, args, await this.access.forModel(args.modelId, signal), signal); }
  async forAgent(method: string, args: Json, agentId: string | undefined, signal: AbortSignal): Promise<Json> {
    const scope = await this.access.forAgent(agentId, args.modelId, signal); this.checkedArguments(scope, args);
    await this.policy.load();
    const decision = ['tm.protocol.create', 'agent.protocol.propose', 'tm.protocol.importConfirm',
      'tm.protocolSet.create', 'tm.protocolSet.add', 'tm.protocolSet.replace',
      'tm.page.create', 'tm.page.update'].includes(method);
    if (decision) this.policy.checkInferences(args.inferences, false);
    const decorate = (result: Json) => (decision || method === 'tm.runtime.status')
      ? { ...result, vtPolicy: this.policy.snapshot(), ...(decision && args.inferences !== undefined ? { inferences: args.inferences } : {}) }
      : result;
    requireValue(method !== 'tm.packet.organize' || args.action === 'list', 'OPERATOR_REQUIRED', '分包组织修改请在遥测工作台操作。');
    if (method === 'tm.live.snapshot') return this.liveSnapshot(args, scope, signal);
    if (method === 'agent.protocol.propose') return decorate(await this.propose(args, scope, signal));
    if (method === 'agent.protocol.review') return this.presentProposal(await this.review(args, scope, signal), args);
    if (method === 'tm.page.saveToProtocolSet') return this.proposeSetOperation('tm.protocolSet.pageSave', { ...args, page: await this.pageForSet(args, scope) }, scope, signal);
    if (method.startsWith('tm.protocolSet.') && !['tm.protocolSet.create', 'tm.protocolSet.exportSource'].includes(method)) return decorate(await this.proposeSetOperation(method, args, scope, signal));
    requireValue(!['tm.protocol.update', 'tm.protocol.patch'].includes(method), 'DRAFT_REQUIRED', 'Agent 修改协议必须经过草稿、差异、正式校验和应用。');
    if (method === 'tm.protocol.create' || method === 'tm.protocol.importConfirm' || method.startsWith('tm.protocolSet.') || method === 'tm.protocol.export') requireValue(args.overwrite !== true, 'DRAFT_REQUIRED', 'Agent 不能直接覆盖协议；现有协议修改必须经过草稿应用。');
    return decorate(await this.request(method, args, scope, signal));
  }
  // Internal UI lifecycle hook. Never accept a path, scope, or file name from the caller.
  async recoverRecordings(modelId: unknown, signal: AbortSignal) {
    await this.initialize();
    signal.throwIfAborted();
    requireValue(!this.disposed && this.runtime.status().state === 'READY', 'RUNTIME_UNAVAILABLE', '遥测 Runtime 不可用。');
    const scope = await this.access.forModel(modelId, signal);
    const sources = scope.sources.filter(source => source.type === 'directory' && source.category === '试验数据');
    if (!sources.length) return { status: 'OK', removed: 0, unlocked: 0 };
    return this.runtime.call('tm.recording.recover', this.access.nativeArguments({ ...scope, sources }, {}), signal, 60_000);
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
    const opened = await this.request('tm.protocol.describe', { ...args, saved: true }, scope, signal);
    requireValue(opened.version === args.expectedVersion, 'VERSION_CONFLICT', '协议版本已变化。');
    const diff: Json[] = [], identity: (number | Json)[] = Array.from({ length: opened.total }, (_, i) => i);
    for (const change of args.changes) {
      requireValue(Number.isInteger(change.index) && change.index >= 0 && (change.definition === null || change.definition && typeof change.definition === 'object'), 'INVALID_ARGUMENT', '每项 change 需要 index 和 definition（删除用 null）。');
      requireValue(change.index <= identity.length && (change.definition !== null || change.index < identity.length), 'INVALID_ARGUMENT', '草稿字段索引越界。');
      let before: Json | null = null;
      const original = identity[change.index];
      if (!change.insert && typeof original === 'number') {
        const snapshot = await this.request('tm.protocol.snapshot', { resourceId: args.protocolResourceId, protocolSourceId: args.protocolSourceId, saved: true, offset: original, limit: 1 }, scope, signal);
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
  async applyAgentProposal(args: Json, agentId: string | undefined, signal: AbortSignal, approve: (proposal: TelemetryProposal) => Promise<boolean>): Promise<Json> {
    const scope = await this.access.forAgent(agentId, args.modelId, signal), proposal = await this.review(args, scope, signal);
    await this.policy.load();
    const automatic = this.policy.mode === 'infer';
    if (proposal.state === 'APPLIED') return { ...proposal.result, alreadyApplied: true, draftId: proposal.draftId, vtPolicy: this.policy.snapshot() };
    requireValue(proposal.state === 'PROPOSED', 'DRAFT_INVALID', '无效草稿不能应用。'); requireValue(args.expectedVersion === proposal.expectedVersion, 'VERSION_CONFLICT', '应用版本与草稿不一致。');
    requireValue(automatic ? true : await approve(clone(proposal)), 'HUMAN_APPROVAL_REQUIRED', '未取得本次草稿应用审批；原协议未修改。');
    if (proposal.operation === 'tm.protocolSet.pageSave' && proposal.operationArguments?.pageId) await this.pageForSet(proposal.operationArguments, scope);
    const result = proposal.operation
      ? await this.request(proposal.operation, { ...proposal.operationArguments, version: proposal.expectedVersion, dryRun: false }, scope, signal)
      : await this.request('tm.protocol.patch', { resourceId: proposal.protocolResourceId, protocolSourceId: proposal.protocolSourceId, version: proposal.expectedVersion, changes: proposal.changes, metadata: proposal.metadata, overwrite: true }, scope, signal);
    if (result.status === 'OK') {
      if (proposal.operation === 'tm.protocolSet.pageSave' && proposal.operationArguments?.pageId) result.page = (await this.local('tm.page.save', proposal.operationArguments, scope)).page;
      proposal.state = 'APPLIED'; proposal.result = result; await this.saveDraft(scope, proposal);
    }
    return { ...result, draftId: proposal.draftId, approved: !automatic, authorization: automatic ? 'VT_MODE_INFER' : 'OPERATOR_REVIEW', vtPolicy: this.policy.snapshot() };
  }
}
