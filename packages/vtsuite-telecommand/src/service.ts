import path from 'node:path';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { ResourceResolver } from '../../vtsuite-library/src/search/resources.js';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import type { EventsService } from '../../vtsuite-events/src/index.js';
import { AgentWorkflows, type ProtocolProposal } from './agent-workflows.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ModelCommunicationSettingsService, type ModelCommunicationSettings } from '../../vtsuite-library/src/catalog/communication-settings.js';
const api = new Set([
  'protocol.patch.begin', 'protocol.patch.append', 'protocol.patch.cancel',
  'protocol.list', 'protocol.describe', 'protocol.open', 'protocol.close', 'protocol.validate', 'protocol.import', 'protocol.export', 'protocol.create', 'protocol.update', 'protocol.snapshot', 'protocol.destination', 'protocol.saveAs', 'protocol.template', 'protocol.command.create', 'protocol.command.remove', 'protocol.command.clone', 'protocol.category.list', 'protocol.category.rename', 'protocol.category.remove',
  'command.list', 'command.search', 'command.describe', 'command.preview', 'command.previewBatch', 'command.generate', 'command.decode', 'command.send', 'command.status', 'command.abort',
  'command.values.get', 'command.values.update', 'command.values.clear',
  'command.inputs.get', 'command.inputs.put', 'command.inputs.clear',
  'bin.list', 'bin.workset.openFile', 'bin.workset.openDirectory', 'bin.workset.list', 'bin.workset.refresh', 'bin.workset.remove', 'bin.workset.clear', 'bin.import', 'bin.describe', 'bin.metadata.get', 'bin.metadata.update', 'bin.read', 'bin.verify', 'bin.decode', 'bin.export', 'bin.send',
  'firmware.select', 'firmware.describe', 'firmware.status', 'symbol.search', 'memory.write.preview', 'memory.write.generate', 'memory.dump.preview', 'memory.dump.generate',
  'artifact.create', 'artifact.list', 'artifact.describe', 'artifact.read', 'artifact.verify', 'artifact.decode', 'artifact.readback', 'artifact.export', 'artifact.send',
  'interface.list', 'interface.describe', 'interface.update', 'interface.review', 'interface.check', 'send.prepare', 'send.review', 'send.confirm',
].map(name => 'tc.' + name));
export class TelecommandService {
  readonly agentWorkflows = new AgentWorkflows(this);
  readonly access: LibraryScopeResolver;
  readonly communications: ModelCommunicationSettingsService;
  private readonly communicationScope = new AsyncLocalStorage<NativeModelScope>();
  private release?: () => Promise<void>;
  private startup?: Promise<void>;
  private disposed = false;
  startupError?: { code: string; message: string };
  constructor(readonly runtime: RuntimeManager, readonly library: ReturnType<typeof createServices>, readonly events: EventsService) {
    this.access = new LibraryScopeResolver(library);
    this.communications = new ModelCommunicationSettingsService(library.catalog, modelId => ({
      invoke: (method, args, signal) => this.rawCommunicationCall(modelId, method, args, signal, false),
      confirm: (method, args, signal) => this.rawCommunicationCall(modelId, method, args, signal, true),
    }));
  }
  private configurations(settings: ModelCommunicationSettings) {
    return { standard: { ...settings.standard, revision: settings.revision }, dynamics: { ...settings.dynamics, revision: settings.revision } };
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
    return { ...scope, interfaceConfigurations: state.settings ? this.configurations(state.settings) : undefined };
  }
  initialize() {
    if (this.startup) return this.startup;
    this.startup = this.runtime.acquire('vtsuite-telecommand-host', ['tc']).then(async release => { if (this.disposed) await release(); else this.release = release; }).catch(error => { this.startupError = { code: error.code ?? 'RUNTIME_UNAVAILABLE', message: error.message ?? String(error) }; });
    return this.startup;
  }
  async dispose() { this.disposed = true; await this.startup; await this.release?.(); this.release = undefined; }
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
  async request(method: string, args: Record<string, unknown>, scope: NativeModelScope, signal: AbortSignal): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    if (!api.has(method)) throw new RuntimeFailure('METHOD_NOT_FOUND', '未开放此遥控 API。');
    await this.startup;
    if (this.runtime.status().state !== 'READY') throw new RuntimeFailure(this.startupError?.code ?? 'RUNTIME_UNAVAILABLE', '遥控服务不可用：' + (this.startupError?.message ?? this.runtime.status().error ?? '请检查或受控重启 Runtime。'));
    if (method.startsWith('tc.interface.')) return this.communicationScope.run(scope, async () => {
      const state = await this.communications.get(scope.modelId, signal), settings = state.settings!;
      const target = args.targetType === 'dynamics' ? 'dynamics' : 'standard';
      if (args.targetType !== undefined && args.targetType !== 'standard' && args.targetType !== 'dynamics') throw new RuntimeFailure('INVALID_TARGET_TYPE', '目标必须为 standard/dynamics。');
      const endpoint = { ...settings[target], revision: settings.revision };
      if (method === 'tc.interface.list') return { status: 'OK', interfaces: ['standard', 'dynamics'].map(key => ({ targetType: key, configuration: { ...settings[key as 'standard' | 'dynamics'], revision: settings.revision } })), realSendingAllowed: state.realSendingAllowed, persisted: state.persisted, revision: settings.revision };
      if (method === 'tc.interface.describe') return { status: 'OK', targetType: target, configuration: endpoint, realSendingAllowed: state.realSendingAllowed, deviceConnectionVerified: false, persisted: state.persisted };
      if (method === 'tc.interface.check') return this.communications.check(scope.modelId, target, args.configuration ?? endpoint, signal);
      if (method === 'tc.interface.review') return this.communications.review(scope.modelId, target, args.configuration, String(args.expectedRevision ?? settings.revision), signal);
      return this.communications.update(scope.modelId, target, args.configuration, String(args.expectedRevision ?? settings.revision), undefined, signal);
    });
    const createsSend = ['tc.send.prepare', 'tc.command.send', 'tc.bin.send', 'tc.artifact.send'].includes(method);
    if (createsSend || /^tc\.(command|memory)\..*(preview|generate)/.test(method)) scope = await this.configuredScope(scope, signal, createsSend);
    const writesProtocol = ['tc.protocol.create', 'tc.protocol.saveAs', 'tc.protocol.export'].includes(method);
    if (writesProtocol && typeof args.sourceId === 'string' && typeof args.relativePath === 'string') {
      const directory = scope.sources.find(source => source.id === args.sourceId);
      if (directory) {
        const target = path.resolve(directory.absolutePath, args.relativePath);
        const existing = scope.sources.find(source => source.type === 'file' && source.absolutePath.toLocaleLowerCase() === target.toLocaleLowerCase());
        if (existing && existing.resourceKind !== 'tc_protocol') throw new RuntimeFailure('RESOURCE_KIND_MISMATCH', '目标已有其他用途登记，请先在型号库确认其用途，不能直接覆盖。');
      }
    }
    const input = this.access.nativeArguments(scope, args);
    const timeout = method === 'tc.firmware.select' || method.startsWith('tc.memory.') || method === 'tc.symbol.search' ? 120000 : 30000;
    const result = await this.runtime.call(method, input, signal, timeout);
    if (writesProtocol && result.status === 'OK' && typeof result.resourceId === 'string') {
      const produced = await new ResourceResolver(this.library.catalog).resolve(result.resourceId, signal);
      if (/\.(json|xml)$/i.test(produced.absolutePath)) {
        const registered = await this.library.catalog.register({ modelId: scope.modelId, path: produced.absolutePath, displayName: path.basename(produced.absolutePath), category: '协议与配置', resourceKind: 'tc_protocol', tags: ['遥控协议'] }, signal);
        result.resourceId = resourceId(registered.id, ''); result.sourceId = registered.id;
      }
    }
    const artifacts = result.artifacts as Record<string, unknown>[] | undefined;
    const files = result.files as Record<string, unknown>[] | undefined;
    const generated = artifacts ?? files;
    if (result.status === 'OK' && Array.isArray(generated)) {
      for (const file of generated) {
        if (typeof file.path !== 'string') continue;
        const source = await this.library.catalog.register({ modelId: scope.modelId, path: file.path, displayName: file.name ?? file.source_command_id ?? '遥控 BIN', category: '协议与配置', resourceKind: 'command_library', tags: ['遥控', 'BIN', 'Runtime 产物'] }, signal);
        file.sourceId = source.id; file.resourceId = resourceId(source.id, ''); file.path = source.absolutePath;
        const fresh = await this.access.forModel(scope.modelId, signal); fresh.actor = scope.actor;
        await this.runtime.call('tc.bin.workset.openFile', this.access.nativeArguments(fresh, { resourceId: file.resourceId }), signal);
        if (file.target_type || file.targetType) await this.runtime.call('tc.bin.metadata.update', this.access.nativeArguments(fresh, { resourceId: file.resourceId, metadata: { targetType: file.target_type ?? file.targetType, payloadSemantics: file.binary_payload_semantics ?? file.payloadSemantics ?? 'command_payload' } }), signal);
      }
    }
    return result;
  }
  async forModel(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> { return this.request(method, args, await this.access.forModel(args.modelId, signal), signal); }
  async forAgent(method: string, args: Record<string, unknown>, agentId: string | undefined, signal: AbortSignal): Promise<Record<string, unknown>> {
    const scope = await this.access.forAgent(agentId, args.modelId, signal);
    if (method === 'tc.runtime.status') return { ...await this.status(), modelId: scope.modelId };
    if (method === 'event.query' || method === 'event.describe') return this.events.request(method.slice(6), args, scope, signal);
    if (method === 'agent.command.prepareByName') return this.agentWorkflows.prepareByName(args, scope, signal);
    if (method === 'agent.memory.generate') return this.agentWorkflows.generateMemory(args, scope, signal);
    if (method === 'agent.protocol.propose') return this.agentWorkflows.propose(args, scope, signal);
    // Agent-facing primitives are deliberately narrower than the UI API.
    if (!agentMethods.has(method)) throw new RuntimeFailure('OPERATOR_ONLY', '此操作不开放给普通 Agent；协议写入需要草稿审批，物理发送需要 Runtime 人工凭据。');
    if (method === 'tc.interface.update' && (args.configuration as { mode?: string } | undefined)?.mode === 'real') throw new RuntimeFailure('HUMAN_APPROVAL_REQUIRED', '真实目标配置必须由操作者独立审核。');
    const result = await this.request(method, args, scope, signal);
    // Keep full wire bytes in the Native request/event record, not repeatedly
    // in the Agent's dialogue. The review UI reads the original Native object.
    const request = result.request as Record<string, unknown> | undefined;
    if (request && typeof request.hex === 'string' && request.hex.length > 4096) { request.hexPreview = request.hex.slice(0, 4096); request.hexPreviewTruncated = true; delete request.hex; }
    return result;
  }
  async applyAgentProposal(args: Record<string, unknown>, agentId: string | undefined, signal: AbortSignal, approve: (proposal: ProtocolProposal) => Promise<boolean>) {
    const scope = await this.access.forAgent(agentId, args.modelId, signal);
    return this.agentWorkflows.apply(args, scope, signal, approve);
  }
  async confirmForOperator(args: Record<string, unknown>, signal: AbortSignal) {
    const scope = await this.configuredScope(await this.access.forModel(args.modelId, signal), signal, true);
    return this.runtime.confirmOperatorAction('tc.send.confirm', this.access.nativeArguments(scope, args), signal);
  }
  async updateInterfaceForOperator(args: Record<string, unknown>, signal: AbortSignal) {
    const scope = await this.access.forModel(args.modelId, signal);
    return this.communicationScope.run(scope, async () => {
      const state = await this.communications.get(scope.modelId, signal);
      return this.communications.update(scope.modelId, args.targetType === 'dynamics' ? 'dynamics' : 'standard', args.configuration, String(args.expectedRevision ?? state.settings?.revision ?? ''), args.bindingMessage, signal);
    });
  }
  async registerResource(args: Record<string, unknown>, signal: AbortSignal) {
    const scope = await this.access.forModel(args.modelId, signal);
    const source = await this.library.catalog.register({ ...args, modelId: scope.modelId }, signal);
    return { status: 'OK', source, sourceId: source.id, resourceId: resourceId(source.id, ''), copiesFiles: false };
  }
}
export const telecommandMethods = [...api];
const agentMethods = new Set([
  'protocol.list', 'protocol.describe', 'protocol.open', 'command.search', 'command.describe', 'command.preview', 'command.generate',
  'bin.list', 'bin.describe', 'bin.read', 'bin.verify', 'bin.metadata.get', 'bin.metadata.update', 'bin.decode',
  'symbol.search', 'memory.write.preview', 'memory.dump.preview', 'send.prepare', 'send.review', 'command.status', 'command.abort',
  'interface.list', 'interface.describe', 'interface.check', 'interface.update',
].map(method => 'tc.' + method));
