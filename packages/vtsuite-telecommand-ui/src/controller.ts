import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import type { TcCall, TcResult } from './remote.js';
export interface FieldRow { index: number; field: Record<string, any> }
export interface TcState {
  modelId: string; mode: 'protocol' | 'bin'; protocolTab: 'generate' | 'edit'; binTab: 'info' | 'decode';
  protocol?: TcResult; commands: Record<string, any>[]; commandTotal: number; commandOffset?: number; commandQuery: string; collapsedCategories: string[];
  commandId: string; definition?: Record<string, any>; fields: FieldRow[]; originalFields: Record<number, Record<string, any>>; fieldCount: number; fieldMatchedCount: number; nextFieldOffset?: number; fieldQuery: string;
  values: Record<string, any>; valuesRevision: number; edits: Record<number, Record<string, any>>; removed: number[]; added: Record<string, any>[]; commandPatch: Record<string, any>; dirty: boolean;
  preview?: TcResult; previewStale: boolean; highlightedField?: number;
  bins: Record<string, any>[]; binTotal: number; binOffset?: number; binQuery: string; binId: string; binInfo?: TcResult; binSettings: Record<string, any>; binSettingsDirty: boolean; binHex?: TcResult; binHexStale: boolean; binVerifiedHash?: string; decoded?: TcResult;
  firmwareId: string; firmwareInfo?: TcResult; symbols: Record<string, any>[];
  busy: string; error: string; notice: string; modal: { kind: string; [key: string]: any } | null;
  eventsCollapsed: boolean; eventHeight: number; agentExpanded: boolean; protocolScroll: number; binScroll: number;
}
const initial = (modelId: string): TcState => ({ modelId, mode: 'protocol', protocolTab: 'generate', binTab: 'info', commands: [], commandTotal: 0, commandQuery: '', collapsedCategories: [], commandId: '', fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, fieldQuery: '', values: {}, valuesRevision: 0, edits: {}, removed: [], added: [], commandPatch: {}, dirty: false, previewStale: false, bins: [], binTotal: 0, binQuery: '', binId: '', binSettings: {}, binSettingsDirty: false, binHexStale: false, firmwareId: '', symbols: [], busy: '', error: '', notice: '', modal: null, eventsCollapsed: false, eventHeight: 200, agentExpanded: window.innerWidth >= 1440, protocolScroll: 0, binScroll: 0 });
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
  private emit() { for (const listener of this.listeners) listener(); }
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
  async work(label: string, action: (id: string) => Promise<void>, requireModel = true) {
    const id = this.activeId; if (!id && requireModel) return this.patch({ error: '请先选择型号。' }); if (this.getSnapshot().busy) return;
    this.patch({ busy: label, error: '', notice: '' }, id);
    try { await action(id); } catch (error) { const message = error instanceof Error ? error.message : String(error); const stale = ['PROTOCOL_CHANGED', 'RESOURCE_CHANGED', 'FIRMWARE_CHANGED', 'VERSION_CONFLICT', 'INTERFACE_CHANGED', 'MODEL_SCOPE_DENIED', 'OUTSIDE_REGISTERED_SCOPE'].some(code => message.includes(code)); this.patch({ error: message, ...(stale ? { previewStale: true, binHexStale: true, binVerifiedHash: undefined, decoded: undefined } : {}) }, id); }
    finally { this.patch({ busy: '' }, id); }
  }
  async refreshStatus() { try { this.runtime = await this.call('status', {}); } catch (error) { this.runtime = { status: 'RUNTIME_UNAVAILABLE', message: String(error) }; } this.patch({}); }
  async refreshCommands(offset = 0) {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol) return;
    try {
      const result = await this.api('tc.command.list', { protocolResourceId: state.protocol.resourceId, query: state.commandQuery, offset, limit: 200 }, id);
      const current = this.states.get(id); if (!current || current.protocol?.resourceId !== state.protocol.resourceId || current.commandQuery !== state.commandQuery) return;
      this.patch({ commands: offset ? [...current.commands, ...result.commands] : result.commands, commandTotal: result.total, commandOffset: result.nextOffset ?? undefined }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async openProtocol(resourceId: string, discard = false, returnMode: 'protocol' | 'bin' = 'protocol') {
    if (this.getSnapshot().dirty && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'open', resourceId, returnMode } } });
    await this.work('解析协议', async id => {
      const result = await this.api('tc.protocol.open', { protocolResourceId: resourceId }, id);
      this.patch({ mode: returnMode, protocol: result, decoded: undefined, commandId: '', definition: undefined, fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, values: {}, edits: {}, removed: [], added: [], commandPatch: {}, dirty: false, preview: undefined, previewStale: false, commandQuery: '', collapsedCategories: [], modal: null, notice: result.warnings?.length ? `协议已打开，${result.warnings.length} 条导入警告可在协议信息中查看。` : '协议已打开，请从左侧选择指令。' }, id);
      await this.refreshCommands();
    });
  }
  async closeProtocol(discard = false) {
    if (this.getSnapshot().dirty && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'close' } } });
    await this.work('关闭协议', async id => { const state = this.states.get(id)!; if (state.protocol) await this.api('tc.protocol.close', { protocolResourceId: state.protocol.resourceId }, id); this.patch({ protocol: undefined, commandId: '', fields: [], definition: undefined, commands: [], commandTotal: 0, dirty: false, edits: {}, removed: [], added: [], commandPatch: {}, preview: undefined, modal: null }, id); });
  }
  async selectCommand(commandId: string, reset = true) {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol) return;
    if (reset && state.commandId === commandId && state.definition) return;
    if (state.dirty && reset && commandId !== state.commandId) return this.patch({ modal: { kind: 'unsaved', next: { type: 'command', commandId } } });
    if (reset) this.patch({ commandId, definition: undefined, fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, fieldQuery: '', values: {}, edits: {}, removed: [], added: [], commandPatch: {}, dirty: false, preview: undefined, previewStale: false }, id);
    try {
      const result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId, fieldLimit: 200 }, id);
      const current = this.states.get(id); if (!current || current.commandId !== commandId || current.protocol?.resourceId !== state.protocol.resourceId) return;
      this.patch({ definition: result.definition, fields: result.definition.parameters.map((field: any, index: number) => ({ index: result.fieldIndices?.[index] ?? index, field })), originalFields: Object.fromEntries(result.definition.parameters.map((field: any, i: number) => [result.fieldIndices?.[i] ?? i, field])), fieldCount: result.fieldCount, fieldMatchedCount: result.matchedFieldCount, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values } }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async loadFields() {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol || state.nextFieldOffset === undefined) return;
    try {
      const offset = state.nextFieldOffset, result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId: state.commandId, fieldOffset: offset, fieldLimit: 200, fieldQuery: state.fieldQuery }, id), current = this.states.get(id)!;
      if (current.commandId !== state.commandId || current.protocol?.resourceId !== state.protocol.resourceId) return;
      this.patch({ fields: [...current.fields, ...result.definition.parameters.map((field: any, i: number) => ({ index: result.fieldIndices?.[i] ?? offset + i, field }))], originalFields: { ...current.originalFields, ...Object.fromEntries(result.definition.parameters.map((field: any, i: number) => [result.fieldIndices?.[i] ?? offset + i, field])) }, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values } }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async searchFields() {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol || !state.commandId) return;
    try {
      const result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId: state.commandId, fieldQuery: state.fieldQuery, fieldLimit: 200 }, id), current = this.states.get(id)!;
      if (current.commandId !== state.commandId || current.fieldQuery !== state.fieldQuery) return;
      const rows = result.definition.parameters.map((field: any, i: number) => ({ index: result.fieldIndices[i], field }));
      this.patch({ fields: rows, originalFields: { ...current.originalFields, ...Object.fromEntries(rows.map((row: FieldRow) => [row.index, row.field])) }, fieldMatchedCount: result.matchedFieldCount, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values } }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  setValue(name: string, value: any) { const s = this.getSnapshot(); this.patch({ values: { ...s.values, [name]: value }, valuesRevision: s.valuesRevision + 1, previewStale: !!s.preview }); }
  editField(index: number, patch: Record<string, any>) { const s = this.getSnapshot(); if (index >= s.fieldCount) { const added = [...s.added]; added[index - s.fieldCount] = { ...added[index - s.fieldCount], ...patch }; this.patch({ added, dirty: true, previewStale: !!s.preview }); } else this.patch({ edits: { ...s.edits, [index]: { ...(s.edits[index] ?? s.fields.find(f => f.index === index)?.field), ...patch } }, dirty: true, previewStale: !!s.preview }); }
  clearFieldProperty(index: number, key: string) { const s = this.getSnapshot(), field = { ...(index >= s.fieldCount ? s.added[index - s.fieldCount] : s.edits[index] ?? s.fields.find(f => f.index === index)?.field) }; delete field[key]; if (key === 'definition_default' && field.metadata) { field.metadata = { ...field.metadata }; delete field.metadata.definition_default; } if (index >= s.fieldCount) { const added = [...s.added]; added[index - s.fieldCount] = field; this.patch({ added, dirty: true }); } else this.patch({ edits: { ...s.edits, [index]: field }, dirty: true }); }
  removeField(index: number) { const s = this.getSnapshot(); if (index >= s.fieldCount) this.patch({ added: s.added.filter((_, i) => i !== index - s.fieldCount), dirty: true }); else this.patch({ removed: [...new Set([...s.removed, index])], dirty: true }); }
  currentField(row: FieldRow) { const s = this.getSnapshot(); return row.index >= s.fieldCount ? s.added[row.index - s.fieldCount] : s.edits[row.index] ?? row.field; }
  async saveProtocol(confirmCanonicalConversion = false, next?: Record<string, any>): Promise<boolean> {
    const state = this.getSnapshot(); if (!state.protocol || !state.definition) return false;
    if (state.protocol.saveConvertsFormat && !confirmCanonicalConversion) { this.patch({ modal: { kind: 'convert-save', next } }); return false; }
    let saved = false;
    await this.work('保存协议', async id => {
      const fieldEdits: Record<string, unknown>[] = Object.entries(state.edits).filter(([index]) => !state.removed.includes(Number(index))).map(([index, patch]) => ({ action: 'update', index: Number(index), patch, removeProperties: Object.keys(state.originalFields[Number(index)] ?? {}).filter(key => !(key in patch)) }));
      for (const index of [...state.removed].sort((a, b) => b - a)) fieldEdits.push({ action: 'remove', index, patch: {} });
      const appended = state.added.map((field, i) => ({ action: 'insert', index: state.fieldCount - state.removed.length + i, field }));
      const result = await this.api('tc.protocol.update', { protocolResourceId: state.protocol!.resourceId, commandId: state.commandId, expectedVersion: state.protocol!.version, commandPatch: state.commandPatch, fieldEdits: [...fieldEdits, ...appended], confirmCanonicalConversion }, id);
      this.patch({ protocol: result, decoded: undefined, edits: {}, removed: [], added: [], commandPatch: {}, dirty: false, previewStale: true, modal: null, notice: '协议已保存，旧编码预览已失效。' }, id); saved = true;
      await this.selectCommand(state.commandId, false); await this.refreshCommands();
    });
    if (saved && next) await this.afterUnsaved(next); return saved;
  }
  async afterUnsaved(next: Record<string, any>) { this.patch({ modal: null, dirty: false, edits: {}, removed: [], added: [], commandPatch: {} }); if (next.type === 'open') await this.openProtocol(next.resourceId, true, next.returnMode); else if (next.type === 'command') await this.selectCommand(next.commandId); else await this.closeProtocol(true); }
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
  async decodeBin() { const s = this.getSnapshot(); if (!s.protocol) return this.patch({ error: '请先在协议页打开用于解析的协议。' }); await this.work('解析 BIN', async id => { const result = await this.api('tc.bin.decode', { resourceId: s.binId, protocolResourceId: s.protocol?.resourceId }, id); this.patch({ decoded: result }, id); }); }
  async prepareSend() {
    const s = this.getSnapshot(); if (s.dirty || s.binSettingsDirty && s.mode === 'bin') return this.patch({ error: '请先保存当前协议或 BIN 设置，再准备发送。' });
    await this.work('准备发送审核', async id => { const input = s.mode === 'bin' ? { resourceId: s.binId, ...(s.binVerifiedHash ? { expectedVersion: s.binVerifiedHash } : {}) } : { protocolResourceId: s.protocol?.resourceId, commandId: s.commandId, parameters: s.values, targetType: s.definition?.target_type, ...(s.preview && !s.previewStale ? { expectedPayloadHash: s.preview.payloadHash } : {}) }; const result = await this.api('tc.send.prepare', { ...input, requestId: crypto.randomUUID() }, id); this.patch({ modal: { kind: 'send', request: result.request, checked: false } }, id); });
  }
  async reviewRequest(requestId: string) { await this.work('读取发送请求', async id => { const result = await this.api('tc.command.status', { requestId }, id); this.patch({ modal: { kind: 'send', request: result.request, checked: false } }, id); }); }
  async cancelSend() { const request = this.getSnapshot().modal?.request; if (!request) return; await this.work('取消发送请求', async id => { const result = await this.api('tc.command.abort', { requestId: request.requestId }, id); this.patch({ modal: { kind: 'send-result', request: result.request, result: result.status }, notice: result.request?.state === 'CANCELLED' ? '发送请求已取消。' : `请求当前状态：${result.request?.state}；已写入的 UDP 无法撤回。`, eventsCollapsed: false }, id); }); }
  async confirmSend(decision: 'approve' | 'deny') { const s = this.getSnapshot(), request = s.modal?.request; if (!request) return; await this.work('提交审核结果', async id => { try { const result = await this.request('confirm_send', { requestId: request.requestId, bindingMessage: request.bindingMessage, decision }, id); this.patch({ modal: { kind: 'send-result', request: result.request, result: result.status }, eventsCollapsed: false, notice: result.status === 'LOCAL_UDP_WRITTEN' ? '本机 UDP 已写入；设备执行结果未知。' : `请求状态：${result.request?.state ?? result.status}` }, id); } catch (error) { try { const current = await this.api('tc.command.status', { requestId: request.requestId }, id); this.patch({ modal: { kind: 'send-result', request: current.request, result: current.status } }, id); } catch {} throw error; } }); }
}
