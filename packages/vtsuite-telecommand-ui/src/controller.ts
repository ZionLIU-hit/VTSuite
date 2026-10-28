import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import type { TcCall, TcResult } from './remote.js';
import { addCategory, addCommand, chunkCommandChanges, cloneCommand, commandChanges, createProtocolDraft, discardProtocolDraft, draftSummary, mergeProtocolImport, moveCommands, protocolImportConflicts, removeCategory, removeCommand, renameCategory, replaceCommand, undoLastProtocolImport, type CommandDefinition, type ProtocolDraft } from './protocol-draft.js';
export interface FieldRow { index: number; fieldId: string; field: Record<string, any> }
export function reconcileFieldIds(fieldIds: string[], removedIndices: number[], addedIds: string[]) {
  const ids = [...fieldIds], removed = [...new Set(removedIndices)].sort((a, b) => b - a);
  for (const index of removed) if (index >= 0 && index < ids.length) ids.splice(index, 1);
  const insertionIndex = fieldIds.length - removed.length;
  addedIds.forEach((id, index) => ids.splice(insertionIndex + index, 0, id));
  return ids;
}
export interface TcState {
  modelId: string; mode: 'protocol' | 'bin'; page: 'edit' | 'generate' | 'decode'; protocolTab: 'generate' | 'edit'; binTab: 'info' | 'decode'; selectedCommandIds: string[];
  protocol?: TcResult; protocolDraft?: ProtocolDraft; commands: Record<string, any>[]; commandTotal: number; commandOffset?: number; commandQuery: string; collapsedCategories: string[];
  commandId: string; definition?: Record<string, any>; fields: FieldRow[]; fieldIdsByCommand: Record<string, string[]>; originalFields: Record<number, Record<string, any>>; fieldCount: number; fieldMatchedCount: number; nextFieldOffset?: number; fieldQuery: string;
  values: Record<string, any>; valuesByCommand: Record<string, Record<string, any>>; valuesRevision: number; edits: Record<number, Record<string, any>>; removed: number[]; added: Record<string, any>[]; addedFieldIds: string[]; commandPatch: Record<string, any>; dirty: boolean;
  preview?: TcResult; previewStale: boolean; highlightedField?: number;
  bins: Record<string, any>[]; binTotal: number; binOffset?: number; binQuery: string; binId: string; binInfo?: TcResult; binSettings: Record<string, any>; binSettingsDirty: boolean; binHex?: TcResult; binHexStale: boolean; binVerifiedHash?: string; decoded?: TcResult;
  firmwareId: string; firmwareInfo?: TcResult; symbols: Record<string, any>[];
  busy: string; error: string; notice: string; modal: { kind: string; [key: string]: any } | null;
  eventsCollapsed: boolean; eventHeight: number; agentExpanded: boolean; protocolScroll: number; binScroll: number;
}
const initial = (modelId: string): TcState => ({ modelId, mode: 'protocol', page: 'generate', protocolTab: 'generate', binTab: 'info', selectedCommandIds: [], commands: [], commandTotal: 0, commandQuery: '', collapsedCategories: [], commandId: '', fields: [], fieldIdsByCommand: {}, originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, fieldQuery: '', values: {}, valuesByCommand: {}, valuesRevision: 0, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: false, previewStale: false, bins: [], binTotal: 0, binQuery: '', binId: '', binSettings: {}, binSettingsDirty: false, binHexStale: false, firmwareId: '', symbols: [], busy: '', error: '', notice: '', modal: null, eventsCollapsed: false, eventHeight: 200, agentExpanded: window.innerWidth >= 1440, protocolScroll: 0, binScroll: 0 });
const allowed = new Set(['OK', 'PENDING_AUTH', 'EXISTING_REQUEST', 'IMPORT_REVIEW_REQUIRED', 'REVIEW_REQUIRED', 'AUTH_REJECTED', 'LOCAL_UDP_WRITTEN', 'LOCAL_SEND_FAILED', 'REGISTRATION_REQUIRED', 'OPEN_REQUEST_ACCEPTED']);
export class TelecommandController {
  readonly scrollPositions = new Map<string, number>();
  private states = new Map<string, TcState>();
  private listeners = new Set<() => void>();
  private activeId = '';
  private empty = initial('');
  private off: () => void;
  runtime: TcResult = { status: 'STARTING' };
  constructor(readonly library: LibraryController, readonly call: TcCall) {
    this.off = library.subscribe(() => { const id = library.getSnapshot().selectedId; if (id !== this.activeId) { this.activeId = id; if (id && !this.states.has(id)) this.states.set(id, initial(id)); this.emit(); } });
    this.activeId = library.getSnapshot().selectedId;
    if (this.activeId) this.states.set(this.activeId, initial(this.activeId));
  }
  dispose() { this.off(); }
  hasUnsavedChanges() { return [this.empty, ...this.states.values()].some(s => s.dirty || s.binSettingsDirty); }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.states.get(this.activeId) ?? this.empty;
  errorField() {
    const state = this.getSnapshot(), fields = state.definition?.parameters ?? [];
    return fields.map((field: Record<string, any>, index: number) => ({ name: String(field.name ?? ''), index }))
      .filter((field: { name: string; index: number }) => field.name && state.error.includes(field.name))
      .sort((a: { name: string }, b: { name: string }) => b.name.length - a.name.length)[0] as { name: string; index: number } | undefined;
  }
  private emit() { for (const listener of this.listeners) listener(); }
  private hasEditorChanges(state = this.getSnapshot()) { return Object.keys(state.edits).length > 0 || state.removed.length > 0 || state.added.length > 0 || Object.keys(state.commandPatch).length > 0; }
  private ensureFieldIds(modelId: string, commandId: string, count: number) {
    const state = this.states.get(modelId) ?? initial(modelId), ids = [...(state.fieldIdsByCommand[commandId] ?? [])];
    while (ids.length < count) ids.push(crypto.randomUUID());
    if (ids.length !== (state.fieldIdsByCommand[commandId]?.length ?? 0)) this.patch({ fieldIdsByCommand: { ...state.fieldIdsByCommand, [commandId]: ids } }, modelId);
    return ids;
  }
  swapFieldIds(first: number, second: number) {
    const state = this.getSnapshot(), ids = [...(state.fieldIdsByCommand[state.commandId] ?? [])];
    if (first < 0 || second < 0 || first >= ids.length || second >= ids.length) return;
    [ids[first], ids[second]] = [ids[second], ids[first]];
    this.patch({ fieldIdsByCommand: { ...state.fieldIdsByCommand, [state.commandId]: ids } });
  }
  patch(patch: Partial<TcState>, modelId = this.activeId) {
    if (!modelId) { this.empty = { ...this.empty, ...patch }; this.emit(); return; }
    this.states.set(modelId, { ...(this.states.get(modelId) ?? initial(modelId)), ...patch }); if (modelId === this.activeId) this.emit();
  }
  modal(patch: Record<string, any>) { const current = this.getSnapshot().modal; if (current) this.patch({ modal: { ...current, ...patch } }); }
  async request(operation: string, args: Record<string, unknown> = {}, modelId = this.activeId, signal?: AbortSignal) {
    const result = await this.call(operation, { ...args, ...(modelId ? { modelId } : {}) }, signal);
    if (!allowed.has(result.status)) throw new Error(`${result.status}：${result.message ?? '操作未完成，请检查服务状态或资料。'}`);
    return result;
  }
  api(method: string, args: Record<string, unknown> = {}, id = this.activeId, signal?: AbortSignal) { return this.request('api', { ...args, method }, id, signal); }
  async apiWithCommandChanges(method: string, args: Record<string, unknown>, changes: Record<string, unknown>[], modelId = this.activeId) {
    const payloadBytes = new TextEncoder().encode(JSON.stringify(changes)).byteLength;
    if (payloadBytes <= 600 * 1024) return this.api(method, { ...args, commandChanges: changes }, modelId);
    const chunks = chunkCommandChanges(changes);
    const protocolResourceId = String(args.protocolResourceId ?? ''), expectedVersion = String(args.expectedVersion ?? '');
    if (!protocolResourceId || !expectedVersion) throw new Error('大协议更新缺少资源或版本信息，草稿仍保留。');
    const started = await this.api('tc.protocol.patch.begin', { protocolResourceId, expectedVersion }, modelId);
    const uploadId = String(started.uploadId ?? '');
    if (!uploadId) throw new Error('Runtime 未返回协议分段上传 ID，草稿仍保留。');
    try {
      for (const chunk of chunks) await this.api('tc.protocol.patch.append', { protocolResourceId, uploadId, commandChanges: chunk }, modelId);
      const finalArgs: Record<string, unknown> = { ...args, uploadId };
      delete finalArgs.commandChanges;
      return await this.api(method, finalArgs, modelId);
    } catch (error) {
      try { await this.api('tc.protocol.patch.cancel', { protocolResourceId, uploadId }, modelId); } catch {}
      throw error;
    }
  }
  async work(label: string, action: (id: string) => Promise<void>, requireModel = true) {
    const id = this.activeId; if (!id && requireModel) return this.patch({ error: '请先选择型号。' }); if (this.getSnapshot().busy) return;
    this.patch({ busy: label, error: '', notice: '' }, id);
    try { await action(id); } catch (error) { const message = error instanceof Error ? error.message : String(error); const stale = ['PROTOCOL_CHANGED', 'RESOURCE_CHANGED', 'FIRMWARE_CHANGED', 'VERSION_CONFLICT', 'INTERFACE_CHANGED', 'MODEL_SCOPE_DENIED', 'OUTSIDE_REGISTERED_SCOPE'].some(code => message.includes(code)); this.patch({ error: message, ...(stale ? { previewStale: true, binHexStale: true, binVerifiedHash: undefined, decoded: undefined } : {}) }, id); }
    finally { this.patch({ busy: '' }, id); }
  }
  async refreshStatus() {
    try { this.runtime = await this.call('status', {}); } catch (error) { this.runtime = { status: 'RUNTIME_UNAVAILABLE', message: String(error) }; }
    this.patch({});
    const id = this.activeId;
    if (!id) { this.patch({ firmwareId: '', firmwareInfo: undefined }, id); return; }
    if (this.runtime.status === 'OK' && !this.getSnapshot().busy) await this.refreshFirmwareStatus(id);
  }
  async refreshFirmwareStatus(modelId = this.activeId) {
    if (!modelId) return;
    try {
      const result = await this.api('tc.firmware.status', {}, modelId);
      const selected = result.selected === true && result.status === 'OK';
      this.patch({ firmwareId: selected ? result.resourceId : '', firmwareInfo: result.status === 'OK' ? result : undefined }, modelId);
    } catch {
      this.patch({ firmwareId: '', firmwareInfo: undefined }, modelId);
    }
  }
  async refreshCommands(offset = 0) {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol) return;
    if (state.protocolDraft) {
      const filtered = draftSummary(state.protocolDraft.commands, state.commandQuery), limit = 200;
      this.patch({ commands: offset ? [...state.commands, ...filtered.slice(offset, offset + limit)] : filtered.slice(0, limit), commandTotal: filtered.length, commandOffset: offset + limit < filtered.length ? offset + limit : undefined }, id);
      return;
    }
    try {
      const result = await this.api('tc.command.list', { protocolResourceId: state.protocol.resourceId, query: state.commandQuery, offset, limit: 200 }, id);
      const current = this.states.get(id); if (!current || current.protocol?.resourceId !== state.protocol.resourceId || current.commandQuery !== state.commandQuery) return;
      this.patch({ commands: offset ? [...current.commands, ...result.commands] : result.commands, commandTotal: result.total, commandOffset: result.nextOffset ?? undefined }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async openProtocol(resourceId: string, discard = false, returnMode: 'protocol' | 'bin' = 'protocol', action: 'open' | 'import' = 'open') {
    if (this.getSnapshot().dirty && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'open', resourceId, returnMode, action } } });
    await this.work(action === 'import' ? '导入遥控协议' : '打开协议库', async id => {
      const result = await this.api(action === 'import' ? 'tc.protocol.import' : 'tc.protocol.open', { protocolResourceId: resourceId }, id);
      const commands: CommandDefinition[] = [];
      let offset = 0, version = result.version;
      let categories: string[] = result.categories ?? [];
      for (;;) {
        const page = await this.api('tc.protocol.snapshot', { protocolResourceId: resourceId, offset, limit: 20 }, id);
        if (version && page.version && version !== page.version) throw new Error('协议在读取期间发生变化，请重新打开。');
        version = page.version ?? version;
        categories = [...new Set([...categories, ...(page.categories ?? [])])];
        commands.push(...(page.commands ?? []));
        if (page.nextOffset == null) break;
        if (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error('协议读取分页无效，请重新打开。');
        offset = page.nextOffset;
      }
      const protocolDraft = createProtocolDraft({ resourceId, version: version ?? '', commands, categories });
      const protocol = { ...result, version: protocolDraft.baseVersion, commandCount: commands.length, categories: protocolDraft.categories };
      this.patch({ protocol, protocolDraft, fieldIdsByCommand: {}, decoded: undefined, commandId: '', definition: undefined, fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, values: {}, valuesByCommand: {}, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: false, preview: undefined, previewStale: false, commandQuery: '', collapsedCategories: [], modal: null, notice: result.warnings?.length ? `协议已打开，${result.warnings.length} 条导入警告可在协议信息中查看。` : `已打开协议库，包含 ${commands.length} 条指令。` }, id);
      if (returnMode === 'protocol') this.patch({ mode: 'protocol' }, id);
      await this.refreshCommands();
    });
  }
  async importProtocol(resourceId: string, replaceLastImport = false) {
    const state = this.getSnapshot();
    if (!state.protocol || !state.protocolDraft) return this.patch({ error: '请先打开目标协议库，再导入并合并遥控协议。' });
    if (this.hasEditorChanges(state)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'import-protocol', resourceId, replaceLastImport } } });
    if (replaceLastImport && !state.protocolDraft.lastImport) return this.patch({ error: '当前会话没有可重新读取的导入记录。' });
    await this.work('读取要导入的协议库', async id => {
      const source = await this.api('tc.protocol.import', { protocolResourceId: resourceId }, id);
      const commands: CommandDefinition[] = [];
      let offset = 0, version = source.version;
      let categories: string[] = source.categories ?? [];
      for (;;) {
        const page = await this.api('tc.protocol.snapshot', { protocolResourceId: resourceId, offset, limit: 20 }, id);
        if (version && page.version && version !== page.version) throw new Error('导入源协议在读取期间发生变化，请重新读取。');
        version = page.version ?? version;
        categories = [...new Set([...categories, ...(page.categories ?? [])])];
        commands.push(...(page.commands ?? []));
        if (page.nextOffset == null) break;
        if (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error('导入源协议分页无效，请重试。');
        offset = page.nextOffset;
      }
      const base = replaceLastImport ? undoLastProtocolImport(state.protocolDraft!) : state.protocolDraft!;
      const conflicts = protocolImportConflicts(base, commands);
      this.patch({ modal: { kind: 'protocol-import-plan', sourceResourceId: resourceId, sourceName: source.file?.name ?? resourceId, sourceVersion: version, commands, categories, conflicts, decisions: Object.fromEntries(conflicts.map((commandId: string) => [commandId, 'skip'])), replaceLastImport } });
    });
  }
  async confirmProtocolImport() {
    const state = this.getSnapshot(), plan = state.modal;
    if (plan?.kind !== 'protocol-import-plan' || !state.protocol || !state.protocolDraft) return;
    await this.work('合并遥控协议', async id => {
      const latest = await this.api('tc.protocol.snapshot', { protocolResourceId: plan.sourceResourceId, offset: 0, limit: 1 }, id);
      if (latest.version !== plan.sourceVersion) throw new Error('导入源协议已变化，请重新读取导入内容。');
      const base = plan.replaceLastImport ? undoLastProtocolImport(state.protocolDraft!) : state.protocolDraft!;
      const protocolDraft = mergeProtocolImport(base, { sourceResourceId: plan.sourceResourceId, sourceName: plan.sourceName, sourceVersion: plan.sourceVersion, commands: plan.commands, categories: plan.categories }, plan.decisions);
      this.patch({ protocolDraft, dirty: true, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', categories: protocolDraft.categories, commandCount: protocolDraft.commands.length }, modal: null, notice: '已合并导入协议。保存协议库后写入 JSON。' }, id);
      await this.refreshCommands();
    });
  }
  rereadLastImport() {
    const resourceId = this.getSnapshot().protocolDraft?.lastImport?.sourceResourceId;
    if (!resourceId) return this.patch({ error: '当前会话没有可重新读取的导入记录。' });
    void this.importProtocol(resourceId, true);
  }
  requestUndoProtocolImport() {
    const lastImport = this.getSnapshot().protocolDraft?.lastImport;
    if (!lastImport) return this.patch({ error: '当前会话没有可撤销的导入记录。' });
    if (this.hasEditorChanges()) return this.patch({ modal: { kind: 'unsaved', next: { type: 'undo-import' } } });
    this.patch({ modal: { kind: 'undo-import', lastImport } });
  }
  undoProtocolImport() {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft?.lastImport) return this.patch({ modal: null, error: '当前会话没有可撤销的导入记录。' });
    if (this.hasEditorChanges(state)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'undo-import' } } });
    const protocolDraft = undoLastProtocolImport(draft);
    this.patch({ protocolDraft, dirty: true, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', categories: protocolDraft.categories, commandCount: protocolDraft.commands.length }, modal: null, notice: '已撤销最近一次协议导入；保存协议库后写入文件。' });
    void this.refreshCommands();
  }
  async closeProtocol(discard = false) {
    if (this.getSnapshot().dirty && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'close' } } });
    await this.work('关闭协议', async id => { const state = this.states.get(id)!; if (state.protocol) await this.api('tc.protocol.close', { protocolResourceId: state.protocol.resourceId }, id); this.patch({ protocol: undefined, protocolDraft: undefined, fieldIdsByCommand: {}, valuesByCommand: {}, commandId: '', fields: [], definition: undefined, commands: [], commandTotal: 0, dirty: false, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, preview: undefined, modal: null }, id); });
  }
  async selectCommand(commandId: string, reset = true, navigate?: 'edit' | 'generate') {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol) return;
    if (reset && state.commandId === commandId && state.definition) { if (navigate) this.patch({ page: navigate, protocolTab: navigate }); return; }
    if (this.hasEditorChanges(state) && reset && commandId !== state.commandId) return this.patch({ modal: { kind: 'unsaved', next: { type: 'command', commandId, page: navigate } } });
    if (reset) this.patch({ commandId, definition: undefined, fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, fieldQuery: '', values: {}, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: state.protocolDraft?.dirty ?? false, preview: undefined, previewStale: false }, id);
    try {
      const local = this.getSnapshot().protocolDraft?.commands.find(c => c.command_id === commandId);
      if (local) {
        const params = local.parameters ?? [], count = 200;
        const fieldIds = this.ensureFieldIds(id, commandId, params.length);
        const draft = this.getSnapshot().protocolDraft!;
        const savedDefinition = draft.originalCommands.some(command => command.command_id === commandId) && !draft.changed.has(commandId);
        const localDefaults = Object.fromEntries(params.filter((field: any) => field.definition_default !== undefined || field.input_mode === 'fixed').map((field: any) => [field.name, field.definition_default ?? field.fixed_value]));
        if (savedDefinition) {
          const initialValues: Record<string, any> = { ...localDefaults };
          for (let fieldOffset = 0; fieldOffset < params.length; fieldOffset += 1000) {
            const result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId, fieldOffset, fieldLimit: Math.min(1000, params.length - fieldOffset) }, id);
            Object.assign(initialValues, result.initialValues ?? {});
            const current = this.states.get(id); if (!current || current.commandId !== commandId) return;
          }
          const current = this.states.get(id); if (!current || current.commandId !== commandId) return;
          const values = { ...initialValues, ...current.valuesByCommand[commandId] };
          this.patch({ definition: structuredClone(local), fields: params.slice(0, count).map((field: any, index: number) => ({ index, fieldId: fieldIds[index], field })), originalFields: Object.fromEntries(params.slice(0, count).map((field: any, index: number) => [index, field])), fieldCount: params.length, fieldMatchedCount: params.length, nextFieldOffset: params.length > count ? count : undefined, values, valuesByCommand: { ...current.valuesByCommand, [commandId]: values }, valuesRevision: current.valuesRevision + 1, ...(navigate ? { page: navigate, protocolTab: navigate } : {}) }, id);
        } else {
          const values = { ...localDefaults, ...this.getSnapshot().valuesByCommand[commandId] };
          this.patch({ definition: structuredClone(local), fields: params.slice(0, count).map((field: any, index: number) => ({ index, fieldId: fieldIds[index], field })), originalFields: Object.fromEntries(params.slice(0, count).map((field: any, index: number) => [index, field])), fieldCount: params.length, fieldMatchedCount: params.length, nextFieldOffset: params.length > count ? count : undefined, values, valuesByCommand: { ...this.getSnapshot().valuesByCommand, [commandId]: values }, valuesRevision: this.getSnapshot().valuesRevision + 1, ...(navigate ? { page: navigate, protocolTab: navigate } : {}) }, id);
        }
        return;
      }
      const result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId, fieldLimit: 200 }, id);
      const current = this.states.get(id); if (!current || current.commandId !== commandId || current.protocol?.resourceId !== state.protocol.resourceId) return;
      const fieldIds = this.ensureFieldIds(id, commandId, result.fieldCount);
      this.patch({ definition: result.definition, fields: result.definition.parameters.map((field: any, index: number) => { const fieldIndex = result.fieldIndices?.[index] ?? index; return { index: fieldIndex, fieldId: fieldIds[fieldIndex], field }; }), originalFields: Object.fromEntries(result.definition.parameters.map((field: any, i: number) => [result.fieldIndices?.[i] ?? i, field])), fieldCount: result.fieldCount, fieldMatchedCount: result.matchedFieldCount, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values }, ...(navigate ? { page: navigate, protocolTab: navigate } : {}) }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async loadFields() {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol || state.nextFieldOffset === undefined) return;
    try {
      const local = state.protocolDraft?.commands.find(c => c.command_id === state.commandId);
      if (local) {
        const all = local.parameters ?? [], query = state.fieldQuery.trim().toLocaleLowerCase();
        const matches = all.map((field: any, index: number) => ({ field, index })).filter(({ field, index }: any) => !query || [field.name, field.remark, field.unit, String(index + 1)].some(value => String(value ?? '').toLocaleLowerCase().includes(query)));
        const offset = state.nextFieldOffset, page = matches.slice(offset, offset + 200);
        const fieldIds = this.ensureFieldIds(id, state.commandId, all.length);
        this.patch({ fields: [...state.fields, ...page.map(({ field, index }: { field: Record<string, any>; index: number }) => ({ index, fieldId: fieldIds[index], field }))], nextFieldOffset: offset + 200 < matches.length ? offset + 200 : undefined }, id);
        return;
      }
      const offset = state.nextFieldOffset, result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId: state.commandId, fieldOffset: offset, fieldLimit: 200, fieldQuery: state.fieldQuery }, id), current = this.states.get(id)!;
      if (current.commandId !== state.commandId || current.protocol?.resourceId !== state.protocol.resourceId) return;
      const fieldIds = this.ensureFieldIds(id, state.commandId, current.fieldCount);
      this.patch({ fields: [...current.fields, ...result.definition.parameters.map((field: any, i: number) => { const fieldIndex = result.fieldIndices?.[i] ?? offset + i; return { index: fieldIndex, fieldId: fieldIds[fieldIndex], field }; })], originalFields: { ...current.originalFields, ...Object.fromEntries(result.definition.parameters.map((field: any, i: number) => [result.fieldIndices?.[i] ?? offset + i, field])) }, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values } }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async searchFields() {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol || !state.commandId) return;
    const local = state.protocolDraft?.commands.find(c => c.command_id === state.commandId);
    if (local) {
      const all = local.parameters ?? [], query = state.fieldQuery.trim().toLocaleLowerCase();
      const matches = all.map((field: any, index: number) => ({ field, index })).filter(({ field, index }: any) => !query || [field.name, field.remark, field.unit, String(index + 1)].some(value => String(value ?? '').toLocaleLowerCase().includes(query)));
      const fieldIds = this.ensureFieldIds(id, state.commandId, all.length);
      this.patch({ fields: matches.slice(0, 200).map(({ field, index }: any) => ({ index, fieldId: fieldIds[index], field })), originalFields: Object.fromEntries(all.map((field: any, index: number) => [index, field])), fieldMatchedCount: matches.length, fieldCount: all.length, nextFieldOffset: matches.length > 200 ? 200 : undefined }, id);
      return;
    }
    try {
      const result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId: state.commandId, fieldQuery: state.fieldQuery, fieldLimit: 200 }, id), current = this.states.get(id)!;
      if (current.commandId !== state.commandId || current.fieldQuery !== state.fieldQuery) return;
      const fieldIds = this.ensureFieldIds(id, state.commandId, current.fieldCount);
      const rows = result.definition.parameters.map((field: any, i: number) => { const index = result.fieldIndices[i]; return { index, fieldId: fieldIds[index], field }; });
      this.patch({ fields: rows, originalFields: { ...current.originalFields, ...Object.fromEntries(rows.map((row: FieldRow) => [row.index, row.field])) }, fieldMatchedCount: result.matchedFieldCount, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values } }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async createEmptyProtocol(sourceId: string, relativePath: string) {
    if (this.getSnapshot().dirty) return this.patch({ modal: { kind: 'unsaved', next: { type: 'create-empty', sourceId, relativePath } } });
    let resourceId = '';
    await this.work('新建协议库', async id => {
      const result = await this.api('tc.protocol.create', { sourceId, relativePath, commands: [], categories: [] }, id);
      resourceId = result.resourceId;
    });
    if (!resourceId) return;
    await this.library.refresh();
    this.patch({ dirty: false, mode: 'protocol', page: 'generate' });
    await this.openProtocol(resourceId, true, 'protocol');
  }
  requestNewLibrary() {
    if (this.getSnapshot().dirty) return this.patch({ modal: { kind: 'unsaved', next: { type: 'new-library-form' } } });
    this.showNewLibraryForm();
  }
  showNewLibraryForm() { this.patch({ mode: 'protocol', modal: { kind: 'new-protocol', name: '新协议库.json' } }); }
  async createCommand(definition: CommandDefinition) {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft) return this.patch({ error: '请先打开一个协议库。' });
    if (this.hasEditorChanges(state)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'create-command', definition } } });
    try {
      const next = addCommand(draft, definition);
      const fieldIds = this.ensureFieldIds(state.modelId, definition.command_id, definition.parameters?.length ?? 0);
      this.patch({ protocolDraft: next, dirty: true, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', commandCount: next.commands.length, categories: next.categories }, commandId: definition.command_id, definition: structuredClone(definition), fields: (definition.parameters ?? []).slice(0, 200).map((field: any, index: number) => ({ index, fieldId: fieldIds[index], field })), originalFields: Object.fromEntries((definition.parameters ?? []).slice(0, 200).map((field: any, index: number) => [index, field])), fieldCount: definition.parameters?.length ?? 0, fieldMatchedCount: definition.parameters?.length ?? 0, nextFieldOffset: (definition.parameters?.length ?? 0) > 200 ? 200 : undefined, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, page: 'edit', protocolTab: 'edit', modal: null, notice: '指令已加入当前协议库草稿，保存协议库后写入文件。' });
      await this.refreshCommands();
    } catch (error) { this.patch({ error: String(error) }); }
  }
  async cloneCommand(commandId: string, newCommandId: string, newName: string) {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft) return this.patch({ error: '请先打开一个协议库。' });
    if (this.hasEditorChanges(state)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'clone-command', commandId, newCommandId, newName } } });
    try {
      const next = cloneCommand(draft, commandId, newCommandId, newName);
      this.patch({ protocolDraft: next, dirty: true, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', commandCount: next.commands.length, categories: next.categories }, modal: null });
      await this.refreshCommands(); await this.selectCommand(newCommandId, true, 'edit');
    } catch (error) { this.patch({ error: String(error) }); }
  }
  deleteCommand(commandId: string, discard = false) {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft) return this.patch({ error: '请先打开一个协议库。' });
    if (this.hasEditorChanges(state) && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'remove-command', commandId } } });
    try {
      const next = removeCommand(draft, commandId);
      const selected = state.commandId === commandId;
      const fieldIdsByCommand = { ...state.fieldIdsByCommand }; delete fieldIdsByCommand[commandId];
      this.patch({ protocolDraft: next, dirty: true, fieldIdsByCommand, valuesByCommand: Object.fromEntries(Object.entries(state.valuesByCommand).filter(([id]) => id !== commandId)), protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', commandCount: next.commands.length, categories: next.categories }, ...(selected ? { commandId: '', definition: undefined, fields: [], fieldCount: 0, originalFields: {}, page: 'generate' as const, protocolTab: 'generate' as const, preview: undefined, previewStale: false } : {}), edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, notice: '指令已从协议库草稿移除；保存协议库后写入文件。' });
      void this.refreshCommands();
    } catch (error) { this.patch({ error: String(error) }); }
  }
  deleteCommands(commandIds: string[], discard = false) {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft) return this.patch({ error: '请先打开一个协议库。' });
    const ids = [...new Set(commandIds)];
    if (!ids.length) return;
    if (this.hasEditorChanges(state) && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'remove-commands', commandIds: ids } } });
    try {
      let protocolDraft = draft;
      for (const id of ids) if (protocolDraft.commands.some(command => command.command_id === id)) protocolDraft = removeCommand(protocolDraft, id);
      const selectedCurrent = ids.includes(state.commandId);
      const fieldIdsByCommand = { ...state.fieldIdsByCommand }; for (const id of ids) delete fieldIdsByCommand[id];
      this.patch({ protocolDraft, dirty: protocolDraft.dirty, fieldIdsByCommand, valuesByCommand: Object.fromEntries(Object.entries(state.valuesByCommand).filter(([id]) => !ids.includes(id))), protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', categories: protocolDraft.categories, commandCount: protocolDraft.commands.length }, selectedCommandIds: [], ...(selectedCurrent ? { commandId: '', definition: undefined, fields: [], fieldCount: 0, originalFields: {}, page: 'generate' as const, protocolTab: 'generate' as const, preview: undefined, previewStale: false } : {}), edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, modal: null, notice: '所选指令已从协议库草稿移除；保存协议库后写入文件。' });
      void this.refreshCommands();
    } catch (error) { this.patch({ error: String(error) }); }
  }
  stageCategoryRename(from: string, to: string) { const s = this.getSnapshot(); if (!s.protocolDraft) return; if (this.hasEditorChanges(s)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'rename-category', from, to } } }); try { const protocolDraft = renameCategory(s.protocolDraft, from, to); this.patch({ protocolDraft, dirty: true, protocol: { ...s.protocol!, status: s.protocol?.status ?? 'OK', categories: protocolDraft.categories }, notice: `分类已改为“${to}”，保存协议库后写入文件。` }); void this.refreshCommands(); } catch (error) { this.patch({ error: String(error) }); } }
  stageCategoryRemove(category: string) { const s = this.getSnapshot(); if (!s.protocolDraft) return; if (this.hasEditorChanges(s)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'remove-category', category } } }); try { const protocolDraft = removeCategory(s.protocolDraft, category); this.patch({ protocolDraft, dirty: true, protocol: { ...s.protocol!, status: s.protocol?.status ?? 'OK', categories: protocolDraft.categories }, notice: '分类已从草稿移除，原指令移入“未分类”。保存协议库后写入文件。' }); void this.refreshCommands(); } catch (error) { this.patch({ error: String(error) }); } }
  stageMoveCommands(commandIds: string[], category: string) { const s = this.getSnapshot(); if (!s.protocolDraft) return; if (this.hasEditorChanges(s)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'move-commands', commandIds, category } } }); try { const protocolDraft = moveCommands(s.protocolDraft, commandIds, category); this.patch({ protocolDraft, dirty: protocolDraft.dirty, protocol: { ...s.protocol!, status: s.protocol?.status ?? 'OK', categories: protocolDraft.categories }, notice: `已将 ${commandIds.length} 条指令移入“${category}”草稿。` }); void this.refreshCommands(); } catch (error) { this.patch({ error: String(error) }); } }
  stageNewCategory(category: string) { const s = this.getSnapshot(); if (!s.protocolDraft) return; if (this.hasEditorChanges(s)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'create-category', category } } }); try { const protocolDraft = addCategory(s.protocolDraft, category); this.patch({ protocolDraft, dirty: true, protocol: { ...s.protocol!, status: s.protocol?.status ?? 'OK', categories: protocolDraft.categories }, notice: `已创建分类“${category.trim()}”草稿。` }); } catch (error) { this.patch({ error: String(error) }); } }
  setValue(name: string, value: any) { const s = this.getSnapshot(), values = { ...s.values, [name]: value }; this.patch({ values, valuesByCommand: { ...s.valuesByCommand, [s.commandId]: values }, valuesRevision: s.valuesRevision + 1, previewStale: !!s.preview }); }
  editField(index: number, patch: Record<string, any>) { const s = this.getSnapshot(); if (index >= s.fieldCount) { const offset = index - s.fieldCount, added = [...s.added], addedFieldIds = [...s.addedFieldIds]; added[offset] = { ...added[offset], ...patch }; if (!addedFieldIds[offset]) addedFieldIds[offset] = crypto.randomUUID(); this.patch({ added, addedFieldIds, dirty: true, previewStale: !!s.preview }); } else this.patch({ edits: { ...s.edits, [index]: { ...(s.edits[index] ?? s.fields.find(f => f.index === index)?.field), ...patch } }, dirty: true, previewStale: !!s.preview }); }
  clearFieldProperty(index: number, key: string) { const s = this.getSnapshot(), field = { ...(index >= s.fieldCount ? s.added[index - s.fieldCount] : s.edits[index] ?? s.fields.find(f => f.index === index)?.field) }; delete field[key]; if (key === 'definition_default' && field.metadata) { field.metadata = { ...field.metadata }; delete field.metadata.definition_default; } if (index >= s.fieldCount) { const added = [...s.added]; added[index - s.fieldCount] = field; this.patch({ added, dirty: true }); } else this.patch({ edits: { ...s.edits, [index]: field }, dirty: true }); }
  removeField(index: number) { const s = this.getSnapshot(); if (index >= s.fieldCount) { const offset = index - s.fieldCount; this.patch({ added: s.added.filter((_, i) => i !== offset), addedFieldIds: s.addedFieldIds.filter((_, i) => i !== offset), dirty: true }); } else this.patch({ removed: [...new Set([...s.removed, index])], dirty: true }); }
  currentField(row: FieldRow) { const s = this.getSnapshot(); return row.index >= s.fieldCount ? s.added[row.index - s.fieldCount] : s.edits[row.index] ?? row.field; }
  private draftWithEditor(state: TcState) {
    let draft = structuredClone(state.protocolDraft!);
    const selectedId = state.commandId;
    if (!this.hasEditorChanges(state) || !state.definition || !selectedId) return draft;
    const source = draft.commands.find(command => command.command_id === selectedId);
    if (!source) throw new Error('当前指令已从协议库草稿移除。');
    const definition: CommandDefinition = { ...structuredClone(source), ...state.commandPatch };
    const parameters: Record<string, any>[] = [...(definition.parameters ?? [])];
    const updates = Object.entries(state.edits).map(([index, patch]) => ({ action: 'update', index: Number(index), patch }));
    for (const change of updates) {
      if (state.removed.includes(change.index)) continue;
      const field = { ...(parameters[change.index] ?? {}) };
      for (const key of Object.keys(state.originalFields[change.index] ?? {})) if (!(key in change.patch)) { delete field[key]; if (key === 'definition_default' && field.metadata) { field.metadata = { ...field.metadata }; delete field.metadata.definition_default; } }
      Object.assign(field, change.patch);
      parameters[change.index] = field;
    }
    for (const index of [...state.removed].sort((a, b) => b - a)) parameters.splice(index, 1);
    const insertions = state.added.map((field, index) => ({ index: state.fieldCount - state.removed.length + index, field }));
    for (const item of insertions) parameters.splice(item.index, 0, structuredClone(item.field));
    definition.parameters = parameters;
    return replaceCommand(draft, selectedId, definition);
  }
  async saveProtocol(confirmCanonicalConversion = false, next?: Record<string, any>): Promise<boolean> {
    const state = this.getSnapshot(); if (!state.protocol || !state.protocolDraft) return false;
    if (state.protocol.saveConvertsFormat && !confirmCanonicalConversion && state.dirty) { this.patch({ modal: { kind: 'convert-save', next } }); return false; }
    let saved = false;
    await this.work('保存协议', async id => {
      const draft = this.draftWithEditor(state);
      const selectedId = state.commandId;
      if (!draft.dirty) {
        if (next) await this.afterUnsaved(next);
        return;
      }
      const result = await this.apiWithCommandChanges('tc.protocol.update', { protocolResourceId: state.protocol!.resourceId, expectedVersion: draft.baseVersion, categories: draft.categories, confirmCanonicalConversion }, commandChanges(draft), id);
      const protocolDraft = createProtocolDraft({ resourceId: state.protocol!.resourceId, version: result.version, commands: draft.commands, categories: draft.categories });
      protocolDraft.lastImport = draft.lastImport;
      const definition = protocolDraft.commands.find(command => command.command_id === selectedId);
      if (definition && this.hasEditorChanges(state)) {
        const reconciled = reconcileFieldIds(state.fieldIdsByCommand[selectedId] ?? [], state.removed, state.added.map((_, index) => state.addedFieldIds[index] ?? crypto.randomUUID()));
        this.patch({ fieldIdsByCommand: { ...state.fieldIdsByCommand, [selectedId]: reconciled } }, id);
      }
      const fieldIds = definition ? this.ensureFieldIds(id, selectedId, definition.parameters?.length ?? 0) : [];
      this.patch({ protocol: { ...state.protocol!, ...result, status: result.status ?? state.protocol?.status ?? 'OK', categories: protocolDraft.categories, commandCount: protocolDraft.commands.length }, protocolDraft, definition: definition ? structuredClone(definition) : undefined, ...(definition ? { fields: (definition.parameters ?? []).slice(0, 200).map((field: any, index: number) => ({ index, fieldId: fieldIds[index], field })), fieldCount: definition.parameters?.length ?? 0, fieldMatchedCount: definition.parameters?.length ?? 0, nextFieldOffset: (definition.parameters?.length ?? 0) > 200 ? 200 : undefined } : { fields: [], fieldCount: 0, fieldMatchedCount: 0, nextFieldOffset: undefined }), decoded: undefined, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: false, previewStale: true, modal: null, notice: '协议库已保存，旧编码预览已失效。' }, id); saved = true;
      await this.refreshCommands();
      if (definition && state.fieldQuery && id === this.activeId) await this.searchFields();
    });
    if (saved && next) await this.afterUnsaved(next); return saved;
  }
  async afterUnsaved(next: Record<string, any>) {
    const state = this.getSnapshot();
    const changesFile = next.type === 'open' || next.type === 'close' || next.type === 'create-empty' || next.type === 'new-library-form';
    const protocolDraft = changesFile && state.protocolDraft ? discardProtocolDraft(state.protocolDraft) : state.protocolDraft;
    this.patch({ modal: null, ...(protocolDraft ? { protocolDraft, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', version: protocolDraft.baseVersion, categories: protocolDraft.categories, commandCount: protocolDraft.commands.length } } : {}), dirty: protocolDraft?.dirty ?? false, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {} });
    if (next.type === 'open') await this.openProtocol(next.resourceId, true, next.returnMode, next.action);
    else if (next.type === 'command') await this.selectCommand(next.commandId, true, next.page);
    else if (next.type === 'remove-command') this.deleteCommand(next.commandId, true);
    else if (next.type === 'remove-commands') this.deleteCommands(next.commandIds, true);
    else if (next.type === 'create-command') await this.createCommand(next.definition);
    else if (next.type === 'clone-command') await this.cloneCommand(next.commandId, next.newCommandId, next.newName);
    else if (next.type === 'rename-category') this.stageCategoryRename(next.from, next.to);
    else if (next.type === 'remove-category') this.stageCategoryRemove(next.category);
    else if (next.type === 'move-commands') this.stageMoveCommands(next.commandIds, next.category);
    else if (next.type === 'create-empty') await this.createEmptyProtocol(next.sourceId, next.relativePath);
    else if (next.type === 'new-library-form') this.showNewLibraryForm();
    else if (next.type === 'create-category') this.stageNewCategory(next.category);
    else if (next.type === 'import-protocol') await this.importProtocol(next.resourceId, next.replaceLastImport);
    else if (next.type === 'undo-import') this.requestUndoProtocolImport();
    else if (next.type === 'close') await this.closeProtocol(true);
    else { await this.refreshCommands(); }
  }
  async saveAsProtocol(sourceId: string, relativePath: string, overwrite = false, expectedTargetVersion?: string) {
    const state = this.getSnapshot();
    if (!state.protocol || !state.protocolDraft) return;
    const draft = this.draftWithEditor(state);
    let resourceId = '';
    await this.work('另存协议库', async id => {
      const result = await this.apiWithCommandChanges('tc.protocol.saveAs', { protocolResourceId: state.protocol!.resourceId, expectedVersion: draft.baseVersion, sourceId, relativePath, categories: draft.categories, overwrite, ...(expectedTargetVersion ? { expectedTargetVersion } : {}) }, commandChanges(draft), id);
      resourceId = result.resourceId;
    });
    if (!resourceId) return;
    await this.library.refresh();
    await this.openProtocol(resourceId, true, 'protocol');
    const copiedDraft = this.getSnapshot().protocolDraft;
    if (copiedDraft) { copiedDraft.lastImport = draft.lastImport; this.patch({ protocolDraft: copiedDraft }); }
    this.patch({ mode: 'protocol', notice: '协议库副本已创建，当前绑定已切换到新文件。' });
  }
  async encode(byteOffset = 0) {
    const s = this.getSnapshot(); if (s.dirty) return this.patch({ error: '协议修改尚未保存，请先保存，再校验预览。' });
    await this.work('校验编码', async id => { const result = await this.api('tc.command.preview', { protocolResourceId: s.protocol?.resourceId, commandId: s.commandId, parameters: s.values, targetType: s.definition?.target_type, byteOffset, byteLength: 4096 }, id); const current = this.states.get(id)!; if (current.commandId === s.commandId && current.valuesRevision === s.valuesRevision) this.patch({ preview: result, previewStale: false, notice: '核心校验通过，以下为实际编码字节。' }, id); });
  }
  async generate() { const s = this.getSnapshot(); if (s.dirty) return this.patch({ error: '请先保存协议定义修改。' }); await this.work('生成 BIN', async id => { const result = await this.api('tc.command.generate', { protocolResourceId: s.protocol?.resourceId, commandId: s.commandId, parameters: s.values, targetType: s.definition?.target_type }, id); this.patch({ notice: `已生成并登记 ${result.artifacts?.length ?? 0} 个 BIN，尚未发送。` }, id); await this.library.refresh(); await this.refreshBins(); }); }
  async refreshBins(offset = 0) {
    const state = this.getSnapshot(), id = state.modelId; if (!id) return;
    try { const result = await this.api('tc.bin.workset.list', { query: state.binQuery, offset, limit: 100 }, id), current = this.states.get(id)!; if (current.binQuery !== state.binQuery) return; const selected = result.items?.find((row: any) => row.resourceId === current.binId); const changed = selected?.file && current.binInfo?.file && (selected.file.modifiedAt !== current.binInfo.file.modifiedAt || selected.file.size !== current.binInfo.file.size); this.patch({ bins: offset ? [...current.bins, ...result.items] : result.items, binTotal: result.total, binOffset: result.nextOffset ?? undefined, ...(changed ? { binVerifiedHash: undefined, binHexStale: !!current.binHex, notice: '当前 BIN 已被外部程序修改，请重新读取或校验。', binInfo: { ...current.binInfo, status: 'OK', file: selected.file } } : {}) }, id); }
    catch (error) { this.patch({ error: String(error) }, id); }
  }
  async selectBin(resourceId: string, discard = false) { const state = this.getSnapshot(); if (state.binSettingsDirty && resourceId !== state.binId && !discard) return this.patch({ modal: { kind: 'unsaved-bin', nextId: resourceId } }); await this.work('读取 BIN 信息', async id => { const result = await this.api('tc.bin.describe', { resourceId }, id); this.patch({ binId: resourceId, binInfo: result, binSettings: result.metadata, binSettingsDirty: false, binHex: undefined, binVerifiedHash: undefined, decoded: undefined, binHexStale: false, modal: null }, id); }); }
  async saveBinSettings() { const s = this.getSnapshot(); await this.work('保存 BIN 设置', async id => { const result = await this.api('tc.bin.metadata.update', { resourceId: s.binId, metadata: s.binSettings }, id); this.patch({ binInfo: result, binSettings: result.metadata, binSettingsDirty: false, notice: 'BIN 目标和内容语义已保存。' }, id); }); }
  async readBin(offset = 0) { const s = this.getSnapshot(); await this.work('读取 BIN', async id => { const result = await this.api('tc.bin.read', { resourceId: s.binId, offset, length: 4096, ...(s.binVerifiedHash ? { expectedVersion: s.binVerifiedHash } : {}) }, id); this.patch({ binHex: result, binHexStale: false }, id); }); }
  async verifyBin() { const s = this.getSnapshot(); await this.work('校验 BIN', async id => { const result = await this.api('tc.bin.verify', { resourceId: s.binId }, id); this.patch({ binVerifiedHash: result.payloadHash, binInfo: { ...s.binInfo, file: result.file, metadata: result.metadata, status: 'OK' }, notice: '实际文件内容已校验；设备执行状态未知。' }, id); }); }
  async decodeBin() { const s = this.getSnapshot(); if (s.dirty) return this.patch({ error: '当前协议库有未保存修改。请先保存协议库，再使用新定义解析 BIN。' }); if (!s.protocol) return this.patch({ error: '请先打开用于解析的协议库。' }); if (!s.binId) return this.patch({ error: '请先从 BIN 页选择要解析的文件。' }); await this.work('解析 BIN', async id => { const result = await this.api('tc.bin.decode', { resourceId: s.binId, protocolResourceId: s.protocol?.resourceId }, id); this.patch({ decoded: result }, id); }); }
  async prepareSend(source: 'command' | 'bin' = 'command') {
    const s = this.getSnapshot(); if (s.dirty || source === 'bin' && s.binSettingsDirty) return this.patch({ error: source === 'bin' ? '请先保存 BIN 设置，再准备发送。' : '请先保存协议库修改，再准备发送。' });
    if (source === 'bin' ? !s.binId : !s.protocol || !s.commandId) return this.patch({ error: source === 'bin' ? '请先从 BIN 页选择要发送审核的文件。' : '请先在指令生成页选择一条指令。' });
    await this.work('准备发送审核', async id => { const input = source === 'bin' ? { resourceId: s.binId, ...(s.binVerifiedHash ? { expectedVersion: s.binVerifiedHash } : {}) } : { protocolResourceId: s.protocol?.resourceId, commandId: s.commandId, parameters: s.values, targetType: s.definition?.target_type, ...(s.preview && !s.previewStale ? { expectedPayloadHash: s.preview.payloadHash } : {}) }; const result = await this.api('tc.send.prepare', { ...input, requestId: crypto.randomUUID() }, id); this.patch({ modal: { kind: 'send', request: result.request, checked: false } }, id); });
  }
  async reviewRequest(requestId: string) { await this.work('读取发送请求', async id => { const result = await this.api('tc.command.status', { requestId }, id); this.patch({ modal: { kind: 'send', request: result.request, checked: false } }, id); }); }
  async cancelSend() { const request = this.getSnapshot().modal?.request; if (!request) return; await this.work('取消发送请求', async id => { const result = await this.api('tc.command.abort', { requestId: request.requestId }, id); this.patch({ modal: { kind: 'send-result', request: result.request, result: result.status }, notice: result.request?.state === 'CANCELLED' ? '发送请求已取消。' : `请求当前状态：${result.request?.state}；已写入的 UDP 无法撤回。`, eventsCollapsed: false }, id); }); }
  async confirmSend(decision: 'approve' | 'deny') { const s = this.getSnapshot(), request = s.modal?.request; if (!request) return; await this.work('提交审核结果', async id => { try { const result = await this.request('confirm_send', { requestId: request.requestId, bindingMessage: request.bindingMessage, decision }, id); this.patch({ modal: { kind: 'send-result', request: result.request, result: result.status }, eventsCollapsed: false, notice: result.status === 'LOCAL_UDP_WRITTEN' ? '本机 UDP 已写入；设备执行结果未知。' : `请求状态：${result.request?.state ?? result.status}` }, id); } catch (error) { try { const current = await this.api('tc.command.status', { requestId: request.requestId }, id); this.patch({ modal: { kind: 'send-result', request: current.request, result: current.status } }, id); } catch {} throw error; } }); }
}
