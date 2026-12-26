import { uncertainSendMessage } from '../../vtsuite-events/src/presentation.js';
import { controlDraft, withControlIds, type ControlDraft } from './control-ids.js';
import { fieldMovePatch, type FieldEdge } from './field-order.js';
import { notifyCommandChange } from '../../vtsuite-library-ui/src/command-notifications.js';
import { preparesSend } from '../../vtsuite-telecommand/src/send-method.js';
import { bitDefinitionsIssue, fieldEndian, numericTypes, resolvedEditorType, resolvedWireType, wireTypeName } from './field-rules.js';
import { headerOptions, isZlqCommand, serviceRoles } from './zlq-header.js';
import { lookupPatch } from './zlq-header-editor-model.js';
import { validateGenerationValues } from './workspace-actions.js';
import { presetCommands, protocolStructures, structuralFieldChange } from './protocol-structures.js';
import { applySceneDocumentation } from './scene-template.js';
import { controlInitial, controlInputValue, isControlProtocol } from './control-parameters.js';
import type { CompositionDraft } from './composition-editor.js';
import { checkOptions, savedComposition, compositionBytes, compositionInputs, compositionPresets, compositionValues, maxCompositionSlots, type Composition, type CompositionProps, type CompositionSlot } from './composition.js';
import { SceneWorkspace } from './scene-workspace.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import type { TcCall, TcResult } from './remote.js';
import { addCategory, addCommand, chunkCommandChanges, cloneCommand, commandChanges, createProtocolDraft, discardProtocolDraft, draftSummary, mergeProtocolImport, moveCommands, protocolImportConflicts, removeCategory, removeCommand, renameCategory, replaceCommand, undoLastProtocolImport, type CommandDefinition, type ProtocolDraft } from './protocol-draft.js';
// Called on a detached draft. Only explicit business lookup edits are shared.
// Destination choices, the selected values and the wire layout stay local.
function applySharedHeaderEdits(draft: ProtocolDraft, before: CommandDefinition, after: CommandDefinition) {
  if (!isZlqCommand(after)) return;
  for (const role of serviceRoles) {
    const match = (field: Record<string, any>) => field.packet_role === role;
    const updated = after.parameters?.find(match);
    if (!updated?.metadata?.header_options_configured) continue;
    const previous = before.parameters?.find(match);
    if (previous?.metadata?.header_options_configured &&
        JSON.stringify(updated.input_options) === JSON.stringify(previous.input_options)) continue;
    const options = headerOptions(updated);
    for (const command of draft.commands) {
      if (command === before || !isZlqCommand(command)) continue;
      const field = command.parameters?.find(match);
      if (!field) continue;
      if (field.metadata?.header_options_configured &&
          JSON.stringify(field.input_options) === JSON.stringify(options)) continue;
      Object.assign(field, lookupPatch(field, options));
      draft.changed.add(command.command_id);
    }
  }
}

export interface FieldRow { index: number; fieldId: string; field: Record<string, any> }
export function reconcileFieldIds(fieldIds: string[], removedIndices: number[], addedIds: string[]) {
  const ids = [...fieldIds], removed = [...new Set(removedIndices)].sort((a, b) => b - a);
  for (const index of removed) if (index >= 0 && index < ids.length) ids.splice(index, 1);
  const insertionIndex = fieldIds.length - removed.length;
  addedIds.forEach((id, index) => ids.splice(insertionIndex + index, 0, id));
  return ids;
}
import { acceptsContent, routeKey, controlSignature, previewControlSignature, canSendPending, editPending, removePending, pendingBin, pendingInput, pendingStep, sceneItems, type ScenePart, validatePending, type PendingItem, type PendingRoute, type QueueEdit, type TestBridge } from './pending.js';
import { hasUniqueDecodedMatch } from './workspace-actions.js';
import { compileInjection, injectionName, isParameterInjection, type ParameterItem } from './parameter-table.js';
import { compileReplacement, replacementName, isTelemetryReplacement, type ReplacementRow } from './telemetry-replacement.js';

export interface SpecialSnapshot { items?: ParameterItem[]; rows?: ReplacementRow[]; revision: string; restoreHash?: string }
function validateInitial(owner: string, field: Record<string, any>) {
  if (field.input_mode === 'fixed' || !Object.hasOwn(field.metadata ?? {}, 'xlsx_initial_value')) return;
  const raw = field.metadata.xlsx_initial_value;
  const reason = validateGenerationValues([field], { [field.name]: controlInputValue(field, typeof raw === 'string' ? raw.trim() : raw) });
  if (reason) throw Error(owner + ' · 预设初值：' + reason);
}

export interface TcState {
  presetFolder?: string;
  presetSession?: boolean;
  presetInputsDirty?: boolean;
  canSyncPresetFields?: boolean;
  fieldOrigins?: ReadonlyMap<string, number>;
  syncPresetFields?: boolean;
  catalogFilter?: import('./catalog-folders.js').CatalogFilter;
  catalogIndex?: import('./catalog-folders.js').CatalogIndex;
  inspectedPending?: string;
  specialSnapshot?: SpecialSnapshot;
  reedit?: { hash: string; name: string };

  pending: PendingItem[]; currentPending: string; catalogRevision: number;
  modelId: string; mode: 'protocol' | 'bin'; page: 'edit' | 'generate' | 'split' | 'scenes' | 'catalog'; protocolTab: 'generate' | 'edit'; packetSection?: 'header' | 'checksum' | 'fill'; binTab: 'info' | 'decode'; selectedCommandIds: string[];
  protocol?: TcResult; protocolDraft?: ProtocolDraft; commands: Record<string, any>[]; commandTotal: number; commandOffset?: number; commandQuery: string; collapsedCategories: string[]; revealCategory?: string;
  commandId: string; definition?: Record<string, any>; fields: FieldRow[]; fieldIdsByCommand: Record<string, string[]>; originalFields: Record<number, Record<string, any>>; fieldCount: number; fieldMatchedCount: number; nextFieldOffset?: number; fieldQuery: string;
  values: Record<string, any>; valuesByCommand: Record<string, Record<string, any>>; valueBindingsByCommand: Record<string, Record<string, Record<string, string>>>; valuesRevision: number; edits: Record<number, Record<string, any>>; removed: number[]; added: Record<string, any>[]; addedFieldIds: string[]; commandPatch: Record<string, any>; dirty: boolean;
  preview?: TcResult; previewStale: boolean; highlightedField?: number; communicationRevision?: string;
  bins: Record<string, any>[]; binTotal: number; binOffset?: number; binQuery: string; binId: string; binInfo?: TcResult; binSettings: Record<string, any>; binSettingsDirty: boolean; binHex?: TcResult; binHexStale: boolean; binVerifiedHash?: string; decoded?: TcResult;
  firmwareId: string; firmwareInfo?: TcResult; firmwareParseRevision: number; symbols: Record<string, any>[];
  externalChange?: boolean; busy: string; error: string; notice: string; modal: { kind: string; [key: string]: any } | null;
  eventsCollapsed: boolean; eventHeight: number; agentExpanded: boolean; protocolScroll: number; binScroll: number;
}
const initial = (modelId: string): TcState => ({ modelId, mode: 'bin', page: 'catalog', pending: [], currentPending: '', catalogRevision: 0, protocolTab: 'generate', binTab: 'info', selectedCommandIds: [], commands: [], commandTotal: 0, commandQuery: '', collapsedCategories: [], commandId: '', fields: [], fieldIdsByCommand: {}, originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, fieldQuery: '', values: {}, valuesByCommand: {}, valueBindingsByCommand: {}, valuesRevision: 0, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: false, previewStale: false, bins: [], binTotal: 0, binQuery: '', binId: '', binSettings: {}, binSettingsDirty: false, binHexStale: false, firmwareId: '', firmwareParseRevision: 0, symbols: [], busy: '', error: '', notice: '', modal: null, eventsCollapsed: true, eventHeight: 200, agentExpanded: false, protocolScroll: 0, binScroll: 0 });
function fieldInputIdentity(field: Record<string, any>) {
  const input_type = String(field.input_type ?? field.inputType ?? '');
  const input_mode = String(field.input_mode ?? field.inputMode ?? 'parameter');
  const declared = String(field.data_type ?? field.output_type ?? field.outputType ?? field.type ?? '');
  // Match resolvedOutputDataType when writing recent inputs before a native
  // reload. Numeric inputs own their width and byte order. Other numeric
  // outputs can also encode the byte order in a legacy Inv suffix.
  const numeric = numericTypes.includes(input_type);
  const base = numeric && declared ? input_type : wireTypeName(declared);
  const little = fieldEndian(field) === 'little' || (!numeric && /Inv$/i.test(declared));
  const data_type = input_type === '原码' || input_type === '指令组合' ? '值'
    : numericTypes.includes(base) ? base + (little ? 'Inv' : '') : declared;
  return { input_type, data_type, input_mode };
}
const sameInputIdentity = (left?: Record<string, string>, right?: Record<string, string>) => !!left && !!right && left.input_type === right.input_type && left.data_type === right.data_type && left.input_mode === right.input_mode;
const allowed = new Set(['OK', 'PENDING_AUTH', 'EXISTING_REQUEST', 'IMPORT_REVIEW_REQUIRED', 'REVIEW_REQUIRED', 'AUTH_REJECTED', 'LOCAL_UDP_WRITTEN', 'LOCAL_SEND_FAILED', 'REGISTRATION_REQUIRED', 'OPEN_REQUEST_ACCEPTED']);
// Host mutations and source changes invalidate by revision. Bound reuse for
// out-of-band file changes too; cached rows are never an authorization.
const catalogLifetime = 60_000;
type CatalogPage = { modelId: string; result: Promise<TcResult>; snapshot?: TcResult; expires: number };
type FolderLoad = { modelId: string; revision: number; opened: number; result: Promise<void>; expires: number };

export class TelecommandController {
  readonly scenes=new SceneWorkspace(this);
  readonly scrollPositions = new Map<string, number>();
  private states = new Map<string, TcState>();
  private listeners = new Set<() => void>();
  private readonly compositionDrafts = new Map<string, CompositionDraft>();
  private activeId = '';
  private empty = initial('');
  private off: () => void;
  private valueTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private noticeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private dirtyValueKeys = new Set<string>();
  private valueWrites = new Map<string, Promise<void>>();
  private queuedInputs = new Map<string, TcState>();
  private persistedValueBodies = new Map<string, string>();
  private communicationRevisions = new Map<string, string>();
  private syncFlights = new Set<string>();
  private firmwareChecks = new Map<string, symbol>();
  private resourceRevisions = new Map<string, string>();
  private catalogPages = new Map<string, CatalogPage>();
  private folderLoad?: FolderLoad;
  private statusFlight?: { id: string; promise: Promise<void> };
  runtime: TcResult = { status: 'STARTING' };
  constructor(readonly library: LibraryController, readonly call: TcCall) {
    const initialSnapshot = library.getSnapshot() as typeof library extends { getSnapshot: (...args: any[]) => infer Snapshot } ? Snapshot & { communicationRevisionByModel?: Record<string, string>; directoryRevision?: number } : never;
    this.activeId = initialSnapshot.selectedId;
    let lastDirectoryRevision = initialSnapshot.directoryRevision;
    for (const [modelId, revision] of Object.entries(initialSnapshot.communicationRevisionByModel ?? {})) this.communicationRevisions.set(modelId, revision);
    this.off = library.subscribe(() => {
      const snapshot = library.getSnapshot() as typeof initialSnapshot, id = snapshot.selectedId;
      const revisions = snapshot.communicationRevisionByModel ?? {};
      for (const [modelId, revision] of Object.entries(revisions)) {
        const prior = this.communicationRevisions.get(modelId);
        this.communicationRevisions.set(modelId, revision);
        if (prior !== undefined && prior !== revision) this.invalidateCommunicationPreview(modelId, true, revision);
        else if (prior === undefined) this.invalidateCommunicationPreview(modelId, false, revision);
      }
      const switched = id !== this.activeId;
      if (switched && this.activeId) void this.flushValues(this.activeId);
      if (switched) { this.catalogPages.clear(); this.folderLoad = undefined; this.activeId = id; if (id && !this.states.has(id)) this.states.set(id, { ...initial(id), communicationRevision: this.communicationRevisions.get(id) }); this.emit(); }
      if (snapshot.directoryRevision !== lastDirectoryRevision) {
        lastDirectoryRevision = snapshot.directoryRevision;
        if (id && !switched && !this.syncFlights.has(id) && (this.library.isPanelOwner?.('vtsuite-telecommand') ?? true)) {
          this.catalogPages.clear();
          void this.synchronizeResources();
        }
      }
    });
    if (this.activeId && !this.states.has(this.activeId)) this.states.set(this.activeId, { ...initial(this.activeId), communicationRevision: this.communicationRevisions.get(this.activeId) });
  }
  private invalidateCommunicationPreview(modelId: string, force = true, revision?: string) {
    const state = this.states.get(modelId); if (!state) return;
    const reviewedRequest = state.modal?.kind === 'send' && state.modal.request?.state === 'PENDING_AUTH';
    const previewRevision = (state.preview?.transport as Record<string, unknown> | undefined)?.revision;
    const requestRevision = (state.modal?.request?.target as Record<string, unknown> | undefined)?.revision
      ?? (state.modal?.request?.binding as { target?: Record<string, unknown> } | undefined)?.target?.revision;
    const revisionChanged = state.communicationRevision !== revision;
    // Native control previews carry a source payload and node, never the standard
    // transport. The first interface poll establishes their model's baseline.
    const controlSource = state.preview?.vtcControl && !state.preview.transport;
    const changed = force && revisionChanged;
    const previewMismatch = controlSource
      ? state.communicationRevision !== undefined && revisionChanged
      : !previewRevision || previewRevision !== revision;
    const stalePreview = Boolean(state.preview && !state.previewStale && (changed || previewMismatch));
    const staleRequest = Boolean(reviewedRequest && (changed || !requestRevision || requestRevision !== revision));
    if (!stalePreview && !staleRequest && !revisionChanged) return;
    this.patch({ communicationRevision: revision, previewStale: stalePreview || state.previewStale, ...(staleRequest ? { modal: null } : {}),
      ...((stalePreview || staleRequest) ? { notice: staleRequest ? '当前型号通信接口已变化；旧发送审核已失效，请重新校验。' : '当前型号通信接口已变化；旧指令预览已失效，请重新校验。' } : {}) }, modelId);
  }
  async dispose() {
    this.setProtocolPanel('');
    this.compositionDrafts.clear();
    this.firmwareChecks.clear();
    for (const timer of this.valueTimers.values()) clearTimeout(timer);
    for (const timer of this.noticeTimers.values()) clearTimeout(timer);
    this.catalogPages.clear();
    this.folderLoad = undefined;
    this.valueTimers.clear();
    this.noticeTimers.clear();
    await this.flushPendingValues();
    this.off();
  }
  windowIssue = (): string | undefined => {
    const s = this.getSnapshot();
    if (s.modal?.kind === 'send' && s.modal.request?.state === 'PENDING_AUTH')
      return '遥控发送尚在审核，请先完成审核或取消本次发送。';
    if (s.busy) return '遥控正在' + s.busy + '，请等待操作完成。';
    if (this.hasUnsavedChanges() || s.protocolDraft?.dirty)
      return '遥控有未保存的修改，请先保存或撤销。';
    if (s.reedit || s.presetInputsDirty)
      return '遥控有临时指令参数，请先保存指令并退出重编辑或重置参数。';
    if (s.modal && !['inspection', 'send-result', 'send'].includes(s.modal.kind))
      return '请先完成或关闭遥控编辑窗口。';
    if (s.pending.length) return '遥控待发区有 ' + s.pending.length + ' 条指令，请先处理并清空待发区。';
    if (s.protocol && s.commandId && this.dirtyValueKeys.has(this.valueKey(s.modelId, s.protocol.resourceId, s.commandId)))
      return '遥控最近输入尚未保存，请等待保存完成或重置参数。';
  };
  hasUnsavedChanges() { return this.compositionDrafts.size > 0 || this.scenes.hasChanges() || [this.empty, ...this.states.values()].some(s => s.dirty || s.binSettingsDirty); }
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
  moveField(source: string, target: string, edge: FieldEdge) {
    const patch = fieldMovePatch(this.getSnapshot(), source, target, edge);
    if (!patch) return false;
    this.patch(patch);
    return true;
  }
  patch(patch: Partial<TcState>, modelId = this.activeId) {
    if (!modelId) { this.empty = { ...this.empty, ...patch }; this.emit(); return; }
    const prior = this.states.get(modelId) ?? initial(modelId), pageChanged = patch.page !== undefined && patch.page !== prior.page, modeChanged = patch.mode !== undefined && patch.mode !== prior.mode;
    const receivedNotice = Object.prototype.hasOwnProperty.call(patch, 'notice') && typeof patch.notice === 'string' && !!patch.notice;
    const nextPatch = pageChanged || modeChanged ? { ...patch, notice: '' } : patch;
    const next = { ...prior, ...nextPatch }, oldTimer = this.noticeTimers.get(modelId);
    // Capture the outgoing selection before a synchronous navigation replaces it.
    if (prior.commandId && (next.commandId !== prior.commandId || next.protocol?.resourceId !== prior.protocol?.resourceId ||
        (prior.page === 'generate' && (pageChanged || modeChanged || (!prior.presetSession && next.presetSession)))))
      void this.flushValues(modelId);
    if (next.commandId !== prior.commandId || next.protocol?.resourceId !== prior.protocol?.resourceId) next.packetSection = undefined;
    if (next.commandId !== prior.commandId || next.protocol?.resourceId !== prior.protocol?.resourceId || next.protocol?.version !== prior.protocol?.version) {
      next.reedit = undefined;
      next.specialSnapshot = undefined;
    }
    if (next.inspectedPending && (next.currentPending !== next.inspectedPending || !next.pending.some(row => row.key === next.inspectedPending))) {
      next.inspectedPending = undefined;
      next.decoded = undefined;
      if (!next.binSettingsDirty && !('binInfo' in patch)) {
        next.binInfo = undefined;
        next.binId = '';
        next.binVerifiedHash = undefined;
        next.binHex = undefined;
      }
    }
    if (next.protocol?.resourceId !== prior.protocol?.resourceId || !next.protocolDraft || patch.catalogFilter !== undefined)
      next.presetFolder = undefined;
    if (next.commandId !== prior.commandId || next.protocolDraft !== prior.protocolDraft || next.reedit) {
      next.presetSession = patch.presetSession ?? false;
      next.presetInputsDirty = false;
    }
    if (next.commandId !== prior.commandId || next.protocolDraft !== prior.protocolDraft || !Object.keys(next.edits).length)
      next.fieldOrigins = undefined;
    if (next.commandId !== prior.commandId || next.protocolDraft !== prior.protocolDraft || !next.dirty ||
        next.added.length || next.removed.length || !Object.keys(next.edits).length) {
      next.canSyncPresetFields = next.syncPresetFields = false;
    } else if (next.edits !== prior.edits || next.added !== prior.added || next.removed !== prior.removed) {
      // Use the same definition of structure as the template tree. Only a
      // structural change enables sync. Keep a user's opt-out while typing.
      const shared = next.protocolDraft && isControlProtocol(next.definition)
        && protocolStructures(next.protocolDraft.commands).find(group => !group.scene && group.preset
          && group.members.length > 1 && group.members.some(c => c.command_id === next.commandId));
      const knownFields = !next.fieldOrigins || next.fieldIdsByCommand[next.commandId]?.every(id => next.fieldOrigins!.has(id));
      next.canSyncPresetFields = !!shared && knownFields && Object.entries(next.edits)
        .some(([index, field]) => structuralFieldChange(next.definition?.parameters?.[Number(index)], field));
      if (!next.canSyncPresetFields) next.syncPresetFields = false;
      else if (!prior.canSyncPresetFields) next.syncPresetFields = true;
    }
    const request = patch.modal?.request;
    if (request?.requestId && request.state && next.pending.some(row => row.requestId === request.requestId))
      next.pending = next.pending.map(row => row.requestId === request.requestId ? { ...row, result: request.state } : row);
    if (oldTimer && (!next.notice || receivedNotice || next.notice !== prior.notice || pageChanged || modeChanged)) { clearTimeout(oldTimer); this.noticeTimers.delete(modelId); }
    if (next.notice && (receivedNotice || next.notice !== prior.notice) && !pageChanged && !modeChanged) {
      const notice = next.notice;
      this.noticeTimers.set(modelId, setTimeout(() => {
        this.noticeTimers.delete(modelId);
        if (this.states.get(modelId)?.notice === notice) this.patch({ notice: '' }, modelId);
      }, 3000));
    }
    this.states.set(modelId, next); if (modelId === this.activeId) this.emit();
  }
  dismissNotice(modelId = this.activeId) { this.patch({ notice: '' }, modelId); }
  modal(patch: Record<string, any>) { const current = this.getSnapshot().modal; if (current) this.patch({ modal: { ...current, ...patch } }); }
  private valueKey(modelId: string, protocolResourceId: string, commandId: string) { return JSON.stringify([modelId, protocolResourceId, commandId]); }
  private definitionForValues(state: TcState) {
    if (state.protocolDraft && state.commandId) {
      try {
        const draft = this.hasEditorChanges(state) ? this.draftWithEditor(state) : state.protocolDraft;
        return draft.commands.find(command => command.command_id === state.commandId) ?? state.definition;
      }
      catch { return state.definition; }
    }
    return state.definition;
  }
  private visibleCommandValues(state: TcState) {
    const definition = this.definitionForValues(state), raw = state.valuesByCommand[state.commandId] ?? {}, identities = state.valueBindingsByCommand[state.commandId] ?? {};
    const fields: Record<string, any>[] = definition?.parameters ?? [], counts = new Map<string, number>();
    for (const field of fields) counts.set(String(field.name ?? ''), (counts.get(String(field.name ?? '')) ?? 0) + 1);
    const values: Record<string, any> = {};
    for (const field of fields) {
      const name = String(field.name ?? ''); if (!name || counts.get(name) !== 1) continue;
      if ((field.input_mode ?? field.inputMode) === 'fixed') { values[name] = field.fixed_value ?? field.fixedValue ?? 0; continue; }
      if (Object.prototype.hasOwnProperty.call(raw, name) && sameInputIdentity(identities[name], fieldInputIdentity(field))) values[name] = raw[name];
      else if (isControlProtocol(definition)) {
        const initial = controlInitial(field);
        if (initial != null) values[name] = controlInputValue(field, initial);
      }
    }
    return values;
  }
  private persistentInputSnapshot(state: TcState) {
    const baseline = state.protocolDraft?.originalCommands.find(command => command.command_id === state.commandId) ?? state.definition;
    if (!baseline) return { values: {} as Record<string, any>, bindings: {} as Record<string, Record<string, string>> };
    const raw = state.valuesByCommand[state.commandId] ?? {}, identities = state.valueBindingsByCommand[state.commandId] ?? {}, fields: Record<string, any>[] = baseline.parameters ?? [], counts = new Map<string, number>(), values: Record<string, any> = {}, bindings: Record<string, Record<string, string>> = {};
    for (const field of fields) counts.set(String(field.name ?? ''), (counts.get(String(field.name ?? '')) ?? 0) + 1);
    for (const field of fields) {
      const name = String(field.name ?? ''), identity = fieldInputIdentity(field);
      // The current selection is derived from a versioned table. Never restore opaque bytes as form input.
      if ((baseline.metadata?.parameter_injection === true && name === '参数注入数据') ||
          (baseline.metadata?.telemetry_replacement === true && name === '遥测替换数据')) continue;
      if (!name || counts.get(name) !== 1 || identity.input_mode === 'fixed' || !Object.prototype.hasOwnProperty.call(raw, name) || !sameInputIdentity(identities[name], identity)) continue;
      values[name] = raw[name]; bindings[name] = identity;
    }
    return { values, bindings };
  }
  private inputWaitsForDefinitionSave(state: TcState) {
    const baseline = state.protocolDraft?.originalCommands.find(command => command.command_id === state.commandId), current = this.definitionForValues(state);
    if (!current) return false;
    const baselineFields: Record<string, any>[] = baseline?.parameters ?? [], currentFields: Record<string, any>[] = current.parameters ?? [], raw = state.valuesByCommand[state.commandId] ?? {}, identities = state.valueBindingsByCommand[state.commandId] ?? {}, counts = new Map<string, number>(), baselineCounts = new Map<string, number>();
    for (const field of currentFields) counts.set(String(field.name ?? ''), (counts.get(String(field.name ?? '')) ?? 0) + 1);
    for (const field of baselineFields) if ((field.input_mode ?? field.inputMode) !== 'fixed') baselineCounts.set(String(field.name ?? ''), (baselineCounts.get(String(field.name ?? '')) ?? 0) + 1);
    return Object.keys(raw).some(name => {
      const matching = currentFields.filter(field => field.name === name && (field.input_mode ?? field.inputMode) !== 'fixed');
      const original = baselineFields.find(field => field.name === name && (field.input_mode ?? field.inputMode) !== 'fixed');
      const identity = identities[name];
      if (matching.length !== 1 || !sameInputIdentity(identity, fieldInputIdentity(matching[0]))) return false;
      return !original || baselineCounts.get(name) !== 1 || !sameInputIdentity(identity, fieldInputIdentity(original));
    });
  }
  private scheduleValues(modelId: string, delay = 350) {
    const state = this.states.get(modelId); if (!state?.protocol || !state.commandId) return;
    const key = this.valueKey(modelId, state.protocol.resourceId, state.commandId);
    if (!this.dirtyValueKeys.has(key)) return;
    if (this.valueWrites.has(key)) { this.queuedInputs.set(key, state); return; }
    const prior = this.valueTimers.get(key); if (prior) clearTimeout(prior);
    const timer = setTimeout(() => { this.valueTimers.delete(key); void this.flushValueKey(key); }, delay);
    this.valueTimers.set(key, timer);
  }
  async flushValues(modelId = this.activeId) {
    const state = this.states.get(modelId); if (!state?.protocol || !state.commandId) return;
    await this.flushValueKey(this.valueKey(modelId, state.protocol.resourceId, state.commandId));
  }
  async flushPendingValues() { await Promise.allSettled([...new Set([...this.dirtyValueKeys, ...this.valueWrites.keys()])].map(key => this.flushValueKey(key))); }
  private async flushValueKey(key: string) {
    const timer = this.valueTimers.get(key); if (timer) clearTimeout(timer); this.valueTimers.delete(key);
    const pending = this.valueWrites.get(key);
    if (pending || !this.dirtyValueKeys.has(key)) return pending;
    const [modelId, protocolResourceId, commandId] = JSON.parse(key) as [string, string, string];
    const state = this.states.get(modelId);
    if (!state || state.protocol?.resourceId !== protocolResourceId || state.commandId !== commandId || !state.definition) return;
    // Blur, navigation and shutdown can overlap. Serialize writes to this one
    // command, folding keystrokes during the request into the latest snapshot.
    this.queuedInputs.set(key, state);
    const drain = async () => {
      try {
        while (this.queuedInputs.has(key)) {
          const next = this.queuedInputs.get(key)!;
          this.queuedInputs.delete(key);
          await this.writeInputs(key, next);
        }
      } finally { this.valueWrites.delete(key); }
    };
    const write = drain();
    this.valueWrites.set(key, write);
    return write;
  }
  private async writeInputs(key: string, state: TcState) {
    const { modelId, commandId } = state, protocolResourceId = state.protocol!.resourceId;
    if (this.inputWaitsForDefinitionSave(state)) return;
    // Only send fields whose name and types still match the on-disk definition.
    // The Host checks these identities too, so an editor draft cannot change the
    // meaning of an input while it is being persisted.
    const snapshot = this.persistentInputSnapshot(state), values = snapshot.values, body = JSON.stringify(snapshot);
    if (this.persistedValueBodies.get(key) === body) { this.dirtyValueKeys.delete(key); return; }
    try {
      const result = await this.api('tc.command.inputs.put', { protocolResourceId, commandId, values, bindings: snapshot.bindings }, modelId);
      this.persistedValueBodies.set(key, body);
      if (this.queuedInputs.has(key)) return;
      this.dirtyValueKeys.delete(key);
      const current = this.states.get(modelId); if (!current || current.protocol?.resourceId !== protocolResourceId) return;
      if (current.valuesByCommand[commandId] !== state.valuesByCommand[commandId]) return;
      const bindings = result.bindings ?? {};
      this.patch({ valueBindingsByCommand: { ...current.valueBindingsByCommand, [commandId]: { ...current.valueBindingsByCommand[commandId], ...bindings } }, error: current.error.startsWith('最近输入') ? '' : current.error }, modelId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.patch({ error: `最近输入保存失败：${message}` }, modelId);
    }
  }
  endReedit() {
    const state = this.getSnapshot();
    this.patch({ reedit: undefined, specialSnapshot: undefined, values: this.visibleCommandValues(state),
      valuesRevision: state.valuesRevision + 1, preview: undefined, previewStale: false });
  }
  async clearValues() {
    if (this.getSnapshot().presetSession) return this.openPreset(this.getSnapshot().commandId);
    if (this.getSnapshot().reedit) return this.endReedit();
    const state = this.getSnapshot(); if (!state.protocol || !state.commandId) return;
    const key = this.valueKey(state.modelId, state.protocol.resourceId, state.commandId), timer = this.valueTimers.get(key); if (timer) clearTimeout(timer); this.valueTimers.delete(key);
    await this.flushValueKey(key);
    if (this.activeId !== state.modelId || this.getSnapshot().protocol?.resourceId !== state.protocol.resourceId ||
        this.getSnapshot().commandId !== state.commandId) return;
    await this.work('清空本指令最近输入', async id => {
      await this.api('tc.command.inputs.clear', { protocolResourceId: state.protocol!.resourceId, commandId: state.commandId }, id);
      this.dirtyValueKeys.delete(key); this.persistedValueBodies.delete(key);
      const current = this.states.get(id)!;
      this.patch({ valuesByCommand: { ...current.valuesByCommand, [current.commandId]: {} }, valueBindingsByCommand: { ...current.valueBindingsByCommand, [current.commandId]: {} }, values: this.visibleCommandValues({ ...current, valuesByCommand: { ...current.valuesByCommand, [current.commandId]: {} }, valueBindingsByCommand: { ...current.valueBindingsByCommand, [current.commandId]: {} } }), valuesRevision: current.valuesRevision + 1, preview: undefined, previewStale: false, notice: isControlProtocol(current.definition) ? '已恢复协议初值。' : '已清空本指令最近输入。' }, id);
    });
  }
  async discardDefinitionChanges(silent = false) {
    const state = this.getSnapshot(); if (!state.protocolDraft || !state.protocol) return;
    const protocolDraft = discardProtocolDraft(state.protocolDraft), definition = protocolDraft.commands.find(command => command.command_id === state.commandId), parameters = definition?.parameters ?? [], count = 200;
    const hadSavedCommand = protocolDraft.originalCommands.some(command => command.command_id === state.commandId);
    const fieldIds = definition ? this.ensureFieldIds(state.modelId, definition.command_id, parameters.length) : [];
    const previousValues = state.valuesByCommand[state.commandId] ?? {}, previousBindings = state.valueBindingsByCommand[state.commandId] ?? {};
    const protocol = { ...state.protocol, categories: protocolDraft.categories, commandCount: protocolDraft.commands.length, version: protocolDraft.baseVersion };
    const valuesByCommand = { ...state.valuesByCommand }, valueBindingsByCommand = { ...state.valueBindingsByCommand };
    if (state.commandId) { delete valuesByCommand[state.commandId]; delete valueBindingsByCommand[state.commandId]; }
    const nextState = { ...state, protocol, protocolDraft, definition, valuesByCommand, valueBindingsByCommand };
    this.patch({ protocol, protocolDraft, definition: definition ? structuredClone(definition) : undefined, fields: definition ? parameters.slice(0, count).map((field: any, index: number) => ({ index, fieldId: fieldIds[index], field })) : [], originalFields: definition ? Object.fromEntries(parameters.slice(0, count).map((field: any, index: number) => [index, field])) : {}, fieldCount: parameters.length, fieldMatchedCount: parameters.length, nextFieldOffset: parameters.length > count ? count : undefined, commandId: definition ? state.commandId : '', values: definition ? this.visibleCommandValues(nextState) : {}, valuesByCommand, valueBindingsByCommand, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: false, preview: undefined, previewStale: false, decoded: undefined, modal: null, error: '', notice: silent ? '' : '已放弃当前协议库中的全部未保存定义修改；最近输入保持不变。' });
    if (definition) {
      try {
        const stored = await this.api('tc.command.inputs.get', { protocolResourceId: state.protocol.resourceId, commandId: state.commandId }, state.modelId);
        const restoredValues = { ...(stored.values ?? {}) }, restoredBindings = { ...(stored.bindings ?? {}) };
        const baselineFields: Record<string, any>[] = definition.parameters ?? [], counts = new Map<string, number>();
        for (const field of baselineFields) counts.set(String(field.name ?? ''), (counts.get(String(field.name ?? '')) ?? 0) + 1);
        for (const field of baselineFields) {
          const name = String(field.name ?? ''), binding = previousBindings[name];
          if ((field.input_mode ?? field.inputMode) === 'fixed' || counts.get(name) !== 1 || !Object.prototype.hasOwnProperty.call(previousValues, name) || !sameInputIdentity(binding, fieldInputIdentity(field))) continue;
          restoredValues[name] = previousValues[name]; restoredBindings[name] = fieldInputIdentity(field);
        }
        const current = this.states.get(state.modelId)!;
        const nextValuesByCommand = { ...current.valuesByCommand, [state.commandId]: restoredValues }, nextBindingsByCommand = { ...current.valueBindingsByCommand, [state.commandId]: restoredBindings }, updatedState = { ...current, valuesByCommand: nextValuesByCommand, valueBindingsByCommand: nextBindingsByCommand };
        this.patch({ valuesByCommand: nextValuesByCommand, valueBindingsByCommand: nextBindingsByCommand, values: this.visibleCommandValues(updatedState), valuesRevision: current.valuesRevision + 1 }, state.modelId);
      } catch (error) { this.patch({ error: `最近输入恢复失败：${error instanceof Error ? error.message : String(error)}` }, state.modelId); }
    } else if (!hadSavedCommand && state.protocol && state.commandId) {
      const key = this.valueKey(state.modelId, state.protocol.resourceId, state.commandId), timer = this.valueTimers.get(key);
      if (timer) clearTimeout(timer); this.valueTimers.delete(key); this.dirtyValueKeys.delete(key); this.persistedValueBodies.delete(key);
    }
    await this.refreshCommands();
    if (definition && state.fieldQuery) await this.searchFields();
    await this.flushValues(state.modelId);
  }
  async request(operation: string, args: Record<string, unknown> = {}, modelId = this.activeId, signal?: AbortSignal,
    stillCurrent?: () => boolean) {
    if (operation === 'confirm_send' || (operation === 'api' && preparesSend(args.method))) {
      const panel = 'vtsuite-telecommand';
      if (modelId !== this.activeId || this.library.isPanelOwner?.(panel) === false)
        throw Error('遥控窗口或型号已变化，请在活动遥控窗口重新核对。');
      if (this.library.checkWindowOwner) {
        const before = this.library.windowContext();
        await this.library.checkWindowOwner(panel, modelId);
        const now = this.library.windowContext();
        if (modelId !== this.activeId || !this.library.isPanelOwner(panel) ||
            now.modelRevision !== before.modelRevision || now.backendInstanceId !== before.backendInstanceId ||
            now.windowId !== before.windowId || now.clientId !== before.clientId)
          throw Error('遥控窗口或型号已变化，请在活动遥控窗口重新核对。');
        // The owner round trip must not invalidate the original row or review checks.
        if (stillCurrent && !stillCurrent()) throw Error('发送指令或审核信息已变化，请重新核对。');
        args = { ...args, windowContext: now };
      }
    }
    const result = await this.call(operation, { ...args, ...(modelId ? { modelId } : {}) }, signal);
    // A conclusive report of uncertainty must not enter lost-reply recovery.
    if (operation === 'confirm_send' && result.status === 'STATE_UNCERTAIN') return result;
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
  async work(label: string, action: (id: string) => Promise<void>, requireModel = true, modelId = this.activeId) {
    const id = modelId; if (!id && requireModel) return this.patch({ error: '请先选择型号。' }); if (id ? this.states.get(id)?.busy : this.getSnapshot().busy) return;
    this.patch({ busy: label, error: '', notice: '' }, id);
    try { await action(id); } catch (error) { const message = error instanceof Error ? error.message : String(error); const stale = ['PROTOCOL_CHANGED', 'RESOURCE_CHANGED', 'FIRMWARE_CHANGED', 'VERSION_CONFLICT', 'INTERFACE_CHANGED', 'MODEL_SCOPE_DENIED', 'OUTSIDE_REGISTERED_SCOPE'].some(code => message.includes(code)); this.patch({ error: message, ...(stale ? { previewStale: true, binHexStale: true, binVerifiedHash: undefined, decoded: undefined } : {}) }, id); }
    finally { this.patch({ busy: '' }, id); }
  }
  refreshStatus() {
    const id = this.activeId;
    if (this.statusFlight?.id === id) return this.statusFlight.promise;
    const promise = this.updateStatus().finally(() => {
      if (this.statusFlight?.promise === promise) this.statusFlight = undefined;
    });
    this.statusFlight = { id, promise };
    return promise;
  }
  private async updateStatus() {
    const previous = this.runtime;
    try { this.runtime = await this.call('status', {}); } catch (error) { this.runtime = { status: 'RUNTIME_UNAVAILABLE', message: String(error) }; }
    if (this.getSnapshot().modal?.kind === 'create-category') {
      // Keep real transitions visible without polling firmware and routes behind a local draft.
      if (previous.status !== this.runtime.status || previous.message !== this.runtime.message ||
          previous.health?.state !== this.runtime.health?.state) this.patch({});
      return;
    }
    this.patch({});
    const id = this.activeId;
    if (!id) { this.patch({ firmwareId: '', firmwareInfo: undefined }, id); return; }
    if (this.runtime.status === 'OK' && !this.getSnapshot().busy) {
      await this.refreshFirmwareStatus(id);
      await this.refreshCommunicationRevision(id);
    }
  }
  async refreshCommunicationRevision(modelId = this.activeId) {
    const state = this.states.get(modelId); if (!state) return;
    const generator = String(state.commandPatch.generator_type ?? state.definition?.generator_type ?? 'normal');
    const memoryWorkspace = state.page === 'generate' && (generator === 'memory_write' || generator === 'memory_dump');
    if (!state.preview && state.modal?.kind !== 'send' && !memoryWorkspace) return;
    try {
      const result = await this.api('tc.interface.list', {}, modelId);
      if (result.status !== 'OK' || !Array.isArray(result.interfaces)) return;
      const endpoint = result.interfaces[0]?.configuration;
      const revision = result.revision ?? endpoint?.revision;
      // A settings update may have overtaken this poll.
      if (this.states.get(modelId)?.communicationRevision !== state.communicationRevision) return;
      if (typeof revision === 'string' && revision) this.invalidateCommunicationPreview(modelId, false, revision);
    } catch { /* A failed check does not change the saved preview; the final Native send gate remains authoritative. */ }
  }
  async refreshFirmwareStatus(modelId = this.activeId) {
    if (!modelId) return;
    const check = Symbol();
    this.firmwareChecks.set(modelId, check);
    try {
      const result = await this.api('tc.firmware.status', {}, modelId);
      const prior = this.states.get(modelId);
      if (!prior || this.firmwareChecks.get(modelId) !== check || result.status !== 'OK') return;
      const firmwareId = result.selected ? result.resourceId : '';
      const changed = firmwareId !== prior.firmwareId || result.version !== prior.firmwareInfo?.version;
      this.patch({ firmwareId, firmwareInfo: result,
        ...(changed ? { symbols: [], firmwareParseRevision: prior.firmwareParseRevision + 1 } : {}) }, modelId);
    } catch {
      // A polling failure does not mean the current firmware was cleared.
    } finally {
      if (this.firmwareChecks.get(modelId) === check) this.firmwareChecks.delete(modelId);
    }
  }
  async selectFirmware(resourceId: string, forceReparse = false, returnModal: TcState['modal'] = null, modelId = this.activeId) {
    if (!resourceId) { this.patch({ error: '请选择当前型号已登记的固件。' }, modelId); return; }
    await this.work(forceReparse ? '重新解析固件' : '选择固件', async id => {
      const result = await this.api('tc.firmware.select', { firmwareResourceId: resourceId, forceReparse }, id);
      if (result.status !== 'OK' || result.resourceId !== resourceId) throw Error('固件切换未完成，请重新选择。');
      // Ignore any status read that started before this selection committed.
      this.firmwareChecks.delete(id);
      const prior = this.states.get(id) ?? initial(id);
      this.patch({ firmwareId: resourceId, firmwareInfo: result, firmwareParseRevision: prior.firmwareParseRevision + 1, symbols: [], modal: returnModal }, id);
      notifyCommandChange(id, 'firmware');
    }, true, modelId);
  }
  async reloadProtocol(discard = false) {
    const state = this.getSnapshot(); if (!state.protocol || state.busy) return;
    if (!discard && (this.hasEditorChanges(state) || state.protocolDraft?.dirty)) return this.patch({ modal: { kind: 'reload-changed' } });
    await this.openProtocol(state.protocol.resourceId, true, state.mode);
    if (state.page === 'catalog' && state.binId && !this.getSnapshot().dirty && !this.getSnapshot().busy) await this.decodeBin();
  }
  private panelModel = '';
  private protocolIntent = 0;
  private resumePending = false;

  // Ownership changes are independent of model changes. An old controller can
  // still contain the protocol that was active before a detached window took over.
  setProtocolPanel(modelId: string) {
    if (modelId === this.panelModel) return;
    if (this.panelModel) void this.flushValues(this.panelModel);
    this.panelModel = modelId;
    this.protocolIntent++;
    this.resumePending = !!modelId;
    if (modelId) return this.synchronizeResources();
  }

  private emptyProtocol(): Partial<TcState> {
    return { protocol: undefined, protocolDraft: undefined, fieldIdsByCommand: {}, valuesByCommand: {},
      valueBindingsByCommand: {}, values: {}, commandId: '', commands: [], commandTotal: 0, commandOffset: undefined,
      commandQuery: '', selectedCommandIds: [], collapsedCategories: [], protocolScroll: 0, definition: undefined,
      fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, fieldQuery: '', dirty: false,
      edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, preview: undefined,
      previewStale: false, externalChange: false, decoded: undefined, reedit: undefined };
  }

  private async rememberProtocol(id: string, resourceId: string) {
    if (!this.library.windowContext || this.activeId !== id) return;
    try {
      await this.request('protocol_selection', { action: 'save', resourceId, windowContext: this.library.windowContext() }, id);
      notifyCommandChange(id, 'protocol');
      if (id === this.panelModel) this.resumePending = false;
    } catch (error) {
      this.patch({ error: '无法保存遥控协议加载记录：' + (error instanceof Error ? error.message : String(error)) }, id);
    }
  }

  private async readProtocolFile(id: string, resourceId: string, action: 'open' | 'import') {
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
    const protocol = { ...result, resourceId, version: protocolDraft.baseVersion, commandCount: commands.length, categories: protocolDraft.categories };
    return { result, commands, protocolDraft, protocol };
  }

  private async resumeProtocol(id: string) {
    const intent = this.protocolIntent;
    const current = () => this.activeId === id && this.panelModel === id && intent === this.protocolIntent &&
      this.library.isPanelOwner('vtsuite-telecommand');
    const free = () => {
      const state = this.getSnapshot();
      return current() && !state.busy && !state.dirty && !state.protocolDraft?.dirty && !state.modal &&
        !state.reedit && !state.presetInputsDirty && !this.hasEditorChanges(state);
    };
    if (!free()) return;
    if (this.runtime.status !== 'OK') await this.refreshStatus();
    if (this.runtime.status !== 'OK' || !free()) return;
    try {
      // Keep the one-shot VTC import independent of the durable UI selection.
      const hasDirectory = this.library.getSnapshot().sources.some(s => s.modelId === id &&
        s.type === 'directory' && s.resourceKind === 'command_library');
      if (hasDirectory) {
        const queued = await this.request('vtc_catalog', { action: 'startup' }, id).catch(error => {
          // A missing BIN directory must not prevent loading an independent protocol file.
          if (current()) this.patch({ error: '指令目录加载失败：' + (error instanceof Error ? error.message : String(error)) }, id);
          return undefined;
        });
        if (!current()) return;
        if (queued?.loaded) {
          this.catalogChanged(id);
          if (queued.protocolId) {
            await this.library.refresh();
            if (!free()) return;
            this.resumePending = false;
            await this.openProtocol(queued.protocolId, false, 'protocol', 'open', 'generate');
            return;
          }
        }
      }
      if (!free()) return;
      const saved = await this.request('protocol_selection', { action: 'read', windowContext: this.library.windowContext() }, id);
      if (!free()) return;
      const previous = this.getSnapshot().protocol?.resourceId;
      if (saved.unavailable || saved.resourceId === '') {
        if (previous) this.patch(this.emptyProtocol(), id);
        if (saved.unavailable) throw new Error('上次加载的协议库已取消登记或位置改变，请重新选择。');
      } else if (saved.resourceId && saved.resourceId !== previous) {
        if (previous) this.patch(this.emptyProtocol(), id);
        const { protocolDraft, protocol } = await this.readProtocolFile(id, saved.resourceId, 'open');
        if (!free()) return;
        this.patch({ protocol, protocolDraft, externalChange: false }, id);
        await this.refreshCommands();
      }
      if (current()) this.resumePending = false;
    } catch (error) {
      if (!current()) return;
      this.resumePending = false;
      this.patch({ error: '恢复遥控协议库失败：' + (error instanceof Error ? error.message : String(error)) }, id);
    }
  }

  async synchronizeResources() {
    const id = this.activeId;
    if (!id || this.getSnapshot().busy || this.syncFlights.has(id)) return;
    this.syncFlights.add(id);
    try {
      if (this.resumePending && this.panelModel === id) {
        await this.resumeProtocol(id);
        if (this.panelModel !== id) return;
      }
      const before = this.getSnapshot();
      if (id !== before.modelId || before.busy || this.library.isPanelOwner?.('vtsuite-telecommand') === false) return;
      const result = await this.request('synchronize', before.protocol ? { protocolResourceId: before.protocol.resourceId } : {}, id);
      let current = this.getSnapshot(); if (current.modelId !== id || current.busy) return;
      const revision = result.revision + ':' + result.sourceRevision;
      const prior = this.resourceRevisions.get(id);
      if (prior !== revision) {
        await this.library.refresh();
        if (this.activeId !== id) return;
        if (prior !== undefined) this.catalogChanged(id);
        this.resourceRevisions.set(id, revision);
        await this.refreshBins(0, true);
      }
      current = this.getSnapshot(); if (current.modelId !== id || current.busy) return;
      const expected = current.protocol?.file ? `${current.protocol.file.size}:${Date.parse(current.protocol.file.modifiedAt)}` : undefined;
      if (current.protocol && before.protocol?.resourceId === current.protocol.resourceId && result.protocolStamp && result.protocolStamp !== expected) {
        if (this.hasEditorChanges(current) || current.protocolDraft?.dirty || current.modal) { if (!current.externalChange) this.patch({ externalChange: true, previewStale: !!current.preview }); }
        else await this.reloadProtocol();
      }
    } catch (error) { this.patch({ error: String(error) }, id); }
    finally { this.syncFlights.delete(id); }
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
  async openProtocol(resourceId: string, discard = false, returnMode: 'protocol' | 'bin' = 'protocol', action: 'open' | 'import' = 'open', pageOverride?: 'edit' | 'generate') {
    this.protocolIntent++;
    const beforeOpen = this.getSnapshot(), sameResource = beforeOpen.protocol?.resourceId === resourceId;
    if (beforeOpen.dirty && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'open', resourceId, returnMode, action, page: pageOverride } } });
    if (beforeOpen.protocol && beforeOpen.commandId) await this.flushValues(beforeOpen.modelId);
    if (this.activeId !== beforeOpen.modelId) return;
    await this.work(action === 'import' ? '导入遥控协议' : '打开协议库', async id => {
      const { result, commands, protocolDraft, protocol } = await this.readProtocolFile(id, resourceId, action);
      const live = this.states.get(id) ?? beforeOpen, commandIds = new Set(commands.map(command => command.command_id)), categoryNames = new Set(protocolDraft.categories);
      const restoreCommand = sameResource && commandIds.has(beforeOpen.commandId) ? beforeOpen.commandId : '';
      const selectedCommandIds = sameResource ? beforeOpen.selectedCommandIds.filter(commandId => commandIds.has(commandId)) : [];
      const collapsedCategories = sameResource ? beforeOpen.collapsedCategories.filter(category => categoryNames.has(category)) : [];
      const inspection = returnMode === 'bin' && beforeOpen.modal?.kind === 'inspection' ? beforeOpen.modal : null;
      const selectedPage = inspection ? 'catalog' : pageOverride ?? (sameResource ? beforeOpen.page : 'generate');
      this.patch({ externalChange: false, protocol, protocolDraft, fieldIdsByCommand: sameResource ? live.fieldIdsByCommand : {}, decoded: undefined, commandId: '', definition: undefined, fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, values: {}, valuesByCommand: sameResource ? live.valuesByCommand : {}, valueBindingsByCommand: sameResource ? live.valueBindingsByCommand : {}, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: false, preview: undefined, previewStale: false, commandQuery: sameResource ? beforeOpen.commandQuery : '', collapsedCategories, selectedCommandIds, protocolScroll: sameResource ? beforeOpen.protocolScroll : 0, page: selectedPage, protocolTab: selectedPage === 'edit' ? 'edit' : 'generate', binTab: sameResource ? beforeOpen.binTab : 'info', modal: inspection, notice: result.warnings?.length ? `协议已打开，${result.warnings.length} 条导入警告可在协议信息中查看。` : `已打开协议库，包含 ${commands.length} 条指令。` }, id);
      if (returnMode === 'protocol') this.patch({ mode: 'protocol' }, id);
      await this.rememberProtocol(id, resourceId);
      if (this.activeId !== id) return;
      await this.refreshCommands();
      if (restoreCommand) {
        const page = beforeOpen.page;
        await this.selectCommand(restoreCommand, true, page === 'edit' || page === 'generate' ? page : undefined);
        if (page === 'catalog' || page === 'split' || page === 'scenes') this.patch({ page, mode: 'bin' }, id);
      }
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
    this.protocolIntent++;
    if (this.getSnapshot().dirty && !discard) return this.patch({ modal: { kind: 'unsaved', next: { type: 'close' } } });
    const closingModel = this.activeId;
    await this.flushValues(closingModel);
    if (closingModel !== this.activeId) return;
    await this.work('关闭协议', async id => {
      const state = this.states.get(id)!;
      if (state.protocol) await this.api('tc.protocol.close', { protocolResourceId: state.protocol.resourceId }, id);
      this.patch({ ...this.emptyProtocol(), modal: null }, id);
      await this.rememberProtocol(id, '');
    });
  }
  // Presets use the definition's values, independent of recent inputs and queued copies.
  openPreset(commandId: string) {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft || !state.protocol || state.externalChange) return this.patch({ error: '请重新加载协议库。' });
    if (this.hasEditorChanges(state)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'preset', commandId } } });
    if (draft.dirty) return this.patch({ error: '请先保存协议库，再打开预设。' });
    const definition = presetCommands(draft.commands).find(c => c.command_id === commandId);
    if (!definition) return this.patch({ error: '预设已移除，请重新选择。' });
    const fields = definition.parameters as Record<string, any>[];
    const fieldIds = this.ensureFieldIds(state.modelId, commandId, fields.length);
    const values = this.visibleCommandValues({ ...state, commandId, definition, valuesByCommand: {}, valueBindingsByCommand: {} });
    this.patch({
      commandId, definition: structuredClone(definition), selectedCommandIds: [commandId], fieldQuery: '', highlightedField: undefined,
      fields: fields.slice(0, 200).map((field, index) => ({ index, fieldId: fieldIds[index], field })),
      originalFields: Object.fromEntries(fields.slice(0, 200).map((field, i) => [i, field])),
      fieldCount: fields.length, fieldMatchedCount: fields.length, nextFieldOffset: fields.length > 200 ? 200 : undefined,
      mode: 'protocol', page: 'generate', protocolTab: 'generate', reedit: undefined, specialSnapshot: undefined,
      preview: undefined, previewStale: false, error: '', values, valuesRevision: state.valuesRevision + 1, presetSession: true, presetInputsDirty: false,
    });
  }
  async selectCommand(commandId: string, reset = true, navigate?: 'edit' | 'generate') {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol) return;
    if (reset && state.commandId === commandId && state.definition && !state.presetSession) {
      if (navigate === 'generate') {
        const go = () => this.patch({ page: navigate, protocolTab: navigate }, id);
        if (state.page === 'edit' && state.dirty && this.library.navigateFrom)
          this.library.navigateFrom('vtsuite-telecommand', go);
        else go();
      } else if (navigate) this.patch({ page: navigate, protocolTab: navigate });
      return;
    }
    if (reset && state.commandId && commandId !== state.commandId) await this.flushValues(id);
    if (this.activeId !== id || this.getSnapshot().protocol?.resourceId !== state.protocol.resourceId) return;
    if (this.hasEditorChanges(state) && reset && commandId !== state.commandId) return this.patch({ modal: { kind: 'unsaved', next: { type: 'command', commandId, page: navigate } } });
    if (reset) this.patch({ commandId, presetSession: false, presetInputsDirty: false, definition: undefined, fields: [], originalFields: {}, fieldCount: 0, fieldMatchedCount: 0, fieldQuery: '', values: {}, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: state.protocolDraft?.dirty ?? false, preview: undefined, previewStale: false }, id);
    try {
      const local = this.getSnapshot().protocolDraft?.commands.find(c => c.command_id === commandId);
      if (local) {
        const params = local.parameters ?? [], count = 200;
        const fieldIds = this.ensureFieldIds(id, commandId, params.length);
        const draft = this.getSnapshot().protocolDraft!;
        const savedDefinition = draft.originalCommands.some(command => command.command_id === commandId) && !draft.changed.has(commandId);
        let persisted: Record<string, any> = {}, bindings: Record<string, Record<string, string>> = {};
        if (savedDefinition) {
          try {
            const writing = this.valueWrites.get(this.valueKey(id, state.protocol.resourceId, commandId));
            if (writing) await writing;
            const result = await this.api('tc.command.inputs.get', { protocolResourceId: state.protocol.resourceId, commandId }, id);
            persisted = result.values ?? {}; bindings = result.bindings ?? {};
          } catch (error) { this.patch({ error: `最近输入读取失败：${error instanceof Error ? error.message : String(error)}` }, id); }
        }
        const current = this.states.get(id); if (!current || current.presetSession || current.commandId !== commandId || current.protocol?.resourceId !== state.protocol.resourceId) return;
        const valuesByCommand = { ...current.valuesByCommand, [commandId]: { ...current.valuesByCommand[commandId], ...persisted } };
        const valueBindingsByCommand = { ...current.valueBindingsByCommand, [commandId]: { ...current.valueBindingsByCommand[commandId], ...bindings } };
        const nextState = { ...current, definition: structuredClone(local), valuesByCommand, valueBindingsByCommand };
        this.patch({ definition: structuredClone(local), fields: params.slice(0, count).map((field: any, index: number) => ({ index, fieldId: fieldIds[index], field })), originalFields: Object.fromEntries(params.slice(0, count).map((field: any, index: number) => [index, field])), fieldCount: params.length, fieldMatchedCount: params.length, nextFieldOffset: params.length > count ? count : undefined, values: this.visibleCommandValues(nextState), valuesByCommand, valueBindingsByCommand, valuesRevision: current.valuesRevision + 1, ...(navigate ? { page: navigate, protocolTab: navigate } : {}) }, id);
        return;
      }
      const result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId, fieldLimit: 200 }, id);
      const current = this.states.get(id); if (!current || current.commandId !== commandId || current.protocol?.resourceId !== state.protocol.resourceId) return;
      const fieldIds = this.ensureFieldIds(id, commandId, result.fieldCount);
      let persisted: Record<string, any> = {}, bindings: Record<string, Record<string, string>> = {};
      try {
        const recent = await this.api('tc.command.inputs.get', { protocolResourceId: state.protocol.resourceId, commandId }, id);
        persisted = recent.values ?? {}; bindings = recent.bindings ?? {};
      } catch (error) { this.patch({ error: `最近输入读取失败：${error instanceof Error ? error.message : String(error)}` }, id); }
      const latest = this.states.get(id); if (!latest || latest.commandId !== commandId || latest.protocol?.resourceId !== state.protocol.resourceId) return;
      const valuesByCommand = { ...latest.valuesByCommand, [commandId]: { ...latest.valuesByCommand[commandId], ...persisted } };
      const valueBindingsByCommand = { ...latest.valueBindingsByCommand, [commandId]: { ...latest.valueBindingsByCommand[commandId], ...bindings } };
      const nextState = { ...latest, definition: result.definition, valuesByCommand, valueBindingsByCommand };
      this.patch({ definition: result.definition, fields: result.definition.parameters.map((field: any, index: number) => { const fieldIndex = result.fieldIndices?.[index] ?? index; return { index: fieldIndex, fieldId: fieldIds[fieldIndex], field }; }), originalFields: Object.fromEntries(result.definition.parameters.map((field: any, i: number) => [result.fieldIndices?.[i] ?? i, field])), fieldCount: result.fieldCount, fieldMatchedCount: result.matchedFieldCount, nextFieldOffset: result.nextFieldOffset ?? undefined, values: this.visibleCommandValues(nextState), valuesByCommand, valueBindingsByCommand, valuesRevision: latest.valuesRevision + 1, ...(navigate ? { page: navigate, protocolTab: navigate } : {}) }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async loadFields() {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol || state.nextFieldOffset === undefined) return;
    try {
      const local = state.protocolDraft?.commands.find(c => c.command_id === state.commandId);
      if (local) {
        const all = state.commandPatch.parameters ?? local.parameters ?? [], matchesField = createSearchMatcher(state.fieldQuery);
        const matches = all.map((field: any, index: number) => ({ field, index })).filter(({ field, index }: any) => matchesField([field.name, field.remark, field.unit, index + 1]));
        const offset = state.nextFieldOffset, page = matches.slice(offset, offset + 200);
        const fieldIds = this.ensureFieldIds(id, state.commandId, all.length);
        const rows: FieldRow[] = page.map(({ field, index }: Pick<FieldRow, 'field' | 'index'>) => ({ index, fieldId: fieldIds[index], field }));
        this.patch({ fields: [...state.fields, ...rows],
          originalFields: { ...state.originalFields, ...Object.fromEntries(rows.map(row => [row.index, row.field])) },
          nextFieldOffset: offset + 200 < matches.length ? offset + 200 : undefined }, id);
        return;
      }
      const offset = state.nextFieldOffset, result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId: state.commandId, fieldOffset: offset, fieldLimit: 200, fieldQuery: state.fieldQuery }, id), current = this.states.get(id)!;
      if (current.commandId !== state.commandId || current.protocol?.resourceId !== state.protocol.resourceId ||
          current.fieldQuery !== state.fieldQuery || current.nextFieldOffset !== offset) return;
      const fieldIds = this.ensureFieldIds(id, state.commandId, current.fieldCount);
      this.patch({ fields: [...current.fields, ...result.definition.parameters.map((field: any, i: number) => { const fieldIndex = result.fieldIndices?.[i] ?? offset + i; return { index: fieldIndex, fieldId: fieldIds[fieldIndex], field }; })], originalFields: { ...current.originalFields, ...Object.fromEntries(result.definition.parameters.map((field: any, i: number) => [result.fieldIndices?.[i] ?? offset + i, field])) }, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values } }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async searchFields() {
    const state = this.getSnapshot(), id = state.modelId; if (!state.protocol || !state.commandId) return;
    const local = state.protocolDraft?.commands.find(c => c.command_id === state.commandId);
    if (local) {
      const all = state.commandPatch.parameters ?? local.parameters ?? [], matchesField = createSearchMatcher(state.fieldQuery);
      const matches = all.map((field: any, index: number) => ({ field, index })).filter(({ field, index }: any) => matchesField([field.name, field.remark, field.unit, index + 1]));
      const fieldIds = this.ensureFieldIds(id, state.commandId, all.length);
      this.patch({ fields: matches.slice(0, 200).map(({ field, index }: any) => ({ index, fieldId: fieldIds[index], field })), originalFields: Object.fromEntries(all.map((field: any, index: number) => [index, field])), fieldMatchedCount: matches.length, fieldCount: all.length, nextFieldOffset: matches.length > 200 ? 200 : undefined }, id);
      return;
    }
    try {
      const result = await this.api('tc.command.describe', { protocolResourceId: state.protocol.resourceId, commandId: state.commandId, fieldQuery: state.fieldQuery, fieldLimit: 200 }, id), current = this.states.get(id)!;
      if (current.commandId !== state.commandId || current.protocol?.resourceId !== state.protocol.resourceId || current.fieldQuery !== state.fieldQuery) return;
      const fieldIds = this.ensureFieldIds(id, state.commandId, current.fieldCount);
      const rows = result.definition.parameters.map((field: any, i: number) => { const index = result.fieldIndices[i]; return { index, fieldId: fieldIds[index], field }; });
      this.patch({ fields: rows, originalFields: { ...current.originalFields, ...Object.fromEntries(rows.map((row: FieldRow) => [row.index, row.field])) }, fieldMatchedCount: result.matchedFieldCount, nextFieldOffset: result.nextFieldOffset ?? undefined, values: { ...result.initialValues, ...current.values } }, id);
    } catch (error) { this.patch({ error: String(error) }, id); }
  }
  async createCommand(definition: CommandDefinition) {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft) return this.patch({ error: '请先打开一个协议库。' });
    if (this.hasEditorChanges(state)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'create-command', definition } } });
    try {
      if (isZlqCommand(definition)) {
        definition = structuredClone(definition);
        for (const role of serviceRoles) {
          const field = definition.parameters?.find((entry: Record<string, any>) => entry.packet_role === role);
          if (!field || field.metadata?.header_options_configured) continue;
          const configured = draft.commands.filter(isZlqCommand)
            .map(command => command.parameters?.find((entry: Record<string, any>) => entry.packet_role === role))
            .find(entry => entry?.metadata?.header_options_configured);
          if (configured) Object.assign(field, lookupPatch(field, headerOptions(configured)));
          else field.input_options = headerOptions(field, draft.commands);
        }
      }
      this.activateAddedCommand(state, addCommand(draft, definition));
    } catch (error) { this.patch({ error: String(error) }); }
  }
  async cloneCommand(commandId: string, newCommandId: string, newName: string, ids?: ControlDraft) {
    const state = this.getSnapshot(), draft = state.protocolDraft;
    if (!draft) return this.patch({ error: '请先打开一个协议库。' });
    if (this.hasEditorChanges(state)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'clone-command', commandId, newCommandId, newName, ids } } });
    try {
      this.activateAddedCommand(state, cloneCommand(draft, commandId, newCommandId, newName, ids));
    } catch (error) { this.patch({ error: String(error) }); }
  }
  private activateAddedCommand(state: TcState, protocolDraft: ProtocolDraft) {
    // addCommand normalizes the ID and category. Every editor key must use the stored definition.
    const definition = protocolDraft.commands.at(-1)!;
    const commandId = definition.command_id, parameters = definition.parameters ?? [];
    const fieldIds = this.ensureFieldIds(state.modelId, commandId, parameters.length);
    const page = parameters.slice(0, 200);
    const valuesByCommand = { ...state.valuesByCommand, [commandId]: {} };
    const valueBindingsByCommand = { ...state.valueBindingsByCommand, [commandId]: {} };
    const values = this.visibleCommandValues({ ...state, protocolDraft, commandId, definition, valuesByCommand, valueBindingsByCommand });
    this.patch({
      protocolDraft, dirty: true, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK',
        commandCount: protocolDraft.commands.length, categories: protocolDraft.categories },
      commandId, selectedCommandIds: [commandId], definition: structuredClone(definition),
      fields: page.map((field: Record<string, any>, index: number) => ({ index, fieldId: fieldIds[index], field })),
      originalFields: Object.fromEntries(page.map((field: Record<string, any>, index: number) => [index, field])),
      fieldCount: parameters.length, fieldMatchedCount: parameters.length, nextFieldOffset: parameters.length > 200 ? 200 : undefined,
      fieldQuery: '', highlightedField: undefined, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {},
      values, valuesByCommand, valueBindingsByCommand, valuesRevision: state.valuesRevision + 1,
      preview: undefined, previewStale: false, specialSnapshot: undefined, reedit: undefined,
      page: 'edit', mode: 'protocol', protocolTab: 'edit', modal: null, error: '', notice: '协议已加入当前协议库草稿。',
    });
    void this.refreshCommands();
  }
  private applyDraftOperation(state: TcState, protocolDraft: ProtocolDraft, notice: string, requestedSelectionId?: string) {
    const editedId = String(state.commandPatch.command_id ?? state.commandId), selectionId = requestedSelectionId ?? (protocolDraft.commands.some(command => command.command_id === editedId) ? editedId : state.commandId);
    const definition = protocolDraft.commands.find(command => command.command_id === selectionId);
    const fieldIdsByCommand = { ...state.fieldIdsByCommand };
    if (state.commandId && editedId !== state.commandId && fieldIdsByCommand[state.commandId]) { fieldIdsByCommand[editedId] = fieldIdsByCommand[state.commandId]; delete fieldIdsByCommand[state.commandId]; }
    const fieldIds = definition ? this.ensureFieldIds(state.modelId, selectionId, definition.parameters?.length ?? 0) : [];
    for (const command of protocolDraft.commands) if (!state.fieldIdsByCommand[command.command_id]) this.ensureFieldIds(state.modelId, command.command_id, command.parameters?.length ?? 0);
    const current = { ...state, protocolDraft, commandId: definition ? selectionId : '', definition, commandPatch: {}, edits: {}, removed: [], added: [], addedFieldIds: [], dirty: protocolDraft.dirty };
    const values = definition ? this.visibleCommandValues(current) : {};
    this.patch({ protocolDraft, dirty: protocolDraft.dirty, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', commandCount: protocolDraft.commands.length, categories: protocolDraft.categories }, commandId: definition ? selectionId : '', definition: definition ? structuredClone(definition) : undefined, fields: definition ? (definition.parameters ?? []).slice(0, 200).map((field: any, index: number) => ({ index, fieldId: fieldIds[index], field })) : [], originalFields: definition ? Object.fromEntries((definition.parameters ?? []).slice(0, 200).map((field: any, index: number) => [index, field])) : {}, fieldCount: definition?.parameters?.length ?? 0, fieldMatchedCount: definition?.parameters?.length ?? 0, nextFieldOffset: definition && (definition.parameters?.length ?? 0) > 200 ? 200 : undefined, fieldIdsByCommand, values, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, preview: undefined, previewStale: false, modal: null, error: '', notice });
    void this.refreshCommands();
  }
  stageCopyCommands(commandIds: string[], targetCategory?: string) {
    const state = this.getSnapshot(); if (state.busy) return this.patch({ error: '请等待当前操作完成后再修改协议草稿。' }); if (!state.protocolDraft) return this.patch({ error: '请先打开协议库。' });
    try {
      let draft = this.draftWithEditor(state); const editedId = String(state.commandPatch.command_id ?? state.commandId);
      const selected = [...new Set(commandIds)], used = new Set(draft.commands.map(command => command.command_id.toLocaleLowerCase()));
      if (!selected.length) throw new Error('请选择至少一条指令。');
      for (const commandId of selected) {
        const sourceId = commandId === state.commandId ? editedId : commandId;
        const source = draft.commands.find(command => command.command_id === sourceId); if (!source) throw new Error(`找不到指令 ${sourceId}。`);
        let newId = `${commandId}_COPY`, suffix = 2;
        while (used.has(newId.toLocaleLowerCase())) { newId = `${commandId}_COPY_${suffix++}`; }
        used.add(newId.toLocaleLowerCase());
        const cloned = structuredClone(source); cloned.command_id = newId; cloned.name = `${source.name} 副本`; cloned.category = targetCategory?.trim() || source.category || '未分类';
        draft = addCommand(draft, cloned);
        if (source.category !== cloned.category) draft = moveCommands(draft, [newId], cloned.category);
        this.ensureFieldIds(state.modelId, newId, cloned.parameters?.length ?? 0);
      }
      this.applyDraftOperation(state, draft, `已将 ${selected.length} 条指令复制到当前协议库草稿。`);
    } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }); }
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
  stageCategoryRemove(category: string) { const s = this.getSnapshot(); if (!s.protocolDraft) return; if (this.hasEditorChanges(s)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'remove-category', category } } }); try { const protocolDraft = removeCategory(s.protocolDraft, category); this.patch({ protocolDraft, dirty: true, protocol: { ...s.protocol!, status: s.protocol?.status ?? 'OK', categories: protocolDraft.categories }, notice: '分类已从草稿移除，原指令移入“未分类”。保存协议库后写入文件。' }); void this.refreshCommands(); } catch (error) { this.patch({ error: String(error) }); } }
  stageMoveCommands(commandIds: string[], category: string) {
    const state = this.getSnapshot(); if (state.busy) return this.patch({ error: '请等待当前操作完成后再修改协议草稿。' }); if (!state.protocolDraft) return;
    try {
      const draft = this.draftWithEditor(state), editedId = String(state.commandPatch.command_id ?? state.commandId), ids = commandIds.map(id => id === state.commandId ? editedId : id);
      const protocolDraft = moveCommands(draft, ids, category);
      this.applyDraftOperation(state, protocolDraft, `已将 ${ids.length} 条指令移入“${category.trim()}”草稿。`);
    } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }); }
  }
  stageCopyCategory(category: string, targetParentCategory?: string) {
    const state = this.getSnapshot(); if (state.busy) return this.patch({ error: '请等待当前操作完成后再修改协议草稿。' }); if (!state.protocolDraft) return;
    try {
      const sourceCategory = category.trim(), draft = this.draftWithEditor(state);
      if (!draft.categories.includes(sourceCategory)) throw new Error(`找不到分类 ${sourceCategory}。`);
      const sourceParent = sourceCategory.includes('/') ? sourceCategory.slice(0, sourceCategory.lastIndexOf('/')) : '';
      const parent = (targetParentCategory?.trim() ?? sourceParent).replace(/\/+$/, ''), leaf = sourceCategory.slice(sourceCategory.lastIndexOf('/') + 1);
      if (parent && !draft.categories.includes(parent)) throw new Error(`找不到目标父分类 ${parent}。`);
      let newRoot = [parent, `${leaf}_副本`].filter(Boolean).join('/'), n = 2;
      while (draft.categories.some(path => path.toLocaleLowerCase() === newRoot.toLocaleLowerCase() || path.toLocaleLowerCase().startsWith(`${newRoot}/`.toLocaleLowerCase()))) newRoot = [parent, `${leaf}_副本_${n++}`].filter(Boolean).join('/');
      const sourcePaths = draft.categories.filter(path => path === sourceCategory || path.startsWith(`${sourceCategory}/`));
      const mappedPath = (path: string) => `${newRoot}${path.slice(sourceCategory.length)}`;
      let protocolDraft = { ...structuredClone(draft), categories: [...draft.categories], changed: new Set(draft.changed), removed: new Set(draft.removed) };
      for (const sourcePath of sourcePaths) { const copyPath = mappedPath(sourcePath); if (!protocolDraft.categories.some(path => path.toLocaleLowerCase() === copyPath.toLocaleLowerCase())) protocolDraft.categories.push(copyPath); }
      const selected = draft.commands.filter(command => command.category === sourceCategory || String(command.category ?? '').startsWith(`${sourceCategory}/`));
      const used = new Set(protocolDraft.commands.map(command => command.command_id.toLocaleLowerCase()));
      for (const source of selected) {
        let newId = `${source.command_id}_COPY`, suffixIndex = 2; while (used.has(newId.toLocaleLowerCase())) newId = `${source.command_id}_COPY_${suffixIndex++}`;
        used.add(newId.toLocaleLowerCase()); const clone = structuredClone(source); clone.command_id = newId; clone.name = `${source.name} 副本`; clone.category = mappedPath(source.category || sourceCategory);
        protocolDraft = addCommand(protocolDraft, clone); this.ensureFieldIds(state.modelId, newId, clone.parameters?.length ?? 0);
      }
      protocolDraft.dirty = true;
      this.applyDraftOperation(state, protocolDraft, `已复制分类“${sourceCategory}”及其子分类到“${newRoot}”草稿。`);
    } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }); }
  }
  stageMoveCategory(category: string, targetParentCategory?: string) {
    const state = this.getSnapshot(); if (state.busy) return this.patch({ error: '请等待当前操作完成后再修改协议草稿。' }); if (!state.protocolDraft) return;
    try {
      const sourceCategory = category.trim(), draft = this.draftWithEditor(state);
      if (!draft.categories.includes(sourceCategory)) throw new Error(`找不到分类 ${sourceCategory}。`);
      const sourceParent = sourceCategory.includes('/') ? sourceCategory.slice(0, sourceCategory.lastIndexOf('/')) : '', parent = (targetParentCategory?.trim() ?? sourceParent).replace(/\/+$/, ''), leaf = sourceCategory.slice(sourceCategory.lastIndexOf('/') + 1);
      if (parent && !draft.categories.includes(parent)) throw new Error(`找不到目标父分类 ${parent}。`);
      const newRoot = [parent, leaf].filter(Boolean).join('/');
      if (!newRoot) throw new Error('目标分类名称不能为空。');
      if (newRoot === sourceCategory) return;
      if (newRoot.startsWith(`${sourceCategory}/`)) throw new Error('不能将分类移动到自己的子分类中。');
      const movingPaths = draft.categories.filter(path => path === sourceCategory || path.startsWith(`${sourceCategory}/`));
      const mappedPath = (path: string) => `${newRoot}${path.slice(sourceCategory.length)}`;
      const mapped = new Set(movingPaths.map(mappedPath));
      const conflict = draft.categories.find(path => !movingPaths.includes(path) && [...mapped].some(next => next.toLocaleLowerCase() === path.toLocaleLowerCase()));
      if (conflict) throw new Error(`目标已存在分类“${conflict}”。`);
      const next = structuredClone(draft), categoryMap = new Map(movingPaths.map(path => [path, mappedPath(path)]));
      next.categories = [...new Set(draft.categories.map(path => categoryMap.get(path) ?? path))];
      next.commands = draft.commands.map(command => {
        const old = String(command.category ?? ''), moved = categoryMap.get(old);
        if (!moved) return command;
        next.changed.add(command.command_id); return { ...structuredClone(command), category: moved };
      });
      next.dirty = true;
      this.applyDraftOperation(state, next, `已将分类“${sourceCategory}”移动到“${newRoot}”草稿。`);
    } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }); }
  }
  stageCategoryRename(from: string, to: string) { const s = this.getSnapshot(); if (!s.protocolDraft) return; if (this.hasEditorChanges(s)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'rename-category', from, to } } }); try { const protocolDraft = renameCategory(s.protocolDraft, from, to); this.patch({ protocolDraft, dirty: true, protocol: { ...s.protocol!, status: s.protocol?.status ?? 'OK', categories: protocolDraft.categories }, notice: `分类已改为“${to}”，保存协议库后写入文件。` }); void this.refreshCommands(); } catch (error) { this.patch({ error: String(error) }); } }
  stageNewCategory(category: string) {
    const s = this.getSnapshot();
    if (!s.protocolDraft) return;
    if (this.hasEditorChanges(s)) return this.patch({ modal: { kind: 'unsaved', next: { type: 'create-category', category } } });
    try {
      const name = category.trim();
      const protocolDraft = addCategory(s.protocolDraft, name);
      this.patch({
        protocolDraft, dirty: true, commandQuery: '', revealCategory: name, modal: null, error: '',
        collapsedCategories: s.collapsedCategories.filter(path => path !== name && !name.startsWith(path + '/') && path !== 'template:' + name),
        protocol: { ...s.protocol!, status: s.protocol?.status ?? 'OK', categories: protocolDraft.categories },
        notice: `已创建分类“${name}”，保存协议库后写入文件。`,
      });
    } catch (error) { this.patch({ error: String(error) }); }
  }
  setValue(name: string, value: any) {
    const editing = this.getSnapshot();
    // Re-edit is a transient copy. Keep both the queue and recent inputs intact.
    if (editing.reedit || editing.presetSession) {
      this.patch({ presetInputsDirty: !!editing.presetSession, values: { ...editing.values, [name]: value }, valuesRevision: editing.valuesRevision + 1, previewStale: !!editing.preview });
      return;
    }
    const state = this.getSnapshot(), definition = this.definitionForValues(state), fields: Record<string, any>[] = definition?.parameters ?? [];
    const matches = fields.filter(field => field.name === name && (field.input_mode ?? field.inputMode) !== 'fixed');
    if (matches.length !== 1) { this.patch({ error: `${matches.length ? '参数名称重复' : '当前指令中不存在参数'}：${name}` }); return; }
    const key = this.valueKey(state.modelId, state.protocol?.resourceId ?? '', state.commandId), raw = { ...(state.valuesByCommand[state.commandId] ?? {}), [name]: value }, bindings = { ...(state.valueBindingsByCommand[state.commandId] ?? {}), [name]: fieldInputIdentity(matches[0]) };
    const valuesByCommand = { ...state.valuesByCommand, [state.commandId]: raw }, valueBindingsByCommand = { ...state.valueBindingsByCommand, [state.commandId]: bindings }, nextState = { ...state, valuesByCommand, valueBindingsByCommand };
    this.dirtyValueKeys.add(key);
    this.patch({ valuesByCommand, valueBindingsByCommand, values: this.visibleCommandValues(nextState), valuesRevision: state.valuesRevision + 1, previewStale: !!state.preview, error: state.error.startsWith('最近输入') ? '' : state.error });
    this.scheduleValues(state.modelId);
  }
  async copy(value: string) {
    try { if (!navigator.clipboard?.writeText) throw new Error('当前页面不允许访问剪贴板。'); await navigator.clipboard.writeText(value); this.patch({ notice: '已复制到剪贴板。' }); }
    catch { this.patch({ error: '无法访问剪贴板，请手动选择并复制。' }); }
  }
  editField(index: number, patch: Record<string, any>, remove: readonly string[] = []) {
    const state = this.getSnapshot(), before = index >= state.fieldCount ? state.added[index - state.fieldCount] : state.edits[index] ?? state.fields.find(field => field.index === index)?.field ?? state.commandPatch.parameters?.[index] ?? state.definition?.parameters?.[index];
    const field = { ...before, ...patch };
    for (const key of remove) delete field[key];
    if (remove.includes('definition_default') && field.metadata) {
      field.metadata = { ...field.metadata };
      delete field.metadata.definition_default;
    }
    if (index >= state.fieldCount) {
      const offset = index - state.fieldCount, added = [...state.added], addedFieldIds = [...state.addedFieldIds]; added[offset] = field; if (!addedFieldIds[offset]) addedFieldIds[offset] = crypto.randomUUID(); this.patch({ added, addedFieldIds, dirty: true, previewStale: !!state.preview });
    } else this.patch({ edits: { ...state.edits, [index]: field }, dirty: true, previewStale: !!state.preview });
    if (before && ['name', 'input_type', 'input_mode', 'output_type', 'type', 'data_type', 'byte_order', 'byteOrder'].some(key => key in patch)) this.patch({ values: this.visibleCommandValues(this.getSnapshot()) });
  }
  removeField(index: number) { const s = this.getSnapshot(); if (index >= s.fieldCount) { const offset = index - s.fieldCount; this.patch({ added: s.added.filter((_, i) => i !== offset), addedFieldIds: s.addedFieldIds.filter((_, i) => i !== offset), dirty: true, previewStale: !!s.preview }); } else this.patch({ removed: [...new Set([...s.removed, index])], dirty: true, previewStale: !!s.preview }); this.patch({ values: this.visibleCommandValues(this.getSnapshot()) }); }
  currentField(row: FieldRow) { const s = this.getSnapshot(); return row.index >= s.fieldCount ? s.added[row.index - s.fieldCount] : s.edits[row.index] ?? row.field; }
  private draftWithEditor(state: TcState) {
    let draft = structuredClone(state.protocolDraft!);
    const selectedId = state.commandId;
    if (!this.hasEditorChanges(state) || !state.definition || !selectedId) return draft;
    const source = draft.commands.find(command => command.command_id === selectedId);
    if (!source) throw new Error('当前指令已从协议库草稿移除。');
    const definition: CommandDefinition = { ...structuredClone(source), ...state.commandPatch };
    const ids = controlDraft(state.commandPatch.metadata?.sunwise_control);
    if (ids) definition.metadata = withControlIds(definition.metadata, ids);
    // Native reads compiled_format before the editable format mirror.
    if (state.commandPatch.format && definition.command_packet_template) {
      definition.command_packet_template = { ...definition.command_packet_template, compiled_format: structuredClone(definition.format) };
    }
    const nextId = String(state.commandPatch.command_id ?? selectedId).trim();
    if (!nextId) throw new Error('指令 ID 不能为空。');
    if (nextId.toLocaleLowerCase() !== selectedId.toLocaleLowerCase() && draft.commands.some(command => command.command_id.toLocaleLowerCase() === nextId.toLocaleLowerCase())) throw new Error('指令 ID 已在当前协议库中使用。');
    definition.command_id = nextId;
    const parameters: Record<string, any>[] = [...(definition.parameters ?? [])];
    const updates = Object.entries(state.edits).map(([index, patch]) => ({ action: 'update', index: Number(index), patch }));
    for (const change of updates) {
      if (state.removed.includes(change.index)) continue;
      const field = { ...(parameters[change.index] ?? {}) };
      for (const key of Object.keys(state.originalFields[change.index] ?? {})) if (!(key in change.patch)) { delete field[key]; if (key === 'definition_default' && field.metadata) { field.metadata = { ...field.metadata }; delete field.metadata.definition_default; } }
      Object.assign(field, change.patch);
      if (isControlProtocol(source)) validateInitial(definition.name, field);
      parameters[change.index] = field;
    }
    for (const index of [...state.removed].sort((a, b) => b - a)) parameters.splice(index, 1);
    const insertions = state.added.map((field, index) => ({ index: state.fieldCount - state.removed.length + index, field }));
    for (const item of insertions) parameters.splice(item.index, 0, structuredClone(item.field));
    for (const field of parameters) {
      if (resolvedEditorType(field) !== '按位编辑') continue;
      const issue = bitDefinitionsIssue(field.bit_items ?? [], Number(resolvedWireType(field).slice(4)));
      if (issue) throw Error(field.name + ' · ' + issue);
    }
    definition.parameters = parameters;
    const group = isControlProtocol(source) ? protocolStructures(state.protocolDraft!.commands)
      .find(g => g.preset && g.members.some(row => row.command_id === selectedId)) : undefined;
    const payloadUpdates = state.syncPresetFields ? updates.filter(({ index }) =>
      structuralFieldChange(source.parameters[index], parameters[index])) : [];
    if (group?.scene) {
      if (state.added.length || state.removed.length || state.commandPatch.parameters)
        throw Error('请在组合生成中调整场景位置，保留基础模板的 38 个字段。');
      if (updates.length) applySceneDocumentation(draft, group.members, source, definition);
    } else if (!state.added.length && !state.removed.length && payloadUpdates.length) {
      if (!group || group.members.length < 2) throw Error('协议结构已变化，请重新选择预设。');
      const targets = new Set(group.members.map(row => row.command_id));
      for (const member of draft.commands) {
        if (member.command_id === selectedId || !targets.has(member.command_id)) continue;
        // Each preset owns its values. Follow the source field through every
        // pending move, including swaps between a fixed and an editable value.
        const previous = member.parameters.slice();
        for (const { index } of payloadUpdates) {
          const fieldId = state.fieldIdsByCommand[selectedId]?.[index];
          const prior = previous[state.fieldOrigins?.get(fieldId) ?? index];
          if (prior?.packet_role) continue;
          const replacement = structuredClone(parameters[index]);
          if ((prior.input_mode === 'fixed') !== (replacement.input_mode === 'fixed'))
            throw Error('固定与可编辑字段之间的转换请单独保存。');
          if (prior.input_mode !== 'fixed' && controlInitial(prior) != null) {
            // A template may mix Excel, default_value and output_value sources.
            // Preserve which of the three actually owns each instance's value.
            if (Object.hasOwn(prior.metadata ?? {}, 'xlsx_initial_value'))
              replacement.metadata = { ...replacement.metadata, xlsx_initial_value: prior.metadata.xlsx_initial_value };
            else if (replacement.metadata) {
              delete replacement.metadata.xlsx_initial_value;
              if (!Object.keys(replacement.metadata).length && !prior.metadata) delete replacement.metadata;
            }
            for (const key of ['default_value', 'output_value']) {
              if (Object.hasOwn(prior, key)) replacement[key] = prior[key];
              else delete replacement[key];
            }
          }
          validateInitial(member.name, replacement);
          member.parameters[index] = replacement;
        }
        draft.changed.add(member.command_id);
      }
    }
    applySharedHeaderEdits(draft, source, definition);
    if (nextId === selectedId) return replaceCommand(draft, selectedId, definition);
    const index = draft.commands.findIndex(command => command.command_id === selectedId);
    const existedOnDisk = draft.originalCommands.some(command => command.command_id === selectedId);
    draft.commands[index] = definition;
    draft.changed.delete(selectedId);
    if (existedOnDisk) draft.removed.add(selectedId); else draft.removed.delete(selectedId);
    draft.changed.add(nextId); draft.removed.delete(nextId); draft.dirty = true;
    return draft;
  }
  snapshotForExport() {
    const state = this.getSnapshot();
    if (!state.protocolDraft) throw new Error('请先打开协议库。');
    return this.draftWithEditor(state);
  }
  async saveProtocol(confirmCanonicalConversion = false, next?: Record<string, any>): Promise<boolean> {
    const state = this.getSnapshot(); if (!state.protocol || !state.protocolDraft) return false;
    if (state.protocol.saveConvertsFormat && !confirmCanonicalConversion && state.dirty) { this.patch({ modal: { kind: 'convert-save', next } }); return false; }
    let saved = false;
    await this.work('保存协议', async id => {
      const pendingState = this.states.get(id)!;
      if (pendingState.protocol && pendingState.commandId) await this.flushValueKey(this.valueKey(id, pendingState.protocol.resourceId, pendingState.commandId));
      const draft = this.draftWithEditor(state);
      const selectedId = state.commandId;
      const committedSelectionId = String(state.commandPatch.command_id ?? selectedId).trim();
      if (!draft.dirty) {
        if (next) await this.afterUnsaved(next);
        return;
      }
      const result = await this.apiWithCommandChanges('tc.protocol.update', { protocolResourceId: state.protocol!.resourceId, expectedVersion: draft.baseVersion, categories: draft.categories, confirmCanonicalConversion }, commandChanges(draft), id);
      let valueCleanupError = '';
      for (const removedId of draft.removed) try { await this.api('tc.command.inputs.clear', { protocolResourceId: state.protocol!.resourceId, commandId: removedId }, id); } catch (error) { valueCleanupError ||= error instanceof Error ? error.message : String(error); }
      const protocolDraft = createProtocolDraft({ resourceId: state.protocol!.resourceId, version: result.version, commands: draft.commands, categories: draft.categories });
      protocolDraft.lastImport = draft.lastImport;
      const definition = protocolDraft.commands.find(command => command.command_id === committedSelectionId);
      const fieldIdsByCommand = { ...state.fieldIdsByCommand };
      if (selectedId && selectedId !== committedSelectionId && fieldIdsByCommand[selectedId]) { fieldIdsByCommand[committedSelectionId] = fieldIdsByCommand[selectedId]; delete fieldIdsByCommand[selectedId]; }
      if (definition && this.hasEditorChanges(state)) {
        const reconciled = reconcileFieldIds(fieldIdsByCommand[committedSelectionId] ?? [], state.removed, state.added.map((_, index) => state.addedFieldIds[index] ?? crypto.randomUUID()));
        fieldIdsByCommand[committedSelectionId] = reconciled;
      }
      let fieldIds = fieldIdsByCommand[committedSelectionId] ?? [];
      while (definition && fieldIds.length < (definition.parameters?.length ?? 0)) fieldIds.push(crypto.randomUUID());
      if (definition) fieldIdsByCommand[committedSelectionId] = fieldIds;
      const inputDefinitionChanged = selectedId !== committedSelectionId;
      const valuesByCommand = { ...state.valuesByCommand }, valueBindingsByCommand = { ...state.valueBindingsByCommand };
      if (inputDefinitionChanged) {
        const oldValueKey = this.valueKey(id, state.protocol!.resourceId, selectedId), timer = this.valueTimers.get(oldValueKey);
        if (timer) clearTimeout(timer); this.valueTimers.delete(oldValueKey); this.dirtyValueKeys.delete(oldValueKey); this.persistedValueBodies.delete(oldValueKey);
        delete valuesByCommand[committedSelectionId]; delete valueBindingsByCommand[committedSelectionId];
      }
      // Build inputs from the committed definition. Replaying the editor patches
      // here would remove another field or insert the new fields a second time.
      const parameters = definition?.parameters ?? [];
      const fields: FieldRow[] = parameters.slice(0, 200).map((field: Record<string, any>, index: number) => ({ index, fieldId: fieldIds[index], field }));
      const committed = {
        protocol: { ...state.protocol!, ...result, status: result.status ?? state.protocol?.status ?? 'OK', categories: protocolDraft.categories, commandCount: protocolDraft.commands.length },
        protocolDraft, commandId: committedSelectionId, definition: definition ? structuredClone(definition) : undefined,
        fields, originalFields: Object.fromEntries(fields.map(row => [row.index, row.field])),
        fieldCount: parameters.length, fieldMatchedCount: parameters.length, nextFieldOffset: parameters.length > 200 ? 200 : undefined,
        valuesByCommand, valueBindingsByCommand, fieldIdsByCommand, valuesRevision: state.valuesRevision + 1,
        edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {}, dirty: false,
        decoded: undefined, preview: undefined, previewStale: true, modal: null,
      };
      this.patch({ ...committed, values: definition ? this.visibleCommandValues({ ...state, ...committed }) : {},
        notice: valueCleanupError ? `协议库已保存，但最近输入清理失败：${valueCleanupError}` : inputDefinitionChanged ? `协议库已保存，指令 ID 已更新为 ${committedSelectionId}；新 ID 不会自动继承最近输入。` : '协议库已保存，旧编码预览已失效。' }, id); saved = true;
      await this.refreshCommands();
      if (definition && state.fieldQuery && id === this.activeId) await this.searchFields();
      if (definition && !inputDefinitionChanged) await this.flushValues(id);
    });
    if (saved && next) await this.afterUnsaved(next); return saved;
  }
  async afterUnsaved(next: Record<string, any>) {
    if (next.type === 'navigate') { next.go(); return; }
    let state = this.getSnapshot();
    const changesFile = next.type === 'open' || next.type === 'close';
    if (changesFile && state.protocolDraft) { await this.discardDefinitionChanges(true); state = this.getSnapshot(); }
    const protocolDraft = changesFile && state.protocolDraft ? discardProtocolDraft(state.protocolDraft) : state.protocolDraft;
    this.patch({ modal: null, ...(protocolDraft ? { protocolDraft, protocol: { ...state.protocol!, status: state.protocol?.status ?? 'OK', version: protocolDraft.baseVersion, categories: protocolDraft.categories, commandCount: protocolDraft.commands.length } } : {}), dirty: protocolDraft?.dirty ?? false, edits: {}, removed: [], added: [], addedFieldIds: [], commandPatch: {} });
    if (next.type === 'open') await this.openProtocol(next.resourceId, true, next.returnMode, next.action, next.page);
    else if (next.type === 'preset') this.openPreset(next.commandId);
    else if (next.type === 'command') await this.selectCommand(next.commandId, true, next.page);
    else if (next.type === 'remove-command') this.deleteCommand(next.commandId, true);
    else if (next.type === 'remove-commands') this.deleteCommands(next.commandIds, true);
    else if (next.type === 'create-command') await this.createCommand(next.definition);
    else if (next.type === 'clone-command') await this.cloneCommand(next.commandId, next.newCommandId, next.newName, next.ids);
    else if (next.type === 'rename-category') this.stageCategoryRename(next.from, next.to);
    else if (next.type === 'remove-category') this.stageCategoryRemove(next.category);
    else if (next.type === 'move-commands') this.stageMoveCommands(next.commandIds, next.category);
    else if (next.type === 'create-category') this.stageNewCategory(next.category);
    else if (next.type === 'import-protocol') await this.importProtocol(next.resourceId, next.replaceLastImport);
    else if (next.type === 'undo-import') this.requestUndoProtocolImport();
    else if (next.type === 'close') await this.closeProtocol(true);
    else { await this.refreshCommands(); }
  }
  async createProtocolLibrary(sourceId: string, relativePath: string, folder = '') {
    const state = this.getSnapshot(), modelId = state.modelId;
    if (!modelId || !sourceId || !relativePath) { this.patch({ error: '请选择协议目录并填写 JSON 文件名。' }); return false; }
    if (state.dirty || state.binSettingsDirty || this.hasEditorChanges(state) || state.protocolDraft?.dirty) {
      this.patch({ error: '请先保存或放弃当前协议草稿和 BIN 设置，再新建协议库。' }); return false;
    }
    let resourceId = '';
    await this.work('新建遥控协议库', async id => {
      const created = await this.request('create_model_protocol', { sourceId, relativePath, folder }, id);
      resourceId = String(created.resourceId ?? '');
      if (created.status !== 'OK' || !resourceId) throw new Error(created.message ?? '新建协议库失败。');
    });
    if (!resourceId || modelId !== this.activeId) return false;
    await this.library.refresh();
    if (modelId !== this.activeId) return false;
    await this.openProtocol(resourceId, true, 'protocol');
    if (this.getSnapshot().protocol?.resourceId !== resourceId) return false;
    this.patch({ mode: 'protocol', page: 'edit', protocolTab: 'edit', notice: '遥控协议库已创建并登记。' }, modelId);
    return true;
  }

  async preparePickedProtocolImport(restoreResourceId = this.getSnapshot().protocol?.resourceId ?? '') {
    const state = this.getSnapshot(); let preview: TcResult | undefined;
    await this.work('解析遥控协议', async id => {
      const result = await this.request('prepare_picked_protocol_import', { restoreProtocolResourceId: restoreResourceId }, id);
      if (!result.cancelled) preview = result;
    }, true, state.modelId);
    return preview;
  }
  async cancelPickedProtocolImport(token: string, modelId = this.activeId) {
    if (!token || !modelId) return;
    try { await this.request('cancel_picked_protocol_import', { token }, modelId); }
    catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId); }
  }
  async importUnregisteredProtocol(token: string, destinationId: string, relativePath: string, folder = '') {
    const state = this.getSnapshot(), modelId = state.modelId;
    if (!modelId || !token || !destinationId || !relativePath) { this.patch({ error: '先选择并解析源协议，再选择协议目录并填写 JSON 文件名。' }); return false; }
    if (state.dirty || state.binSettingsDirty || this.hasEditorChanges(state) || state.protocolDraft?.dirty) {
      this.patch({ error: '请先保存或放弃当前协议草稿和 BIN 设置，再导入新协议库。' }); return false;
    }
    let resourceId = '';
    await this.work('导入遥控协议库', async id => {
      const imported = await this.request('commit_picked_protocol_import', {
        token, destinationSourceId: destinationId, relativePath, folder,
      }, id);
      if (imported.cancelled) return;
      resourceId = String(imported.resourceId ?? '');
      if (imported.status !== 'OK' || !resourceId) throw new Error(imported.message ?? '保存导入的遥控协议库失败。');
    });
    if (!resourceId || modelId !== this.activeId) return false;
    await this.library.refresh();
    if (modelId !== this.activeId) return false;
    await this.openProtocol(resourceId, true, 'protocol');
    if (this.getSnapshot().protocol?.resourceId !== resourceId) return false;
    this.patch({ mode: 'protocol', page: 'edit', protocolTab: 'edit',
      notice: '遥控协议已转换为 JSON 协议库并登记。原始文件保持不变。' }, modelId);
    return true;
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
  async copyProtocolLibrary(sourceResourceId: string, destinationSourceId: string, relativePath: string) {
    const state = this.getSnapshot(), modelId = state.modelId;
    if (!modelId || !sourceResourceId || !destinationSourceId || !relativePath) {
      this.patch({ error: '请选择要复制的遥控协议、目标目录并填写 JSON 文件名。' }, modelId); return false;
    }
    if (!relativePath.toLowerCase().endsWith('.json') || /[\\/]/.test(relativePath) || relativePath.includes('..')) {
      this.patch({ error: '遥控协议库副本必须使用当前目录中的单个 .json 文件名。' }, modelId); return false;
    }
    const sourceIsCurrent = state.protocol?.resourceId === sourceResourceId && !!state.protocolDraft;
    const draft = sourceIsCurrent ? this.draftWithEditor(state) : undefined;
    let copiedResourceId = '';
    await this.work('复制遥控协议库', async id => {
      let openedSource = false;
      try {
        let expectedVersion = draft?.baseVersion ?? '';
        let categories = draft?.categories ?? [];
        if (!draft) {
          const opened = await this.api('tc.protocol.open', { protocolResourceId: sourceResourceId }, id);
          openedSource = sourceResourceId !== state.protocol?.resourceId;
          if (opened.status !== 'OK' || typeof opened.version !== 'string' || !opened.version) {
            throw new Error(opened.message ?? '无法读取待复制的遥控协议库。');
          }
          expectedVersion = opened.version;
          categories = Array.isArray(opened.categories) ? opened.categories.map(String) : [];
        }
        const args = { protocolResourceId: sourceResourceId, expectedVersion, sourceId: destinationSourceId,
          relativePath, categories, overwrite: false };
        const copied = draft
          ? await this.apiWithCommandChanges('tc.protocol.saveAs', args, commandChanges(draft), id)
          : await this.api('tc.protocol.saveAs', args, id);
        const targetResourceId = String(copied.resourceId ?? '');
        if (copied.status !== 'OK' || !targetResourceId) throw new Error(copied.message ?? '复制遥控协议库失败。');
        copiedResourceId = targetResourceId;
      } finally {
        const restoreResourceId = state.protocol?.resourceId;
        if (restoreResourceId && restoreResourceId !== sourceResourceId) {
          await this.api('tc.protocol.open', { protocolResourceId: restoreResourceId }, id).catch(() => {});
        }
        if (openedSource && sourceResourceId !== restoreResourceId) {
          await this.api('tc.protocol.close', { protocolResourceId: sourceResourceId }, id).catch(() => {});
        }
      }
    }, true, modelId);
    if (!copiedResourceId) return false;
    await this.library.refresh();
    this.patch({ modal: null, notice: '遥控协议库副本已创建。原文件和当前打开的协议库保持不变。' }, modelId);
    return true;
  }
  async encode(byteOffset = 0) {
    const s = this.getSnapshot(); if (s.dirty) return this.patch({ error: '协议修改尚未保存，请先保存，再校验预览。' });
    await this.work('校验编码', async id => { const result = await this.api('tc.command.preview', { protocolResourceId: s.protocol?.resourceId, commandId: s.commandId, parameters: s.values, targetType: s.definition?.target_type, byteOffset, byteLength: 4096 }, id); const current = this.states.get(id)!; if (current.commandId === s.commandId && current.valuesRevision === s.valuesRevision) this.patch({ preview: result, previewStale: false, notice: '核心校验通过，以下为实际编码字节。' }, id); });
  }
  requestBinSave(method: string, args: Record<string, unknown>, onSaved?: (result: TcResult) => void) {
    const state = this.getSnapshot();
    if (state.dirty) return this.patch({ error: '请先保存协议定义修改。' });
    const { models, sources } = this.library.getSnapshot();
    const root = models?.find(model => model.id === state.modelId)?.rootPath;
    const directories = sources.filter(source => source.modelId === state.modelId && source.type === 'directory' && source.exists && source.resourceKind === 'command_library');
    const key = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    const managed = root && directories.find(source => key(source.absolutePath) === key(root) + '/指令');
    let directory = directories[0]?.absolutePath ?? '';
    if (managed) {
      const base = managed.absolutePath.replace(/[\\/]+$/, '');
      const today = new Intl.DateTimeFormat('sv-SE').format(new Date());
      directory = [base, '独立指令', today].join(base.includes('\\') ? '\\' : '/');
    }
    const filename = (String(state.definition?.name || state.commandId || '指令') + (state.reedit ? '_副本' : '')).replace(/[<>:"/\\|?*]/g, '_') + '.bin';
    this.patch({ error: '', modal: { kind: 'save-bin', method, args: structuredClone(args), protocolVersion: state.protocol?.version, directory, managedDirectory: managed ? directory : undefined, filename, onSaved } });
  }
  private snapshotArgs(state: TcState) {
    const snapshot = state.specialSnapshot;
    const injection = snapshot?.items && isParameterInjection(state.definition) && state.values[injectionName] &&
      compileInjection(snapshot.items).hex === state.values[injectionName];
    const replacement = snapshot?.rows && isTelemetryReplacement(state.definition) && state.values[replacementName] &&
      compileReplacement(snapshot.rows).hex === state.values[replacementName];
    return injection || replacement ? { specialSnapshot: structuredClone(snapshot) } : {};
  }
  private compositionKey(state: TcState, instanceId = '') {
    return JSON.stringify([state.modelId, state.protocol?.resourceId, state.protocol?.version, state.commandId, instanceId]);
  }
  hasCompositionDraft(state: TcState) { return this.compositionDrafts.has(this.compositionKey(state)); }
  // Isolate the editor from the original command and all pending sends.
  // Every save is bound to both a protocol version and a reviewed payload.
  compositionSession(parsed: Composition, close: () => void, instanceId = ''): CompositionProps {
    const state = this.getSnapshot();
    const { commandId, modelId } = state;
    const key = this.compositionKey(state, instanceId);
    const protocolResourceId = state.protocol?.resourceId, expectedVersion = state.protocol?.version;
    const check = () => {
      const current = this.getSnapshot();
      if (!protocolResourceId || !expectedVersion || current.modelId !== modelId || current.commandId !== commandId ||
          current.protocol?.resourceId !== protocolResourceId || current.protocol?.version !== expectedVersion ||
          current.externalChange || current.dirty || current.protocolDraft?.dirty ||
          current.page !== 'generate' || current.reedit || !current.definition)
        throw Error('当前协议或实例已变化，请保存或重新打开后再组合。');
    };
    check();
    const call = async (action: 'list' | 'preview' | 'save', data: Record<string, unknown>) => {
      check();
      const result = await this.api('tc.composition.' + action, { protocolResourceId, commandId, expectedVersion, ...data }, modelId);
      if (result.status !== 'OK') throw Error(result.message || '组合操作未完成。');
      if (action !== 'save') check();
      return result;
    };
    return {
      restored: this.compositionDrafts.get(key),
      remember: draft => {
        if (draft) this.compositionDrafts.set(key, draft);
        else this.compositionDrafts.delete(key);
      },
      commandId, name: state.definition!.name || commandId, fields: parsed.fields, maxSlots: maxCompositionSlots,
      initial: compositionInputs(state.definition!, parsed, state.values),
      presets: compositionPresets(state.protocolDraft?.commands ?? [], parsed), close,
      loadBins: async () => {
        const choices: CompositionSlot[] = [];
        let offset = 0;
        for (;;) {
          const page = await call('list', { offset, limit: 100 });
          if (!Array.isArray(page.items)) throw Error('读取场景快照失败。');
          for (const item of page.items) {
            if (!Array.isArray(item.values)) throw Error('单场景快照不完整。');
            const slot: CompositionSlot = { name: item.name, kind: 'BIN', values: item.values.map(String) };
            compositionValues(parsed.fields, [slot]);
            choices.push(slot);
          }
          if (page.nextOffset == null) return choices;
          if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw Error('场景快照分页无效。');
          offset = page.nextOffset;
        }
      },
      loadCompositions: async () => {
        const choices: ReturnType<typeof savedComposition>[] = [];
        let offset = 0;
        for (;;) {
          const page = await call('list', { compositions:true, offset, limit:100 });
          if (!Array.isArray(page.items)) throw Error('读取组合快照失败。');
          for (const entry of page.items) choices.push(savedComposition(parsed.fields, entry));
          if (page.nextOffset == null) return choices;
          if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw Error('组合快照分页无效。');
          offset = page.nextOffset;
        }
      },
      preview: async (slots, options = {}) => {
        const result = await call('preview', { slots: compositionValues(parsed.fields, slots), ...checkOptions(slots.length, options) });
        const { hex, totalBytes, payloadHash } = result;
        if (typeof hex !== 'string' || !hex || !/^[a-f0-9]{64}$/i.test(payloadHash) ||
            totalBytes !== (options.totalLength ?? slots.length * compositionBytes) ||
            ((result.vtcControl || options.unitId !== undefined) && result.vtcControl?.unit_id !== (options.unitId ?? slots.length)))
          throw Error('组合预览返回的长度、部件号或摘要无效。');
        return { hex, totalBytes, payloadHash, unitId:result.vtcControl?.unit_id };
      },
      save: async (slots, name, expectedHash, options = {}, expectedUnitId) => {
        if (!/^[a-f0-9]{64}$/i.test(expectedHash)) throw Error('请重新预览组合结果。');
        const result = await call('save', { slots: compositionValues(parsed.fields, slots), name, expectedHash,
          slotNames:slots.map(slot => slot.name), ...checkOptions(slots.length, options),
          ...(options.unitId !== undefined && {expectedUnitId}) });
        this.catalogChanged(modelId);
        return { name: result.file?.name || result.name || name, resourceId: result.resourceId };
      },
    };
  }
  async generate() { const state = this.getSnapshot(); this.requestBinSave('tc.command.generate', { ...this.snapshotArgs(state), protocolResourceId: state.protocol?.resourceId, commandId: state.commandId, parameters: state.values, targetType: state.definition?.target_type }); }
  // Keep only recent display pages. Keys include the workset revision, every
  // filter and the model. File operations still verify against the live scope.
  private catalogKey(id: string, query: string, offset: number, category: string, duplicates: boolean, folder: string) {
    return JSON.stringify([id, this.states.get(id)?.catalogRevision, query, offset, category, duplicates, folder]);
  }
  // A remounted plugin can paint its last page immediately. Expired pages
  // remain read-only until the background list call resolves.
  catalogSnapshot(id: string, query = '', offset = 0, folder = '') {
    const page = this.catalogPages.get(this.catalogKey(id, query, offset, '*', false, folder));
    if (page?.snapshot) return { data: page.snapshot, fresh: Number.isFinite(page.expires) && page.expires > Date.now() };
  }
  catalogPage(id: string, query = '', offset = 0, category = '*', duplicates = false, folder = '') {
    const key = this.catalogKey(id, query, offset, category, duplicates, folder);
    const current = this.catalogPages.get(key);
    if (current) {
      this.catalogPages.delete(key);
      if (current.expires > Date.now()) {
        this.catalogPages.set(key, current);
        return current.result;
      }
    }
    const result = this.api('tc.bin.list', { openedOnly: true, limit: 100, offset, query,
      duplicatesOnly: duplicates, ...(category === '*' ? {} : { category }), ...(folder ? { folder } : {}) }, id);
    const page: CatalogPage = { modelId: id, result, snapshot: current?.snapshot, expires: Infinity };
    this.catalogPages.set(key, page);
    if (this.catalogPages.size > 12) this.catalogPages.delete(this.catalogPages.keys().next().value!);
    void result.then(data => { page.snapshot = data; page.expires = Date.now() + catalogLifetime; }, () => {
      if (this.catalogPages.get(key) === page) this.catalogPages.delete(key);
    });
    return result;
  }
  // One summary for every filtered page, including when the panel remounts
  // while a second folder page is still loading.
  ensureCatalogIndex(id: string, revision: number, page: TcResult) {
    const current = this.folderLoad;
    if (this.activeId !== id || this.states.get(id)?.catalogRevision !== revision) return;
    const opened = page.openedTotal ?? 0;
    if (current?.modelId === id && current.revision === revision && current.opened === opened && current.expires > Date.now())
      return current.result;
    const load: FolderLoad = { modelId: id, revision, opened, expires: Infinity, result: Promise.resolve() };
    this.folderLoad = load;
    load.result = this.readCatalogIndex(load, page).then(() => {
      load.expires = Date.now() + catalogLifetime;
    }, error => {
      if (this.folderLoad === load) this.folderLoad = undefined;
      throw error;
    });
    return load.result;
  }
  private async readCatalogIndex(load: FolderLoad, page: TcResult) {
    const folders = [...(page.folders ?? [])];
    let slot = page.folderNextOffset;
    while (slot != null) {
      const extra = await this.api('tc.bin.list', { folderOffset: slot, limit: 1, openedOnly: true }, load.modelId);
      if (this.folderLoad !== load) return;
      folders.push(...(extra.folders ?? []));
      if (extra.folderNextOffset != null && extra.folderNextOffset <= slot) throw Error('指令目录分页没有前进。');
      slot = extra.folderNextOffset;
    }
    if (this.folderLoad === load)
      this.patch({ catalogIndex: { folders, total: page.openedTotal ?? page.total, opened: load.opened, revision: load.revision } }, load.modelId);
  }
  invalidateCatalog(modelId = this.activeId) {
    if (this.folderLoad?.modelId === modelId) this.folderLoad = undefined;
    for (const [key, page] of this.catalogPages)
      if (page.modelId === modelId) this.catalogPages.delete(key);
    const s = this.states.get(modelId);
    if (s) this.patch({ catalogRevision: s.catalogRevision + 1 }, modelId);
  }
  catalogChanged(modelId = this.activeId) {
    this.invalidateCatalog(modelId);
    notifyCommandChange(modelId, 'bins');
  }
  async openBinDirectory(path: string, bind = false) {
    await this.work('加载 BIN 目录', async modelId => {
      const target = await this.request('resolve_path', { path, binDirectory: true }, modelId);
      if (!target.resourceId || target.type !== 'directory' || !target.path)
        throw Error('请选择当前型号登记的指令库目录或其中的子目录。');
      if (this.activeId !== modelId) return;
      const result = await this.api('tc.bin.workset.openDirectory', { resourceId: target.resourceId }, modelId);
      const folder = String(target.path).replaceAll('\\', '/').replace(/\/+$/, '');
      const count = Number(result.openedCount);
      // Invalidate the old index before focusing the new branch. Other explicit
      // workset members remain accessible from “全部已加载”.
      this.catalogChanged(modelId);
      this.patch({
        modal: bind && count && this.activeId === modelId ? { kind: 'bin-batch-interface', folder } : null,
        ...(count ? { catalogFilter: { folder, openedOnly: true }, presetFolder: undefined } : {}),
        notice: count ? `已加载 ${folder} 及其子目录中的 ${count} 条指令。` : '该目录中没有可加载的 BIN。',
      }, modelId);
    });
  }
  async refreshWorkset() {
    await this.work('刷新已加载的指令', async modelId => {
      this.catalogChanged(modelId);
      await this.refreshBins(0, true);
    });
  }
  async scanBinLibraries() {
    await this.work('扫描已登记指令库', async modelId => {
      try {
        const result = await this.library.scanBinLibraries(modelId);
        const notice = result.scanned ? `已重新加载 ${result.scanned} 个指令库目录及子目录。` : '当前型号没有可扫描的指令库目录。';
        this.patch({ notice, error: result.errors.join('\n') }, modelId);
      } finally { this.invalidateCatalog(modelId); }
    });
  }
  async refreshBins(offset = 0, preserveLoaded = false) {
    const state = this.getSnapshot(), id = state.modelId; if (!id) return;
    try {
      const fetchRows = async (pageOffset: number) => {
        const page = await this.catalogPage(id, state.binQuery, pageOffset);
        return { ...page, items: (page.items ?? []).map(({ resourceId, metadata, state, sourceId, resourceKind, sameContentCount, ...file }: any) =>
          ({ resourceId, metadata, state, file })) };
      };
      let result: TcResult = await fetchRows(offset);
      const rows = [...(result.items ?? [])], targetCount = preserveLoaded ? Math.max(100, state.bins.length) : 100;
      while (preserveLoaded && rows.length < targetCount && result.nextOffset != null) {
        const cursor = result.nextOffset;
        result = await fetchRows(cursor);
        rows.push(...(result.items ?? [])); if (result.nextOffset != null && result.nextOffset <= cursor) throw new Error('BIN 分页没有前进。');
      }
      const current = this.states.get(id)!; if (current.binQuery !== state.binQuery || current.catalogRevision !== state.catalogRevision) return;
      const selected = rows.find((row: any) => row.resourceId === current.binId);
      const changed = selected?.file && current.binInfo?.file && (selected.file.modifiedAt !== current.binInfo.file.modifiedAt || selected.file.size !== current.binInfo.file.size);
      this.patch({ bins: offset ? [...current.bins, ...rows] : rows, binTotal: result.total, binOffset: result.nextOffset ?? undefined, ...(changed ? { binVerifiedHash: undefined, binHexStale: !!current.binHex, notice: '当前 BIN 已被外部程序修改，请重新读取或校验。', binInfo: { ...current.binInfo, status: 'OK', file: selected.file } } : {}) }, id);
    }
    catch (error) { this.patch({ error: String(error) }, id); }
  }
  async selectBin(resourceId: string, discard = false) { const state = this.getSnapshot(); if (state.binSettingsDirty && resourceId !== state.binId && !discard) return this.patch({ modal: { kind: 'unsaved-bin', nextId: resourceId } }); await this.work('读取 BIN 信息', async id => { const result = await this.api('tc.bin.describe', { resourceId }, id); this.patch({ binId: resourceId, binInfo: result, binSettings: result.metadata, binSettingsDirty: false, binHex: undefined, binVerifiedHash: undefined, decoded: undefined, binHexStale: false, modal: null }, id); }); }
  async saveBinSettings() { const s = this.getSnapshot(); await this.work('保存 BIN 设置', async id => { const result = await this.api('tc.bin.metadata.update', { resourceId: s.binId, metadata: s.binSettings }, id); this.patch({ binInfo: result, binSettings: result.metadata, binSettingsDirty: false, modal: null, notice: '指令属性已保存。' }, id); this.catalogChanged(id); if (this.getSnapshot().modelId === id) await this.refreshBins(0, true); }); }
  async readBin(offset = 0) { const s = this.getSnapshot(); await this.work('读取 BIN', async id => { const result = await this.api('tc.bin.read', { resourceId: s.binId, offset, length: 4096, ...(s.binVerifiedHash ? { expectedVersion: s.binVerifiedHash } : {}) }, id); this.patch({ binHex: result, binHexStale: false }, id); }); }
  async verifyBin() { const s = this.getSnapshot(); await this.work('校验 BIN', async id => { const result = await this.api('tc.bin.verify', { resourceId: s.binId }, id); this.patch({ binVerifiedHash: result.payloadHash, binInfo: { ...s.binInfo, file: result.file, metadata: result.metadata, status: 'OK' }, notice: '实际文件内容已校验；设备执行状态未知。' }, id); }); }
  async decodeBin() { const s = this.getSnapshot(); if (s.dirty) return this.patch({ error: '当前协议库有未保存修改。请先保存协议库，再使用新定义解析 BIN。' }); if (!s.protocol) return this.patch({ error: '请先打开用于解析的协议库。' }); if (!s.binId) return this.patch({ error: '请先从 BIN 页选择要解析的文件。' }); await this.work('解析 BIN', async id => { const args = { resourceId: s.binId, protocolResourceId: s.protocol?.resourceId }; const result = { protocolVersion: s.protocol?.version, protocolResourceId: s.protocol?.resourceId,
      ...await this.api('tc.bin.decode', args, id) } as TcResult;
    if (s.binVerifiedHash && result.payloadHash !== s.binVerifiedHash) throw Error('RESOURCE_CHANGED · 文件内容已改变，请重新预览。');
    if (result.records) {
      const records = [...result.records];
      let cursor = result.nextOffset;
      while (cursor != null) {
        if (cursor !== records.length) throw new Error('BIN 解析分页未前进。');
        const page = await this.api('tc.bin.decode', { ...args, offset: cursor }, id);
        if (page.payloadHash !== result.payloadHash) throw new Error('BIN 文件已改变，请重新解析。');
        if (!page.records?.length) throw new Error('BIN 解析分页未返回剩余记录。');
        records.push(...page.records);
        cursor = page.nextOffset;
      }
      this.patch({ decoded: { ...result, records, nextOffset: null } }, id);
    } else this.patch({ decoded: result }, id); }); }
  async inspectCommand(target: { resourceId: string } | { pendingKey: string }) {
    const s = this.getSnapshot();
    if (!s.modelId || s.busy || s.modal || s.binSettingsDirty) return;
    if ('pendingKey' in target && !s.pending.some(row => row.key === target.pendingKey && row.model === s.modelId)) return;
    this.patch({ modal: { kind: 'inspection', target }, error: '' }, s.modelId);
    if ('pendingKey' in target) await this.previewPending(target.pendingKey);
    else await this.previewBin(target.resourceId);
  }
  async inspectWithProtocol(resourceId: string) {
    const { modal, modelId, busy, dirty } = this.getSnapshot();
    if (modal?.kind !== 'inspection' || busy || dirty || !resourceId) return;
    await this.openProtocol(resourceId, false, 'bin');
    const now = this.getSnapshot();
    if (now.modelId !== modelId || now.modal !== modal || now.error || now.protocol?.resourceId !== resourceId) return;
    if ('pendingKey' in modal.target) await this.previewPending(modal.target.pendingKey);
    else await this.previewBin(modal.target.resourceId);
  }
  async previewBin(resourceId: string, row?: PendingItem) {
    const { modelId, binSettingsDirty, busy } = this.getSnapshot();
    if (!modelId || binSettingsDirty || busy) return;
    await this.work('预览指令', async id => {
      this.patch({ currentPending: row?.key ?? this.getSnapshot().currentPending, inspectedPending: row?.key,
        decoded: undefined, binId: '', binInfo: undefined, binVerifiedHash: undefined, binHex: undefined }, id);
      const result = await this.api('tc.bin.verify', row ? pendingInput(row) : { resourceId }, id);
      if (row && result.payloadHash !== row.hash) throw Error('待发项内容已改变，请重新加入。');
      const data = await this.api('tc.bin.read', { resourceId, expectedVersion: result.payloadHash, length: 4096 }, id);
      this.patch({ binId: resourceId, binInfo: result, binSettings: result.metadata, binHex: data,
        binVerifiedHash: result.payloadHash, binHexStale: false, decoded: undefined, binTab: 'info' }, id);
    });
    const now = this.getSnapshot();
    if (now.modelId === modelId && now.binId === resourceId && !now.error && now.protocol && !now.dirty && !now.externalChange) await this.decodeBin();
  }
  async previewPending(key: string) {
    const s = this.getSnapshot(), row = s.pending.find(item => item.key === key);
    if (!row || row.model !== s.modelId || s.busy || (s.modal && s.modal.kind !== 'inspection') || s.binSettingsDirty) return;
    const source = row.source;
    if (source.kind === 'bin') return this.previewBin(source.resourceId, row);
    await this.work('解析待发项', async id => {
      this.patch({ currentPending: key, inspectedPending: key, binId: '', binInfo: undefined,
        binHex: undefined, binVerifiedHash: undefined, decoded: undefined }, id);
      if (s.protocol?.resourceId !== source.protocolResourceId || s.protocol?.version !== source.protocolVersion || s.dirty || s.externalChange)
        throw Error('请先打开待发项对应的已保存协议版本。');
      if (row.size > 65507) throw Error('待发项超过单条指令解析上限。');
      const parts: string[] = [];
      let offset = 0;
      for (;;) {
        const page = await this.api('tc.command.preview', { ...pendingInput(row), byteOffset: offset, byteLength: 4096 }, id);
        if (page.payloadHash !== row.hash || page.protocolVersion !== source.protocolVersion || page.commandId !== source.commandId ||
            page.protocolResourceId !== source.protocolResourceId || page.targetType !== row.target || page.totalBytes !== row.size)
          throw Error('待发指令或协议已改变，请重新生成。');
        parts.push(page.hex);
        if (page.nextOffset == null) break;
        if (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset || page.nextOffset >= row.size) throw Error('待发指令分页异常。');
        offset = page.nextOffset;
      }
      const hex = parts.join(' ');
      const result = await this.api('tc.command.decode', { protocolResourceId: source.protocolResourceId,
        commandId: source.commandId, parameters: source.parameters, hex,
        ...(row.specialSnapshot ? { specialSnapshot: row.specialSnapshot } : {}) }, id);
      if (result.protocolVersion !== source.protocolVersion) throw Error('解析期间协议版本已改变。');
      this.patch({ decoded: { ...result, hex, payloadHash: row.hash, protocolResourceId: source.protocolResourceId } }, id);
    });
  }
  async reeditDecoded() {
    const state = this.getSnapshot(), result = state.decoded, decoded = result?.decoded, hash = result?.payloadHash;
    const row = state.pending.find(item => item.key === state.inspectedPending);
    const command = row?.source.kind === 'command' ? row.source : undefined;
    const invalid = () => {
      const live = this.getSnapshot();
      return live.modelId !== state.modelId || live.decoded !== result || !hash || !live.protocol || live.dirty || live.externalChange ||
        live.protocol.version !== result?.protocolVersion || live.protocol.resourceId !== result?.protocolResourceId ||
        (row && (row.hash !== hash || live.inspectedPending !== row.key)) ||
        (!command && ((live.binSettings.catalogHash && live.binSettings.catalogHash !== hash) || live.binHexStale || live.binVerifiedHash !== hash || live.binId !== result?.resourceId));
    };
    if (state.busy || (state.modal && state.modal.kind !== 'inspection') || !hasUniqueDecodedMatch(decoded) || result?.records || invalid())
      return this.patch({ error: '需要当前协议下唯一且有效的解析结果，请重新预览。' });
    const match = decoded.matches[0], special = match.special, commandId = match.command_id;
    const definition = state.protocolDraft?.commands.find(entry => entry.command_id === commandId);
    if (!definition || !match.parameters || match.reencoded_exact === false || (command && command.commandId !== commandId) ||
        (special && !special.verified) || (isParameterInjection(definition) && !special?.items?.length) ||
        (isTelemetryReplacement(definition) && !special?.rows?.length))
      return this.patch({ error: '缺少可验证的协议定义或专用参数，无法载入。' });
    await this.work('校验编辑副本', async id => {
      if (row) await this.checkPending(row, id);
      else if ((await this.api('tc.bin.verify', { resourceId: state.binId, expectedVersion: hash }, id)).payloadHash !== hash)
        throw Error('BIN 已改变，请重新预览。');
      const values = structuredClone(match.parameters);
      const proof = await this.api('tc.command.preview', { protocolResourceId: state.protocol!.resourceId,
        commandId, parameters: values, targetType: definition.target_type, byteLength: 1 }, id);
      if (invalid() || proof.protocolVersion !== state.protocol!.version || proof.payloadHash !== hash ||
          proof.commandId !== commandId || proof.protocolResourceId !== state.protocol!.resourceId)
        throw Error('重新编码与原始指令不一致，未载入编辑器。');
      await this.selectCommand(commandId, true);
      if (this.getSnapshot().fieldQuery && !invalid()) {
        this.patch({ fieldQuery: '' }, id);
        await this.searchFields();
      }
      const live = this.getSnapshot();
      if (invalid() || live.commandId !== commandId || !live.definition) throw Error('当前指令已变化，请重新预览。');
      const specialSnapshot = special?.items ? { items: structuredClone(special.items), revision: special.tableRevision,
        ...(special.source === 'snapshot' ? { restoreHash: row?.specialSnapshot?.restoreHash ?? hash } : {}) } :
        special?.rows ? { rows: structuredClone(special.rows), revision: '' } : undefined;
      this.patch({ modal: null, page: 'generate', mode: 'protocol', protocolTab: 'generate', fieldQuery: '',
        values, valuesRevision: live.valuesRevision + 1, preview: undefined, previewStale: false, specialSnapshot,
        reedit: { hash, name: row?.name || state.binInfo?.file?.name || commandId } }, id);
    });
  }
  private appendPending(rows: PendingItem[], model: string) {
    const s = this.getSnapshot();
    if (!rows.length || s.modelId !== model || rows.some(r => r.model !== model)) throw Error('型号已切换，未加入待发区。');
    this.patch({ page: 'catalog', mode: 'bin', pending: [...s.pending, ...rows], currentPending: rows[0].key }, model);
  }
  async enqueueScene(parts: readonly ScenePart[], modelId: string, target: 'standard' | 'dynamics', toTesting?: TestBridge) {
    if (!modelId || this.activeId !== modelId) return false;
    let done = false;
    await this.work(toTesting ? '场景转入细则' : '场景加入待发区', async id => {
      if (this.activeId !== id) throw Error('型号已切换，请返回原型号。');
      const rows = sceneItems(id, parts, target);
      this.catalogChanged(id);
      if (toTesting) {
        const destination = await toTesting.commandDestination();
        if (this.activeId !== id || destination.modelId !== id) throw Error('测试细则型号不一致。');
        const result = await toTesting.addCommands(rows.map(pendingStep), destination);
        if (!result.ok) throw Error(result.error);
        this.patch({ notice: '已转入 ' + result.count + ' 个场景步骤。' }, id);
      } else {
        this.appendPending(rows, id);
      }
      done = true;
    }, true, modelId);
    return done;
  }
  async enqueueBins(resourceIds: string[], expectedModelId = this.activeId, splitHashes?: readonly string[],
      routes?: ReadonlyMap<string, import('./pending.js').PendingRoute>) {
    const start = this.getSnapshot();
    if (!resourceIds.length || start.modelId !== expectedModelId || !expectedModelId) return false;
    let done = false;
    await this.work('加入待发区', async id => {
      if (start.binSettingsDirty) throw Error('请先保存当前指令设置。');
      const rows: PendingItem[] = [];
      for (const resourceId of resourceIds) {
        if (this.activeId !== id) throw Error('型号已切换，未加入待发区。');
        const expectedVersion = splitHashes ? splitHashes[rows.length] : resourceId === start.binId ? start.binVerifiedHash : undefined;
        if (splitHashes && !expectedVersion) throw Error('缺少切包校验信息。');
        const result = await this.api('tc.bin.verify', { resourceId, ...(expectedVersion ? { expectedVersion } : {}) }, id);
        const entry = pendingBin(id, resourceId, result);
        const route = routes?.get(resourceId);
        if (route) {
          if (!route.enabled || !route.revision || !acceptsContent(route, entry.semantics, entry.controlNode, !!entry.controlSignature))
            throw Error('所选接口不可用或与指令内容不匹配，请重新选择。');
          entry.interfaceId = route.interfaceId;
          entry.interfaceName = route.interfaceName;
          entry.interfaceRevision = route.revision;
          entry.selectedRouteKey = routeKey(route);
        }
        if (expectedVersion && entry.hash !== expectedVersion) throw Error('指令内容已改变，请重新核对。');
        if (splitHashes && (entry.controlSignature || entry.semantics !== 'command_payload')) throw Error('切包接口或报文类型不匹配。');
        rows.push(entry);
      }
      this.appendPending(rows, id);
      if (splitHashes) this.catalogChanged(id);
      done = true;
    });
    return done;
  }
  enqueueGenerated() {
    const s = this.getSnapshot(), p = s.preview;
    if (!s.modelId || s.busy || s.dirty || s.externalChange || !p?.payloadHash || s.previewStale ||
        p.protocolResourceId !== s.protocol?.resourceId || p.protocolVersion !== s.protocol?.version || p.commandId !== s.commandId ||
        (p.sendabilityKnown && !p.sendable) || (p.checksumKnown && !p.checksumValid) || !['standard', 'dynamics'].includes(p.targetType))
      return this.patch({ error: '请等待当前指令通过预览校验后再加入。' });
    const signature = previewControlSignature(p);
    const control = s.definition?.metadata?.sunwise_control;
    if (control || s.definition?.packet_format === 'sunwise_control' || 'vtcNode' in p || 'vtcControl' in p) {
      if (!signature || (control && signature !== previewControlSignature({ ...p, vtcNode: control.node, vtcControl: control })))
        return this.patch({ error: '主控指令缺少有效的节点绑定，请重新加载协议。' });
    }
    const defaultInterfaceId = s.definition?.metadata?.default_interface_id;
    this.appendPending([{ ...this.snapshotArgs(s),
      ...(defaultInterfaceId && {defaultInterfaceId}),
      ...(signature && { controlNode: p.vtcNode, controlSignature: signature }),
      key: crypto.randomUUID(), model: s.modelId, name: s.definition?.name || s.commandId, code: s.commandId,
      hash: p.payloadHash, target: p.targetType, size: p.totalBytes, semantics: 'command_payload', source: {
        kind: 'command', protocolResourceId: p.protocolResourceId, protocolVersion: p.protocolVersion,
        commandId: s.commandId, parameters: structuredClone(s.values) } }], s.modelId);
  }
  setPendingInterface(key: string, route: import('./pending.js').PendingRoute) {
    const s = this.getSnapshot(), item = s.pending.find(row => row.key === key);
    if (!item || s.busy || s.modal || item.model !== s.modelId || !route.enabled || !route.revision || !acceptsContent(route, item.semantics, item.controlNode, !!item.controlSignature) ||
        !canSendPending(item)) return;
    this.patch({ currentPending: key, error: '', pending: s.pending.map(row => row !== item ? row : {
      ...row, needsInterface: false, interfaceId: route.interfaceId, interfaceName: route.interfaceName, interfaceRevision: route.revision, selectedRouteKey: routeKey(route),
      requestId: undefined, result: undefined,
    }) });
  }
  editQueue(key: string, action: QueueEdit | number) {
    const s = this.getSnapshot();
    if (!s.busy && !s.modal) this.patch(editPending(s.pending, key, action));
  }
  removeChecked(keys: string[]) {
    const s = this.getSnapshot();
    if (!s.busy && !s.modal && keys.length) this.patch(removePending(s.pending, s.currentPending, keys));
  }
  private async checkPending(row: PendingItem, model: string) {
    const live = this.getSnapshot();
    if (live.modelId !== model || !live.pending.includes(row)) throw Error('待发区或型号已变化。');
    if (row.source.kind === 'command' && live.protocol?.resourceId === row.source.protocolResourceId && (live.dirty || live.externalChange))
      throw Error('请先保存或重新加载已修改的协议。');
    await validatePending(row, model, this.api.bind(this));
    if (this.activeId !== model) throw Error('型号已切换。');
  }
  // Row buttons never inherit the checkbox selection.
  async sendPending(key: string, expectedRevision?: string) {
    const s = this.getSnapshot();
    if (key !== s.currentPending || !s.pending.some(row => row.key === key)) return;
    await this.sendRows([key], expectedRevision);
  }

  async sendChecked(keys: string[]) {
    return this.sendRows(keys);
  }

  private async sendRows(keys: string[], expectedRevision?: string) {
    const s = this.getSnapshot();
    const sent: string[] = [];
    if (!keys.length || s.busy || s.modal || s.page !== 'catalog') return sent;
    const selected = new Set(keys);
    const rows = s.pending.filter(r => selected.has(r.key));
    const revision = this.library.windowContext?.().modelRevision;
    await this.work(rows.length > 1 ? '发送选中指令' : '发送当前指令', async id => {
      if (rows.length !== selected.size) throw Error('所选待发项已变化。');
      const current = (row: PendingItem) => {
        const live = this.getSnapshot();
        return live.modelId === id && live.page === 'catalog' && !live.modal &&
          live.currentPending === s.currentPending && live.pending.includes(row) &&
          live.communicationRevision === s.communicationRevision &&
          this.library.windowContext?.().modelRevision === revision &&
          !(row.source.kind === 'bin' && live.binSettingsDirty) &&
          !(row.source.kind === 'command' && live.protocol?.resourceId === row.source.protocolResourceId &&
            (live.dirty || live.externalChange));
      };
      // Validate the entire selection before the first write. Each prepare then
      // checks its own source version and route and receives a fresh request ID.
      for (const row of rows) {
        if (!row.interfaceId) throw Error('请先选择发送接口和封装。');
        if (!canSendPending(row)) throw Error('此项正在写入或状态待核对，请查看发令记录。');
        if (!current(row)) throw Error('待发区、接口或草稿已变化，请重新核对。');
        await this.checkPending(row, id);
      }
      for (const row of rows) {
        try {
          const state = await this.dispatchOne(row, id, () => current(row), expectedRevision ?? row.interfaceRevision);
          if (state !== 'LOCAL_UDP_WRITTEN') {
            if (rows.length > 1) throw Error(this.states.get(id)?.error || '请核对发令记录。');
            return;
          }
          sent.push(row.key);
        } catch (error) {
          if (rows.length === 1) throw error;
          throw Error('已停止批量发送，已完成 ' + sent.length + '/' + rows.length + ' 条。' +
            '「' + row.name + '」' + (error instanceof Error ? error.message : String(error)));
        }
      }
    });
    return sent;
  }

  // A catalog gesture is bound to the displayed file and route, independent of
  // both the preview selection and every checked or staged command.
  async sendCatalogBin(model: string, file: { resourceId: string; name: string; size: number; metadata: Record<string, string> }, route: PendingRoute, manuallySelected = false) {
    const s = this.getSnapshot();
    if (!model || model !== s.modelId || s.page !== 'catalog' || s.busy || s.modal || s.binSettingsDirty) return;
    const meta = file.metadata;
    const signature = controlSignature(meta);
    if (('vtcNode' in meta || 'vtcControl' in meta || 'vtcControlOverride' in meta) && !signature)
      return this.patch({ error: '主控索引绑定无效，请重新加载指令库。' });
    if (!route.interfaceId || !route.enabled || !acceptsContent(route, meta.payloadSemantics, meta.vtcNode, !!signature) || !route.revision)
      return this.patch({ error: '请先选择已启用的匹配接口。' });
    const expected = (file.resourceId === s.binId && s.binVerifiedHash) || meta.catalogHash || meta.lastVerifiedHash;
    await this.work('发送指令', async id => {
      const current = () => {
        const live = this.getSnapshot();
        return live.modelId === id && live.page === 'catalog' && !live.modal && !live.binSettingsDirty &&
          live.catalogRevision === s.catalogRevision && live.catalogFilter === s.catalogFilter &&
          live.communicationRevision === s.communicationRevision;
      };
      const result = await this.api('tc.bin.verify', { resourceId: file.resourceId, ...(expected ? { expectedVersion: expected } : {}) }, id);
      const row = pendingBin(id, file.resourceId, result);
      if (row.defaultInterfaceId !== meta.defaultInterfaceId || row.controlSignature !== signature || (expected && expected !== row.hash) || row.size !== file.size ||
          row.semantics !== (meta.payloadSemantics || 'command_payload') || row.name !== (meta.commandName || file.name) ||
          row.code !== (meta.commandCode || meta.sourceCommandId || ''))
        throw Error('指令内容或设置已变化，请刷新指令库后核对。');
      await this.dispatchOne({ ...row, interfaceId: route.interfaceId, interfaceRevision: route.revision,
        selectedRouteKey: manuallySelected ? routeKey(route) : undefined }, id, current, route.revision, route);
    });
  }

  private async dispatchOne(row: PendingItem, id: string, current: () => boolean, expectedRevision?: string, direct?: PendingRoute) {
    if (!current()) throw Error('指令、接口或草稿已变化，请重新核对。');
    const reviewRevision = this.library.windowContext?.().modelRevision;
    const requestId = crypto.randomUUID();
    const result = await this.api('tc.send.prepare', { ...pendingInput(row), requestId,
      ...(expectedRevision ? { interfaceRevision: expectedRevision } : {}) }, id);
    const req = result.request;
    if (!current() || reviewRevision !== this.library.windowContext?.().modelRevision ||
        result.status !== 'PENDING_AUTH' || req?.state !== 'PENDING_AUTH' ||
        req.requestId !== requestId || req.modelId !== id || !req.bindingMessage ||
        ((row.selectedRouteKey || row.controlSignature || req.target?.standardEnvelope === 'sunwise_control') &&
          (!req.target?.enabled || !acceptsContent(req.target, row.semantics, row.controlNode, !!row.controlSignature) ||
            (row.selectedRouteKey && routeKey(req.target) !== row.selectedRouteKey))) ||
        req.targetType !== row.target || req.logicalPayloadHash !== row.hash || req.semantics !== row.semantics ||
        (row.source.kind === 'bin' && ((req.commandId || '') !== row.code || (req.commandName && req.commandName !== row.name))) ||
        (direct && (!req.target?.enabled || routeKey(req.target) !== routeKey(direct) ||
          (direct.interfaceId && req.target.interfaceName !== direct.interfaceName))) ||
        (expectedRevision && req.target?.revision !== expectedRevision) ||
        (row.interfaceId && (req.target?.interfaceId !== row.interfaceId || req.target?.revision !== row.interfaceRevision)) ||
        (row.source.kind === 'command' && (req.protocolResourceVersion !== row.source.protocolVersion ||
          req.commandId !== row.source.commandId))) {
      if (result.status === 'PENDING_AUTH' && req?.requestId === requestId && req?.modelId === id)
        await this.api('tc.command.abort', { requestId }, id);
      throw Error('发送内容、接口或所选指令已变化，未发送。');
    }
    // The pending row already displays the chosen route. Keep the extra review
    // for catalog sends, where the operator has not staged this exact item.
    if (direct && (row.selectedRouteKey || row.controlSignature || req.target?.standardEnvelope === 'sunwise_control')) {
      this.patch({ modal: { kind: 'send', request: req, routeReview: true, reviewRevision,
        communicationRevision: this.getSnapshot().communicationRevision } }, id);
      return;
    }
    const stillCurrent = () => current() && reviewRevision === this.library.windowContext?.().modelRevision &&
      !(Date.now() >= req.binding?.expiresUtcMs);
    const finish = (response?: TcResult) => {
      const receipt = response?.request;
      const state = response?.status !== 'STATE_UNCERTAIN' && receipt?.requestId === requestId && receipt.modelId === id &&
        receipt.logicalPayloadHash === row.hash && receipt.bindingMessage === req.bindingMessage &&
        receipt.payloadHash === req.payloadHash && receipt.state &&
        (receipt.state !== 'LOCAL_UDP_WRITTEN' || ['OK', 'EXISTING_REQUEST', 'LOCAL_UDP_WRITTEN'].includes(response!.status))
        ? receipt.state : 'STATE_UNCERTAIN';
      if (direct) {
        this.patch({ eventsCollapsed: false }, id);
        return state;
      }
      const pending = this.states.get(id)!.pending.map(item => item === row ? { ...item, requestId, result: state } : item);
      this.patch({ pending, ...(state !== 'LOCAL_UDP_WRITTEN' && { eventsCollapsed: false }) }, id);
      return state;
    };
    try {
      if (!stillCurrent()) throw Error('指令、接口已变化或请求过期，请重新核对。');
      const response = await this.request('confirm_send', { requestId, bindingMessage: req.bindingMessage, decision: 'approve' }, id, undefined, stillCurrent);
      const state = finish(response);
      if (state === 'LOCAL_SEND_FAILED') this.patch({ error: row.name + ' 写入失败。' + (response.request?.error || '') }, id);
      else if (state !== 'LOCAL_UDP_WRITTEN') this.patch({ error: state === 'STATE_UNCERTAIN'
        ? uncertainSendMessage : '请核对发令记录，本次不会自动重发。' }, id);
      return state;
    } catch (error) {
      // Recover the same request after a lost reply. Never issue a second write.
      let response;
      try {
        response = await this.api('tc.command.status', { requestId }, id);
        if (response.request?.state === 'PENDING_AUTH') response = await this.api('tc.command.abort', { requestId }, id);
      } catch { response = undefined; }
      const state = finish(response);
      if (state === 'STATE_UNCERTAIN') throw Error(uncertainSendMessage, { cause: error });
      if (state !== 'LOCAL_UDP_WRITTEN') throw error;
      return state;
    }
  }
  async transferPending(keys: string[], testing: TestBridge, destination: ReturnType<TestBridge['commandDestination']>) {
    const s = this.getSnapshot(), selected = new Set(keys), rows = s.pending.filter(row => selected.has(row.key));
    await this.work('核对待发指令', async id => {
      if (!rows.length || rows.length !== selected.size) throw Error('所选待发项已变化。');
      for (const row of rows) {
        try { await this.checkPending(row, id); }
        catch (error) { throw Error('「' + row.name + '」' + String(error)); }
      }
      const expected = await destination;
      const latest = await testing.commandDestination();
      if (this.activeId !== id || latest.modelId !== id || JSON.stringify(latest) !== JSON.stringify(expected)) throw Error('目标细则已变化，请取消后重新选择。');
      const result = await testing.addCommands(rows.map(pendingStep), expected);
      if (!result.ok) throw Error(result.error);
      this.patch({ modal: null, notice: '已转入 ' + result.count + ' 个步骤。' }, id);
    });
  }
  async prepareSend(source: 'command' | 'bin' = 'command') {
    const s = this.getSnapshot(); if (s.dirty || source === 'bin' && s.binSettingsDirty) return this.patch({ error: source === 'bin' ? '请先保存 BIN 设置，再准备发送。' : '请先保存协议库修改，再准备发送。' });
    if (source === 'bin' ? !s.binId : !s.protocol || !s.commandId) return this.patch({ error: source === 'bin' ? '请先从 BIN 页选择要发送审核的文件。' : '请先在指令生成页选择一条指令。' });
    const reviewRevision = this.library.windowContext?.().modelRevision;
    await this.work('准备发送审核', async id => { const input = source === 'bin' ? { resourceId: s.binId, ...(s.binVerifiedHash ? { expectedVersion: s.binVerifiedHash } : {}) } : { protocolResourceId: s.protocol?.resourceId, commandId: s.commandId, parameters: s.values, targetType: s.definition?.target_type, ...(s.preview && !s.previewStale ? { expectedPayloadHash: s.preview.payloadHash } : {}) }; const result = await this.api('tc.send.prepare', { ...input, requestId: crypto.randomUUID() }, id); this.patch({ modal: { kind: 'send', request: result.request, checked: false, reviewRevision } }, id); });
  }
  async reviewRequest(requestId: string) {
    const reviewRevision = this.library.windowContext?.().modelRevision;
    await this.work('读取发送请求', async id => { const result = await this.api('tc.command.status', { requestId }, id); this.patch({ modal: { kind: 'send', request: result.request, checked: false, reviewRevision } }, id); }); }
  private reviewedResult(id: string, modal: NonNullable<TcState['modal']>, result: TcResult) {
    const req = modal.request, receipt = result.request;
    // A mismatched receipt must not replace the reviewed packet or update another queue row.
    const matched = (result.status !== 'STATE_UNCERTAIN' || receipt?.state === 'STATE_UNCERTAIN') &&
      receipt?.requestId === req.requestId && receipt?.modelId === id &&
      receipt?.logicalPayloadHash === req.logicalPayloadHash && receipt?.payloadHash === req.payloadHash &&
      receipt?.bindingMessage === req.bindingMessage &&
      (receipt?.state !== 'LOCAL_UDP_WRITTEN' || ['OK', 'EXISTING_REQUEST', 'LOCAL_UDP_WRITTEN'].includes(result.status));
    const state = matched && receipt?.state ? receipt.state : 'STATE_UNCERTAIN';
    const written = state === 'LOCAL_UDP_WRITTEN';
    const pending = this.states.get(id)!.pending.map(item => item.key === modal.pendingKey
      ? { ...item, requestId: req.requestId, result: state } : item);
    this.patch({ pending, ...(state === 'CANCELLED' ? {} : { eventsCollapsed: false }),
      modal: state === 'CANCELLED' || (modal.routeReview && written) ? null :
        { kind: 'send-result', request: matched ? { ...receipt, state } : { ...req, state }, result: state },
      notice: state === 'CANCELLED' ? '已取消，可重新选择接口。' :
        state === 'STATE_UNCERTAIN' ? uncertainSendMessage :
        written ? '本机 UDP 已写入；设备执行结果未知。' : '请求状态：' + state }, id);
    return state;
  }
  async cancelSend(expectedRequestId?: string) {
    const modal = this.getSnapshot().modal;
    if (!modal?.request || (expectedRequestId && expectedRequestId !== modal.request.requestId)) return;
    await this.work('取消发送请求', async id => {
      const result = await this.api('tc.command.abort', { requestId: modal.request.requestId }, id);
      this.reviewedResult(id, modal, result);
    });
  }
  async confirmSend(decision: 'approve' | 'deny', expectedRequestId?: string) {
    const s = this.getSnapshot(), modal = s.modal, request = modal?.request;
    if (modal?.kind !== 'send' || request?.state !== 'PENDING_AUTH' ||
        (expectedRequestId && expectedRequestId !== request.requestId)) return;
    await this.work('提交审核结果', async id => {
      if (decision === 'approve' && modal.reviewRevision !== this.library.windowContext?.().modelRevision)
        throw Error('审核期间型号已变更，请取消本次请求并重新核对。');
      if (modal.routeReview && decision === 'approve') {
        if (!expectedRequestId) throw Error('请核对当前请求后再发送。');
        if (Date.now() >= request.binding?.expiresUtcMs) throw Error('发送请求已过期，请取消后重新核对。');
        if (request.modelId !== id || modal.communicationRevision !== s.communicationRevision ||
            (modal.pendingKey && (s.currentPending !== modal.pendingKey || !s.pending.some(row =>
              row.key === modal.pendingKey && row.hash === request.logicalPayloadHash && canSendPending(row)))))
          throw Error('指令或接口已改变，请取消后重新核对。');
      }
      try {
        const result = await this.request('confirm_send', {
          requestId: request.requestId, bindingMessage: request.bindingMessage, decision,
        }, id, undefined, () => {
          const live = this.getSnapshot();
          return live.modal === modal && (decision === 'deny' ||
            (live.communicationRevision === s.communicationRevision && live.pending === s.pending &&
              live.currentPending === s.currentPending && !(Date.now() >= request.binding?.expiresUtcMs)));
        });
        this.reviewedResult(id, modal, result);
      } catch (error) {
        try {
          const current = await this.api('tc.command.status', { requestId: request.requestId }, id);
          const state = this.reviewedResult(id, modal, current);
          if (modal.routeReview && state === 'LOCAL_UDP_WRITTEN') return;
        } catch {
          this.reviewedResult(id, modal, { status: 'STATE_UNCERTAIN' });
        }
        throw error;
      }
    });
  }
}
