import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { decodeResourceId } from '../../vtsuite-library/src/search/resources.js';
import { RuntimeFailure } from './manager.js';
import { sourceResourceKind, type ResourceKind } from '../../vtsuite-library/src/resource-kinds.js';
let nextAccess = 0;
export interface NativeModelScope {
  accessSerial?: number;
  modelId: string; modelName?: string; rootPath?: string; workspaceId?: string;
  sources: { id: string; modelId: string; absolutePath: string; type: 'file' | 'directory'; displayName: string; category: string; resourceKind?: ResourceKind }[];
  actor: { kind: 'ui' | 'agent' | 'api'; sessionId?: string };
  interfaceConfigurations?: Record<string, unknown>;
  receiverConfigurations?: Record<string, unknown>;
}
/** Estimate business payload only. The connection registers its source rows separately. */
export function businessPayloadBytes(input: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify({ ...input, scope: { ...(input.scope as object), sources: undefined } }));
}
/** Reads the existing Catalog/Project services. No database or session map. */
export class LibraryScopeResolver {
  constructor(readonly library: ReturnType<typeof createServices>) {}
  async forModel(modelId: unknown, signal: AbortSignal): Promise<NativeModelScope> {
    signal.throwIfAborted();
    if (typeof modelId !== 'string' || !modelId) throw new RuntimeFailure('MODEL_REQUIRED', '请先选择型号。');
    if (typeof this.library.catalog?.load !== 'function')
      throw new RuntimeFailure('CATALOG_UNAVAILABLE', '型号库不可用，无法确认型号访问权限。');
    const accessSerial = ++nextAccess;
    const data = await this.library.catalog.load(signal), model = data.models.find(m => m.id === modelId);
    if (!model) throw new RuntimeFailure('MODEL_NOT_FOUND', '型号不存在或已取消登记。');
    return { accessSerial, modelId: model.id, modelName: model.name, rootPath: model.rootPath, workspaceId: model.workspaceId,
      sources: data.sources.filter(s => s.modelId === model.id).map(source => ({ id: source.id, modelId: source.modelId, absolutePath: source.absolutePath, type: source.type, displayName: source.displayName, category: source.category, resourceKind: sourceResourceKind(source) })), actor: { kind: 'ui' } };
  }
  async forAgent(agentId: string | undefined, requestedModel: unknown, signal: AbortSignal) {
    if (!agentId) throw new RuntimeFailure('MODEL_CONTEXT_REQUIRED', '遥控工具需要真实的型号工作区会话。');
    let model;
    try { model = await this.library.project.modelForSession(agentId, signal); }
    catch (error) {
      if ((error as { status?: string }).status === 'SESSION_MODEL_REBIND_REQUIRED') {
        throw new RuntimeFailure('SESSION_MODEL_REBIND_REQUIRED', (error as Error).message);
      }
      throw error;
    }
    if (!model) throw new RuntimeFailure('MODEL_CONTEXT_REQUIRED', '此会话尚未关联型号，请在型号工作区中使用遥控工具。');
    if (requestedModel !== undefined && requestedModel !== model.id) throw new RuntimeFailure('MODEL_SCOPE_DENIED', '当前会话不能操作其他型号。');
    const scope = await this.forModel(model.id, signal); scope.actor = { kind: 'agent', sessionId: agentId }; return scope;
  }
  checkReferences(scope: NativeModelScope, args: Record<string, unknown>) {
    for (const key of ['resourceId', 'protocolResourceId', 'firmwareResourceId']) {
      const value = args[key]; if (value === undefined || value === '') continue;
      if (typeof value !== 'string') throw new RuntimeFailure('INVALID_RESOURCE_ID', `${key} 必须是综合库资源 ID。`);
      const [sourceId] = decodeResourceId(value);
      if (!scope.sources.some(s => s.id === sourceId)) throw new RuntimeFailure('MODEL_SCOPE_DENIED', '资源不属于当前真实会话关联的型号。');
    }
    if (args.sourceId !== undefined && args.sourceId !== '' && !scope.sources.some(s => s.id === args.sourceId)) throw new RuntimeFailure('MODEL_SCOPE_DENIED', '来源不属于当前型号。');
  }
  nativeArguments(scope: NativeModelScope, args: Record<string, unknown>) {
    this.checkReferences(scope, args);
    const { scope: _scope, actor: _actor, operatorProof: _proof, protocolVersion: _version, deadlineUtcMs: _deadline, ...input } = args;
    return JSON.parse(JSON.stringify({ ...input, modelId: scope.modelId, scope })) as Record<string, unknown>;
  }
}
export function runtimeErrorResult(error: unknown, signal?: AbortSignal) {
  const e = error as { code?: string; status?: string; message?: string; detail?: unknown };
  const code = signal?.aborted ? 'REQUEST_CANCELLED' : e?.code ?? e?.status ?? 'REQUEST_FAILED';
  return JSON.parse(JSON.stringify({ status: code, code, message: e?.message ?? String(error), detail: e?.detail })) as Record<string, unknown>;
}
