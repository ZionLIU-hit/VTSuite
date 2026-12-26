import { applyBinRoutes, readBinRoutes } from './bin-resource-routes.js';
import { boundRoutes, nativeCommunicationSettings } from '../../vtsuite-library/src/catalog/communication-settings.js';
import path from 'node:path';
import { lstat, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { protocolDestination } from './protocol-folder.js';
import { DecodeSnapshots } from './decode-snapshots.js';
import { VtPolicy } from './vt-policy.js';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { ResourceResolver, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import { businessPayloadBytes, LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import type { EventsService } from '../../vtsuite-events/src/index.js';
import { AgentWorkflows, type ProtocolProposal } from './agent-workflows.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { COMMAND_CATEGORY, isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { type ModelCommunicationSettingsService, communicationSettingsFor, type ModelCommunicationSettings } from '../../vtsuite-library/src/catalog/communication-settings.js';
import { preparesSend } from './send-method.js';
const api = new Set([
  'composition.preview', 'composition.save', 'composition.list',
  'protocol.patch.begin', 'protocol.patch.append', 'protocol.patch.cancel',
  'protocol.list', 'protocol.describe', 'protocol.open', 'protocol.close', 'protocol.validate', 'protocol.import', 'protocol.export', 'protocol.create', 'protocol.update', 'protocol.snapshot', 'protocol.destination', 'protocol.saveAs', 'protocol.template', 'protocol.command.create', 'protocol.command.remove', 'protocol.command.clone', 'protocol.category.list', 'protocol.category.rename', 'protocol.category.remove',
  'command.list', 'command.search', 'command.describe', 'command.preview', 'command.previewBatch', 'command.generate', 'command.decode', 'command.send', 'command.status', 'command.abort',
  'command.values.get', 'command.values.update', 'command.values.clear',
  'command.inputs.get', 'command.inputs.put', 'command.inputs.clear',
  'bin.list', 'bin.workset.openFile', 'bin.workset.openDirectory', 'bin.workset.list', 'bin.workset.refresh', 'bin.workset.remove', 'bin.workset.clear', 'bin.import', 'bin.describe', 'bin.metadata.get', 'bin.metadata.update', 'bin.read', 'bin.verify', 'bin.decode', 'bin.export', 'bin.send',
  'firmware.select', 'firmware.describe', 'firmware.status', 'symbol.search', 'memory.write.preview', 'memory.write.generate', 'memory.dump.preview', 'memory.dump.generate',
  'operation.result', 'artifact.create', 'artifact.list', 'artifact.describe', 'artifact.read', 'artifact.verify', 'artifact.decode', 'artifact.readback', 'artifact.export', 'artifact.send',
  'interface.list', 'interface.describe', 'interface.update', 'interface.review', 'interface.check', 'send.prepare', 'send.review', 'send.confirm',
].map(name => 'tc.' + name));
interface PickedProtocolImport {
  modelId: string;
  sourceFile: string;
  sourceId: string;
  sourceResourceId: string;
  sourceVersion: string;
  restoreResourceId: string;
  committing: boolean;
}
export class TelecommandService {
  readonly policy: VtPolicy;
  private readonly changeEpoch = randomUUID();
  private readonly revisions = new Map<string, number>();
  private readonly linkedSessions = new Set<string>();
  private readonly pickedProtocolImports = new Map<string, PickedProtocolImport>();
  async refreshPolicySessions() {
    const catalog = await this.library.catalog.load(new AbortController().signal);
    this.linkedSessions.clear(); for (const model of catalog.models) for (const id of [...(model.agentSessionIds ?? []), ...(model.agentSessionId ? [model.agentSessionId] : [])]) this.linkedSessions.add(id);
  }
  promptForScope(scope: unknown) {
    const id = (scope as { id?: string; sessionId?: string } | undefined)?.id ?? (scope as { sessionId?: string } | undefined)?.sessionId;
    return id && this.linkedSessions.has(id) ? `VTSuite 专业任务优先使用已注册的 vtsuite_* 工具，使用已绑定的型号与来源，缺少协议字段或资源身份时再查；协议修改走 propose→apply，编码与内存操作走原生 API，不用 shell 另写编码器。${this.policy.guidance()} VT 模式只决定专业任务的缺项处理，不替代 Runtime 发令审核、资源范围或版本检查。` : '';
  }
  async resolveModelSession(sessionId: string, signal: AbortSignal): Promise<boolean> {
    if (!sessionId) return false;
    if (this.linkedSessions.has(sessionId)) return true;
    const model = await this.library.project.modelForSession(sessionId, signal).catch(() => undefined);
    if (model) {
      this.linkedSessions.add(sessionId);
      return true;
    }
    return false;
  }
  async policyForUi(args: Record<string, unknown>, signal: AbortSignal) {
    await this.policy.load();
    if (typeof args.sessionId === 'string' && args.sessionId) {
      await this.resolveModelSession(args.sessionId, signal);
    }
    return { status: 'OK', available: true, ...this.policy.snapshot() };
  }
  private readonly decodeSnapshots = new DecodeSnapshots();
  readonly agentWorkflows = new AgentWorkflows(this);
  readonly access: LibraryScopeResolver;
  readonly communications: ModelCommunicationSettingsService;
  private readonly detachCommunications: () => void;
  private readonly communicationScope = new AsyncLocalStorage<NativeModelScope>();
  private release?: () => Promise<void>;
  private startup?: Promise<void>;
  private disposed = false;
  startupError?: { code: string; message: string };
  constructor(readonly runtime: RuntimeManager, readonly library: ReturnType<typeof createServices>, readonly events: EventsService) {
    this.policy = runtime.policy;
    this.access = new LibraryScopeResolver(library);
    this.communications = library.communications ?? communicationSettingsFor(library.catalog);
    this.detachCommunications = this.communications.attachRuntime(modelId => ({
      invoke: (method, args, signal) => this.rawCommunicationCall(modelId, method, args, signal, false),
      confirm: (method, args, signal) => this.rawCommunicationCall(modelId, method, args, signal, true),
    }));
  }
  private configurations(settings: ModelCommunicationSettings) {
    return nativeCommunicationSettings(settings);
  }
  private async rawCommunicationCall(modelId: string, method: string, args: Record<string, unknown>, signal: AbortSignal, confirm: boolean) {
    const current = this.communicationScope.getStore();
    const scope = current?.modelId === modelId ? { ...current } : await this.access.forModel(modelId, signal);
    const snapshot = await this.communications.snapshot(modelId, signal);
    if (snapshot) scope.interfaceConfigurations = this.configurations(snapshot);
    else delete scope.interfaceConfigurations;
    const input = this.access.nativeArguments(scope, { ...args, externalStorage: true });
    await this.startup;
    return confirm ? this.runtime.confirmOperatorAction('tc.interface.update', input, signal) : this.runtime.call(method, input, signal);
  }
  private async configuredScope(scope: NativeModelScope, signal: AbortSignal, needsRoot = false) {
    const state = await this.communicationScope.run(scope, () => this.communications.get(scope.modelId, signal));
    if (needsRoot && state.persisted !== true) throw new RuntimeFailure('ROOT_REQUIRED', '请先设置型号主目录并保存通信接口配置，再准备或确认发送。');
    return { ...scope, interfaceConfigurations: nativeCommunicationSettings(state.settings) };
  }
  initialize() {
    void this.policy.load().catch(() => {});
    if (this.startup) return this.startup;
    this.startup = this.runtime.acquire('vtsuite-telecommand-host', ['tc']).then(async release => { if (this.disposed) await release(); else this.release = release; }).catch(error => { this.startupError = { code: error.code ?? 'RUNTIME_UNAVAILABLE', message: error.message ?? String(error) }; });
    return this.startup;
  }
  async dispose() { this.disposed = true; this.detachCommunications(); this.pickedProtocolImports.clear(); await this.startup; await this.release?.(); this.release = undefined; }
  async status() {
    await this.startup;
    const state = this.runtime.status();
    if (state.state !== 'READY') return { status: this.startupError?.code ?? 'RUNTIME_UNAVAILABLE', message: '遥控服务不可用：' + (this.startupError?.message ?? state.error ?? state.state), runtime: state };
    const health = await this.runtime.call('runtime.health');
    const capability = (health.capabilities as Record<string, { loaded?: boolean }> | undefined)?.tc;
    if (!capability?.loaded) return { status: 'CAPABILITY_UNAVAILABLE', message: '遥控服务不可用：TC Core 尚未加载。', runtime: state, health };
    return { status: 'OK', runtime: state, health, version: await this.runtime.call('runtime.version') };
  }
  async restartForOperator() {
    await this.runtime.restart();
    if (!this.release) { this.startup = undefined; this.startupError = undefined; await this.initialize(); }
    return this.status();
  }
  createPickedProtocol(destination: { sourceId: string; relativePath: string }, registration: { absolutePath: string; category: string }, scope: NativeModelScope, signal: AbortSignal) {
    return this.request('tc.protocol.create', { ...destination, commands: [], categories: [] }, scope, signal, registration);
  }
  private pickedProtocolScope(picked: PickedProtocolImport, scope: NativeModelScope): NativeModelScope {
    return { ...scope, sources: [...scope.sources, {
      id: picked.sourceId, modelId: scope.modelId, absolutePath: picked.sourceFile, type: 'file',
      displayName: path.basename(picked.sourceFile), category: '协议与配置', resourceKind: 'tc_protocol',
    }] };
  }
  private async closePickedProtocolDocument(picked: PickedProtocolImport, importScope: NativeModelScope, scope: NativeModelScope) {
    const cleanupSignal = new AbortController().signal;
    const input = this.access.nativeArguments(importScope, { protocolResourceId: picked.sourceResourceId });
    await this.runtime.call('tc.protocol.close', input, cleanupSignal).catch(() => {});
    if (picked.restoreResourceId && picked.restoreResourceId !== picked.sourceResourceId) {
      await this.request('tc.protocol.open', { protocolResourceId: picked.restoreResourceId }, scope, cleanupSignal).catch(() => {});
    }
  }
  async preparePickedProtocolImport(sourceFile: string, restoreResourceId: string, scope: NativeModelScope, signal: AbortSignal) {
    const sourceId = randomUUID(), sourceResourceId = resourceId(sourceId, '');
    const picked: PickedProtocolImport = { modelId: scope.modelId, sourceFile, sourceId, sourceResourceId,
      sourceVersion: '', restoreResourceId, committing: false };
    const importScope = this.pickedProtocolScope(picked, scope);
    let imported = false;
    try {
      const preview = await this.request('tc.protocol.import', { protocolResourceId: sourceResourceId }, importScope, signal);
      imported = true;
      const version = typeof preview.version === 'string' ? preview.version : '';
      if (preview.status !== 'OK' || !version) throw new RuntimeFailure('INVALID_PROTOCOL', '遥控协议导入没有返回有效版本，无法安全确认。');
      picked.sourceVersion = version;
      for (const [token, pending] of this.pickedProtocolImports) {
        if (pending.modelId === scope.modelId) this.pickedProtocolImports.delete(token);
      }
      const token = randomUUID();
      this.pickedProtocolImports.set(token, picked);
      const sourceName = path.basename(sourceFile);
      const suggestedFilename = path.basename(sourceName, path.extname(sourceName)) + ' - 导入.json';
      return { status: 'OK', token, sourceName, sourceFormat: String(preview.sourceFormat ?? path.extname(sourceFile).slice(1).toUpperCase()),
        sourceVersion: version, commandCount: Number(preview.commandCount ?? 0), categories: Array.isArray(preview.categories) ? preview.categories.map(String) : [],
        warnings: Array.isArray(preview.warnings) ? preview.warnings.map(String) : [], suggestedFilename };
    } finally {
      if (imported) await this.closePickedProtocolDocument(picked, importScope, scope);
    }
  }
  cancelPickedProtocolImport(token: string, modelId: string) {
    const picked = this.pickedProtocolImports.get(token);
    if (!picked) return { status: 'OK', cancelled: true };
    if (picked.modelId !== modelId) throw new RuntimeFailure('MODEL_SCOPE_DENIED', '导入预览不属于当前型号。');
    if (picked.committing) throw new RuntimeFailure('IMPORT_IN_PROGRESS', '导入正在提交，不能同时取消。');
    this.pickedProtocolImports.delete(token);
    return { status: 'OK', cancelled: true };
  }
  async commitPickedProtocolImport(token: string, destinationSourceId: string, relativePath: string, scope: NativeModelScope, signal: AbortSignal, folder = '') {
    const picked = this.pickedProtocolImports.get(token);
    if (!picked || picked.modelId !== scope.modelId) throw new RuntimeFailure('IMPORT_TOKEN_EXPIRED', '导入预览已取消或失效，请重新选择源文件。');
    if (picked.committing) throw new RuntimeFailure('IMPORT_IN_PROGRESS', '此导入预览正在提交，请稍候。');
    let imported = false;
    let completed = false;
    picked.committing = true;
    const importScope = this.pickedProtocolScope(picked, scope);
    try {
      const preview = await this.request('tc.protocol.import', { protocolResourceId: picked.sourceResourceId }, importScope, signal);
      imported = true;
      const version = typeof preview.version === 'string' ? preview.version : '';
      if (!version || version !== picked.sourceVersion) {
        this.pickedProtocolImports.delete(token);
        throw new RuntimeFailure('PROTOCOL_CHANGED', '源协议在预览后发生变化，请重新选择并解析。');
      }
      const target = await protocolDestination(importScope, destinationSourceId, folder, relativePath, signal);
      const result = await this.request('tc.protocol.saveAs', {
        protocolResourceId: picked.sourceResourceId, expectedVersion: picked.sourceVersion,
        ...target.destination, overwrite: false,
      }, target.scope, signal, target.registration);
      if (result.status !== 'OK') throw new RuntimeFailure(String(result.status ?? 'IMPORT_FAILED'), String(result.message ?? '导入并保存遥控协议失败。'));
      completed = true;
      return result;
    } catch (error) {
      const code = String((error as { code?: string }).code ?? '');
      if (['PROTOCOL_CHANGED', 'PROTOCOL_PARSE_FAILED', 'PROTOCOL_INVALID', 'INVALID_PROTOCOL'].includes(code)) this.pickedProtocolImports.delete(token);
      throw error;
    } finally {
      if (imported) await this.closePickedProtocolDocument(picked, importScope, scope);
      if (completed) this.pickedProtocolImports.delete(token);
      else if (this.pickedProtocolImports.has(token)) picked.committing = false;
    }
  }
  async request(method: string, args: Record<string, unknown>, scope: NativeModelScope, signal: AbortSignal, pickedFile?: { absolutePath: string; category: string }, checkOwner?: () => void): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    if (!api.has(method)) throw new RuntimeFailure('METHOD_NOT_FOUND', '未开放此遥控 API。');
    if (preparesSend(method) && this.runtime.options?.tcEnabled === false)
      throw new RuntimeFailure('CAPABILITY_DISABLED', '遥控通信已关闭，不能提交发令请求。');
    await this.startup;
    if (this.runtime.status().state !== 'READY') throw new RuntimeFailure(this.startupError?.code ?? 'RUNTIME_UNAVAILABLE', '遥控服务不可用：' + (this.startupError?.message ?? this.runtime.status().error ?? '请检查或受控重启 Runtime。'));
    if (method.startsWith('tc.interface.')) return this.communicationScope.run(scope, async () => {
      const state = await this.communications.get(scope.modelId, signal), settings = state.settings!;
      const target = args.targetType === 'dynamics' ? 'dynamics' : 'standard';
      if (args.targetType !== undefined && args.targetType !== 'standard' && args.targetType !== 'dynamics') throw new RuntimeFailure('INVALID_TARGET_TYPE', '目标必须为 standard/dynamics。');
      const {routes,labels} = boundRoutes(settings);
      const route = routes.find(item => item.interfaceId === args.interfaceId);
      if (args.interfaceId !== undefined && !route)
        throw new RuntimeFailure('INVALID_INTERFACE', '未找到该目标下的指定接口。');
      const endpoint = { ...(route ?? nativeCommunicationSettings(settings)[target]), revision:settings.revision };
      if (method === 'tc.interface.list') {
        const interfaces = routes.filter(r => !r.deleted).map(configuration => ({
          targetType:configuration.targetType,
          configuration:{...configuration,...labels.get(configuration.interfaceId),revision:settings.revision},
        }));
        return { status:'OK', interfaces, persisted:state.persisted, revision:settings.revision };
      }
      if (method === 'tc.interface.describe' && endpoint.deleted)
        throw new RuntimeFailure('INTERFACE_CHANGED', '请先配置并选择发送接口和封装。');
      if (method === 'tc.interface.describe') return { status: 'OK', targetType: endpoint.targetType, configuration: endpoint, deviceConnectionVerified: false, persisted: state.persisted };
      if (route && method !== 'tc.interface.check') throw new RuntimeFailure('INVALID_INTERFACE', '请从型号通信接口设置修改命名接口。');
      if (method === 'tc.interface.check') return this.communications.check(scope.modelId, endpoint.targetType, route ? { ...endpoint, ...(args.configuration ?? {}), interfaceId: route.interfaceId } : args.configuration ?? endpoint, signal);
      if (method === 'tc.interface.review') return this.communications.review(scope.modelId, target, args.configuration, String(args.expectedRevision ?? settings.revision), signal);
      return this.communications.update(scope.modelId, target, args.configuration, String(args.expectedRevision ?? settings.revision), undefined, signal);
    });
    const createsSend = preparesSend(method);
    if (method.startsWith('tc.composition.')) {
      this.access.checkReferences(scope, args);
      // A composition is always local. Use the same interface snapshot as a generated
      // command for its BIN binding, without creating a pending send or a send receipt.
      if (method === 'tc.composition.save' || method === 'tc.composition.preview')
        scope = await this.configuredScope(scope, signal);
    }
    if (createsSend || /^tc\.(command|memory)\..*(preview|generate)/.test(method)) scope = await this.configuredScope(scope, signal, createsSend);
    const writesProtocol = ['tc.protocol.create', 'tc.protocol.saveAs', 'tc.protocol.export'].includes(method);
    if (writesProtocol && typeof args.sourceId === 'string' && typeof args.relativePath === 'string') {
      const directory = scope.sources.find(source => source.id === args.sourceId);
      if (directory) {
        if (method !== 'tc.protocol.export' && !isProtocolDirectory(directory, 'tc_protocol')) {
          throw new RuntimeFailure('RESOURCE_KIND_MISMATCH', '遥控协议库必须保存到型号库登记的遥控协议目录。');
        }
        const target = path.resolve(directory.absolutePath, args.relativePath);
        const existing = scope.sources.find(source => source.type === 'file' && source.absolutePath.toLocaleLowerCase() === target.toLocaleLowerCase());
        if (existing && existing.resourceKind !== 'tc_protocol') throw new RuntimeFailure('RESOURCE_KIND_MISMATCH', '目标已有其他用途登记，请先在型号库确认其用途，不能直接覆盖。');
      }
    }
    // Snapshots are local metadata. Never send them to the encoder or include
    // them in the operation ID that controls idempotent file creation.
    let snapshot, snapshotWarning;
    if (method === 'tc.command.generate' || (method === 'tc.command.decode' && args.specialSnapshot != null)) {
      try { snapshot = await this.decodeSnapshots.prepare(scope, args); }
      catch (error) {
        if (args.specialSnapshot != null) throw error;
        snapshotWarning = '参数总表不可用，未保存本次反解快照。';
      }
    }
    if ('specialSnapshot' in args) {
      args = { ...args };
      delete args.specialSnapshot;
      if (method === 'tc.command.decode') {
        delete args.parameters;
        delete args.commandId;
      }
    }
    const importCommit = method === 'tc.bin.import' && args.confirmCopy === true;
    const generation = ['tc.command.generate', 'tc.memory.write.generate', 'tc.memory.dump.generate'].includes(method);
    const operationId = importCommit
      ? createHash('sha256').update(JSON.stringify([args.resourceId, args.expectedVersion, Object.entries(args.decisions ?? {}).sort()])).digest('hex')
      : generation ? (args.operationId ?? (args.saveTo
        ? createHash('sha256').update(JSON.stringify([method, args], (_key, value) =>
          value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)).digest('hex')
        : randomUUID())) : method === 'tc.operation.result' ? args.operationId : undefined;
    const input = this.access.nativeArguments(scope, operationId ? { ...args, operationId } : args);
    const binRoutes = await readBinRoutes(method, scope, signal);
    // The native summary omits content identities, including edited BINs. Use
    // the hashed index for mapped models only. Clients already follow nextOffset.
    if (binRoutes && method === 'tc.bin.list' && input.authoringSummary === true && input.openedOnly === true) {
      input.authoringSummary = false;
      if (typeof input.limit === 'number' && input.limit > 500 && input.limit <= 2000) input.limit = 500;
    }
    const timeout = method === 'tc.firmware.select' || method.startsWith('tc.memory.') || method === 'tc.symbol.search' || method === 'tc.protocol.import' || importCommit ? 120000 : 30000;
    const readReceipt = async () => {
      let offset = 0;
      const rows: unknown[] = [];
      for (;;) {
        const page = await this.runtime.call('tc.operation.result', this.access.nativeArguments(scope, { operationId, offset }), signal);
        const key = String(page.listKey);
        if (!Array.isArray(page[key]) || (page.operationId && page.operationId !== operationId))
          throw new RuntimeFailure('INVALID_RECEIPT', '产物回执不完整或操作 ID 不符。');
        rows.push(...(page[key] as unknown[]));
        if (page.nextOffset == null && page.total != null && page.total !== rows.length)
          throw new RuntimeFailure('INVALID_RECEIPT', '产物回执总数与分页条目数不符。');
        if (page.nextOffset == null) return { ...page, offset: 0, [key]: rows };
        const next = Number(page.nextOffset);
        if (!Number.isInteger(next) || next <= offset) throw new RuntimeFailure('INVALID_CURSOR', '产物回执分页未前进。');
        offset = next;
      }
    };
    let result: Record<string, any>;
    let payloadFile: string | undefined;
    delete input.tcPayloadId;
    try {
      const stage = ['tc.command.previewBatch', 'tc.command.preview', 'tc.command.generate',
        'tc.memory.write.preview', 'tc.memory.write.generate', 'tc.memory.dump.preview', 'tc.memory.dump.generate'].includes(method);
      if (stage && businessPayloadBytes(input) > 600000) {
        if (!scope.rootPath) throw new RuntimeFailure('ROOT_REQUIRED', '大型遥控请求需要当前型号主目录。');
        const directory = path.join(await realpath(scope.rootPath), '.vtsuite', 'tc-payloads');
        await mkdir(directory, { recursive: true });
        if (path.relative(directory, await realpath(directory)) !== '') throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '遥控载荷目录不能重定向。');
        const tcPayloadId = randomUUID();
        payloadFile = path.join(directory, tcPayloadId + '.json');
        const payload: Record<string, unknown> = {};
        for (const key of ['items', 'operations', 'addresses', 'parameters']) {
          if (key in input) { payload[key] = input[key]; delete input[key]; }
        }
        await writeFile(payloadFile, JSON.stringify(payload), { flag: 'wx' });
        input.tcPayloadId = tcPayloadId;
      }
      // Recheck at dispatch, after asynchronous scope and interface resolution.
      if (createsSend) checkOwner?.();
      try {
        result = method === 'tc.operation.result' && operationId
          ? await readReceipt() : await this.runtime.call(method, input, signal, timeout);
      }
      catch (error) {
        if (!operationId || method === 'tc.operation.result' || signal.aborted) throw error;
        // Recover the receipt without invoking a second write.
        try { result = await readReceipt(); } catch { throw error; }
      }
    } finally { if (payloadFile) await rm(payloadFile, { force: true }); }
    if (result.receipt) result = await readReceipt();
    if (binRoutes && result.status === 'OK') result = applyBinRoutes(binRoutes, result);
    if (result.status === 'OK') {
      if (method === 'tc.bin.decode' || method === 'tc.command.decode') {
        await this.decodeSnapshots.enrich(scope, result, signal, snapshot);
      } else if (method === 'tc.command.generate') {
        if (snapshotWarning) result.snapshotWarning = snapshotWarning;
        if (snapshot) {
          const artifact = (result.artifacts ?? result.files)?.[0];
          const hash = String(artifact?.content_sha256 ?? artifact?.sha256 ?? '');
          const source = artifact?.source_command_id ?? artifact?.sourceCommandId;
          try {
            if (source && source !== snapshot.commandId) throw new Error('生成回执中的指令与快照不符。');
            if (await this.decodeSnapshots.save(scope, hash, snapshot))
              result.snapshotWarning = '相同 BIN 对应多份不同的生成记录，反解时不能自动确认。';
          } catch {
            // The native write already succeeded. Do not ask for a second write.
            result.snapshotWarning = 'BIN 已生成，但反解快照未保存。';
          }
        }
      }
    }
    if (method === 'tc.bin.import' && result.status === 'IMPORT_REVIEW_REQUIRED' && !args.offset) {
      const entries = [...result.entries];
      let cursor = result.nextOffset;
      while (cursor != null) {
        if (cursor !== entries.length) throw new RuntimeFailure('INVALID_CURSOR', '导入计划分页未前进。');
        const page = await this.runtime.call(method, { ...input, offset: cursor }, signal, timeout);
        if (page.sourceVersion !== result.sourceVersion) throw new RuntimeFailure('RESOURCE_CHANGED', '导入来源已变化，请重新预览。');
        entries.push(...(page.entries as unknown[]));
        if (page.nextOffset === cursor) throw new RuntimeFailure('INVALID_CURSOR', '导入计划分页未前进。');
        cursor = page.nextOffset;
      }
      result = { ...result, entries, nextOffset: null };
    }
    if (writesProtocol && method !== 'tc.protocol.export' && result.status === 'OK' && typeof result.resourceId === 'string') {
      const absolutePath = pickedFile?.absolutePath ?? (await new ResourceResolver(this.library.catalog).resolve(result.resourceId, signal)).absolutePath;
      if (/\.(json|xml)$/i.test(absolutePath)) {
        try {
          const registered = await this.library.catalog.register({ modelId: scope.modelId, path: absolutePath, displayName: path.basename(absolutePath), category: pickedFile?.category ?? '协议与配置', resourceKind: 'tc_protocol', tags: ['遥控协议'] }, signal);
          result.resourceId = resourceId(registered.id, ''); result.sourceId = registered.id;
          if (pickedFile) result.path = registered.absolutePath;
        } catch (error) {
          throw new RuntimeFailure('CATALOG_REGISTRATION_PENDING', `协议已保存到 ${absolutePath}，登记失败。请在型号库添加此文件。`, { cause: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    const artifacts = result.artifacts as Record<string, unknown>[] | undefined;
    const files = result.files as Record<string, unknown>[] | undefined;
    const generated = artifacts ?? files;
    if (result.status === 'OK' && Array.isArray(generated) && generated.length) {
      const resumable = !!result.operationId && Number.isSafeInteger(result.registeredCount);
      let registeredCount = resumable ? result.registeredCount : 0;
      try {
        const files = generated.filter(file => typeof file.path === 'string');
        if (resumable && (files.length !== generated.length || registeredCount < 0 || registeredCount > files.length))
          throw new RuntimeFailure('INVALID_RECEIPT', '回执登记数量或文件路径异常。');
        // Operation receipts are immutable. The catalog keeps the old path when
        // the user archives a flat BIN or copies a generated cache entry.
        if (method === 'tc.artifact.list' || result.operationId) {
          const catalog = await this.library.catalog.load(signal);
          const sources = catalog.sources.filter(source => source.modelId === scope.modelId && source.type === 'file');
          const key = (value: string) => path.normalize(value).toLowerCase();
          const current = new Map(sources.map(source => [key(source.absolutePath), source]));
          const moved = new Map(sources.filter(source => source.previousBinPath && source.resourceKind === 'command_library')
            .map(source => [key(source.previousBinPath!), source]));
          for (const file of files) {
            const previous = file.path as string;
            let source = current.get(key(previous));
            if (!source) {
              source = moved.get(key(previous));
              // A new, explicitly named save can reuse a former root filename.
              if (source && scope.rootPath && path.relative(path.join(scope.rootPath, '指令'), path.dirname(previous)) === ''
                && await lstat(previous).catch(error => { if (error.code !== 'ENOENT') throw error; })) source = undefined;
            }
            if (!source) continue;
            if (method !== 'tc.artifact.list') await sourceRoot(source, signal);
            file.path = source.absolutePath;
            file.sourceId = source.id;
            file.resourceId = resourceId(source.id, '');
          }
          // Inspection must not register files or repopulate a cleared workset.
          if (method === 'tc.artifact.list' || (resumable && registeredCount === files.length)) return result;
        }
        const registered = await this.library.catalog.registerMany(files.map(file => ({
          modelId: scope.modelId, path: file.path, displayName: file.name ?? file.source_command_id ?? '遥控 BIN',
          category: COMMAND_CATEGORY, resourceKind: 'command_library', tags: ['遥控', 'BIN', 'Runtime 产物'],
        })), signal);
        const rows = files.map((file, index) => {
          const source = registered[index];
          file.sourceId = source.id; file.resourceId = resourceId(source.id, ''); file.path = source.absolutePath;
          const alias = typeof file.generatedSourceId === 'string' && typeof file.generatedRelativePath === 'string'
            ? scope.sources.find(s => s.id === file.generatedSourceId && s.type === 'directory' &&
                path.relative(path.resolve(s.absolutePath, file.generatedRelativePath as string), source.absolutePath) === '')
            : undefined;
          return { resourceId: file.resourceId, targetType: file.target_type ?? file.targetType,
            ...(alias && { generatedAlias: resourceId(alias.id, file.generatedRelativePath as string) }),
            sourceCommandId: file.source_command_id ?? file.sourceCommandId,
            payloadSemantics: file.binary_payload_semantics ?? file.payloadSemantics ?? 'command_payload' };
        });
        const fresh = await this.access.forModel(scope.modelId, signal); fresh.actor = scope.actor;
        for (let offset = registeredCount; offset < rows.length; offset += 100) {
          const ids = new Set(registered.slice(offset, offset + 100).map(source => source.id));
          for (const file of files.slice(offset, offset + 100))
            if (typeof file.generatedSourceId === 'string') ids.add(file.generatedSourceId);
          const chunkScope = { ...fresh, sources: fresh.sources.filter(source => ids.has(source.id)) };
          const chunk = rows.slice(offset, offset + 100);
          const opened = await this.runtime.call('tc.bin.workset.openBatch', this.access.nativeArguments(chunkScope, {
            rows: chunk, ...(resumable && { registrationId: result.operationId, registrationOffset: offset }),
          }), signal);
          if (opened.status !== 'OK' || (resumable && opened.count !== chunk.length))
            throw new RuntimeFailure('INCOMPLETE_BATCH', '工作集登记未完整提交。');
          registeredCount += chunk.length;
          if (resumable) result.registeredCount = registeredCount;
        }
      } catch (error) {
        if (!result.operationId) throw error;
        throw new RuntimeFailure('ARTIFACT_REGISTRATION_PENDING',
          `BIN 已写入，型号库或工作集登记尚未完成。操作 ID ${result.operationId}。请使用 tc.operation.result 和此操作 ID 恢复登记，勿重新生成。`,
          { operationId: result.operationId, registeredCount, cause: error instanceof Error ? error.message : String(error) });
      }
    }
    if (result.status === 'OK' && /^(tc\.protocol\.(update|create|saveAs|export|command\.|category\.)|tc\.composition\.save|tc\.command\.generate|tc\.memory\..*\.generate|tc\.bin\.(import|metadata\.update|workset\.(openFile|openDirectory|remove|clear)))/.test(method)) this.revisions.set(scope.modelId, (this.revisions.get(scope.modelId) ?? 0) + 1);
    return result;
  }
  async synchronize(args: Record<string, unknown>, signal: AbortSignal) {
    const scope = await this.access.forModel(args.modelId, signal); this.access.checkReferences(scope, args);
    let protocolStamp: string | undefined;
    if (typeof args.protocolResourceId === 'string' && args.protocolResourceId) {
      const resource = await new ResourceResolver(this.library.catalog).resolve(args.protocolResourceId, signal);
      const metadata = await stat(resource.absolutePath); protocolStamp = `${metadata.size}:${Math.trunc(metadata.mtimeMs)}`;
    }
    const sources = (await this.library.catalog.load(signal)).sources.filter(source => source.modelId === scope.modelId);
    return { status: 'OK', revision: `${this.changeEpoch}:${this.revisions.get(scope.modelId) ?? 0}`, sourceRevision: sources.map(source => `${source.id}:${source.updatedAt}:${source.absolutePath}:${source.resourceKind}`).sort().join('|'), protocolStamp };
  }
  async checkCommandInputs(args: Record<string, any>, scope: NativeModelScope, signal: AbortSignal) {
    this.access.checkReferences(scope, args);
    let offset = 0; const missing: string[] = []; let version: unknown;
    do {
      const result = await this.request('tc.command.describe', { protocolResourceId: args.protocolResourceId, commandId: args.commandId, fieldOffset: offset, fieldLimit: 1000 }, scope, signal) as Record<string, any>;
      if (version && version !== result.protocolVersion) throw new RuntimeFailure('VERSION_CONFLICT', '读取参数时协议已变化。'); version = result.protocolVersion;
      for (const field of result.definition.parameters ?? []) {
        if (field.input_mode === 'fixed' || ['校验和', '自动长度'].includes(field.input_type) || field.packet_field_automatic || field.packet_role && field.initial_value !== undefined) continue;
        const value = args.parameters?.[field.name]; if (value === undefined || value === null || typeof value === 'string' && !value.trim()) missing.push(`parameters.${field.name}`);
      }
      if (result.nextFieldOffset == null) break;
      if (result.nextFieldOffset <= offset) throw new RuntimeFailure('INVALID_PAGINATION', '参数分页没有前进。'); offset = result.nextFieldOffset;
    } while (true);
    this.policy.requireFields(missing);
  }
  async forModel(method: string, args: Record<string, unknown>, signal: AbortSignal, checkOwner?: () => void): Promise<Record<string, unknown>> {
    return this.request(method, args, await this.access.forModel(args.modelId, signal), signal, undefined, checkOwner);
  }
  async forAgent(method: string, args: Record<string, unknown>, agentId: string | undefined, signal: AbortSignal): Promise<Record<string, unknown>> {
    const scope = await this.access.forAgent(agentId, args.modelId, signal);
    if (agentId) this.linkedSessions.add(agentId);
    await this.policy.load();
    const decision = /generate|preview|prepareByName|agent\.protocol\.propose|metadata\.update/.test(method);
    this.policy.checkInferences(args.inferences, decision && /generate|agent\.protocol\.propose/.test(method));
    const decorate = (result: Record<string, unknown>) => ({ ...result, vtPolicy: this.policy.snapshot(), ...(decision ? { inferences: args.inferences ?? [] } : {}) });
    if (['tc.command.preview', 'tc.command.generate'].includes(method) || method === 'tc.send.prepare' && args.commandId) await this.checkCommandInputs(args, scope, signal);
    if (/memory.*write/.test(method) || method === 'agent.memory.generate' && args.operation === 'write') { const operations = args.operations as Record<string, unknown>[] | undefined; this.policy.requireFields(operations ? operations.flatMap((row, index) => row.value === undefined && row.values === undefined ? [`operations[${index}].value`] : []) : args.value === undefined && !args.addresses ? ['value'] : []); }
    if (method === 'tc.runtime.status') return decorate({ ...await this.status(), modelId: scope.modelId });
    if (method === 'event.query' || method === 'event.describe') return decorate(await this.events.request(method.slice(6), args, scope, signal));
    if (method === 'agent.command.prepareByName') return decorate(await this.agentWorkflows.prepareByName(args, scope, signal));
    if (method === 'agent.memory.generate') return decorate(await this.agentWorkflows.generateMemory(args, scope, signal));
    if (method === 'agent.protocol.propose') return decorate(await this.agentWorkflows.propose(args, scope, signal));
    // Agent-facing primitives are deliberately narrower than the UI API.
    if (!agentMethods.has(method)) throw new RuntimeFailure('OPERATOR_ONLY', '此操作不开放给普通 Agent；协议写入必须经草稿流程，物理发送需要 Runtime 人工凭据。');
    if (method === 'tc.interface.update' && (args.configuration as { mode?: string } | undefined)?.mode === 'real') throw new RuntimeFailure('HUMAN_APPROVAL_REQUIRED', '真实目标配置必须由操作者独立审核。');
    const result = await this.request(method, args, scope, signal);
    // Keep full wire bytes in the Native request/event record, not repeatedly
    // in the Agent's dialogue. The review UI reads the original Native object.
    const request = result.request as Record<string, unknown> | undefined;
    if (request && typeof request.hex === 'string' && request.hex.length > 4096) { request.hexPreview = request.hex.slice(0, 4096); request.hexPreviewTruncated = true; delete request.hex; }
    return decorate(result);
  }
  async applyAgentProposal(args: Record<string, unknown>, agentId: string | undefined, signal: AbortSignal, approve: (proposal: ProtocolProposal) => Promise<boolean>): Promise<Record<string, unknown>> {
    const scope = await this.access.forAgent(agentId, args.modelId, signal);
    await this.policy.load();
    const automatic = this.policy.mode === 'infer';
    const result = await this.agentWorkflows.apply(args, scope, signal, proposal => automatic ? Promise.resolve(true) : approve(proposal));
    return { ...result, approved: !automatic, authorization: automatic ? 'VT_MODE_INFER' : 'OPERATOR_REVIEW', vtPolicy: this.policy.snapshot() };
  }
  // UI-only working copies are not exposed through the generic TC tool API.
  async editCatalogForOperator(action: 'open' | 'save' | 'preview' | 'changes' | 'routePreview' | 'routeApply', scope: NativeModelScope,
      args: Record<string, unknown>, signal: AbortSignal) {
    await this.startup;
    if (scope.actor.kind !== 'ui') throw new RuntimeFailure('MODEL_SCOPE_DENIED','请在指令库中编辑。');
    const bound = (action === 'save' || action === 'preview' || action === 'routePreview' || action === 'routeApply') && (args.defaultInterfaceId || args.routeMap) ? await this.configuredScope(scope, signal) : scope;
    if (action === 'routePreview' || action === 'routeApply') {
      const groupRules = args.routeMap ? (await this.communications.getRouteDefaults(scope.modelId, signal)).rules : [];
      const settings = args.routeMap ? await this.communications.snapshot(scope.modelId, signal) : undefined;
      if (settings && settings.revision !== args.interfaceRevision)
        throw new RuntimeFailure('INTERFACE_CHANGED','接口或封装已变化，请刷新重选。');
      const labels = settings ? [...boundRoutes(settings).labels] : [];
      const legacy = labels.filter(([,v]) => v.legacyTarget);
      const routeMap = Array.isArray(args.routeMap) ? [...args.routeMap] : undefined;
      if (routeMap) for (const [id, label] of legacy) {
        if (label.endpointId !== 'standard' && label.endpointId !== 'dynamics') continue;
        const next = routeMap.find(r => r.from === id);
        if (next && !routeMap.some(r => r.from === label.endpointId)) routeMap.push({from:label.endpointId,to:next.to});
      }
      args = { ...args, ...(routeMap && {routeMap}), groupRules, defaultRouteIds: [] };
    }
    const method = 'tc.bin.edit.' + action;
    const binRoutes = await readBinRoutes(method, scope, signal);
    const result = await this.runtime.call(method, this.access.nativeArguments(bound, args), signal);
    if (binRoutes && result.status === 'OK') return applyBinRoutes(binRoutes, result, true);
    if ((action === 'save' || action === 'routeApply') && result.status === 'OK') this.revisions.set(scope.modelId, (this.revisions.get(scope.modelId) ?? 0) + 1);
    return result;
  }
  async confirmForOperator(args: Record<string, unknown>, signal: AbortSignal, checkOwner?: () => void) {
    if (args.decision !== 'deny' && this.runtime.options?.tcEnabled === false)
      throw new RuntimeFailure('CAPABILITY_DISABLED', '遥控通信已关闭，不能确认发令。');
    const scope = await this.configuredScope(await this.access.forModel(args.modelId, signal), signal, true);
    checkOwner?.();
    return this.runtime.confirmOperatorAction('tc.send.confirm', this.access.nativeArguments(scope, args), signal);
  }
  async updateInterfaceForOperator(args: Record<string, unknown>, signal: AbortSignal) {
    const scope = await this.access.forModel(args.modelId, signal);
    return this.communicationScope.run(scope, async () => {
      const state = await this.communications.get(scope.modelId, signal);
      return this.communications.update(scope.modelId, args.targetType === 'dynamics' ? 'dynamics' : 'standard', args.configuration, String(args.expectedRevision ?? state.settings?.revision ?? ''), args.bindingMessage, signal);
    });
  }
}
export const telecommandMethods = [...api];
const agentMethods = new Set([
  'protocol.list', 'protocol.describe', 'protocol.open', 'command.search', 'command.describe', 'command.preview', 'command.generate',
  'bin.list', 'bin.describe', 'bin.read', 'bin.verify', 'bin.metadata.get', 'bin.metadata.update', 'bin.decode',
  'symbol.search', 'memory.write.preview', 'memory.dump.preview', 'send.prepare', 'send.review', 'command.status', 'command.abort',
  'interface.list', 'interface.describe', 'interface.check', 'interface.update',
].map(method => 'tc.' + method));
