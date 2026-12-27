import { appendProtocol, combineProtocols, type PacketConflictAction } from './batch-exchange.js';
import { mergePacket, renumberPacketConflicts } from './packet-exchange.js';
import { offsetDefinitions } from './eds-offset.js';
import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { destinationDirectory, type SaveLocations, type SaveLocationGroup } from './save-locations.js';
import type { TmCall, TmResult } from './remote.js';
import { applyEditorOperation, nextTelemetryId, rewriteProtocolReferences, type EditorIssue, type EditorOperation } from '../../vtsuite-telemetry/src/editor-operations.js';
import type { IssueSeverity, ProtocolIssue } from './issue-panel.js';
import { newTelemetryProtocol } from '../../vtsuite-telemetry/src/protocol-defaults.js';
import { telemetrySearch } from './telemetry-search.js';
import { currentValueHint, LiveValueCache, type LiveValue } from './live-value-cache.js';
import type { TelemetryBrowseRequest, HistoryReplayDisplaySession, HistoryReplayPosition, HistoryReplayRestoreResult } from '../../vtsuite-library-ui/src/workbench.js';
export type Definition = Record<string, any>;
export interface Reference { sourceId: string; packetId: string; telemetryId: string }
export const identity = (d: Definition): Reference => ({ sourceId: String(d.identity?.sourceId ?? d.sourceId ?? d.sourceIds?.[0] ?? ''), packetId: String(d.identity?.packetId ?? d.packetId ?? d.packetBindings?.[0]?.packetId ?? ''), telemetryId: String(d.identity?.telemetryId ?? d.id ?? d.telemetryId ?? '') });
export function definitionReferences(d: Definition): Reference[] { const telemetryId = String(d.id ?? d.telemetryId ?? d.identity?.telemetryId ?? ''); const bindings = d.packetBindings?.length ? d.packetBindings : [{ packetId: d.packetId ?? '', sourceId: d.sourceId ?? '' }]; const refs: Reference[] = bindings.flatMap((b: Definition) => (b.sourceId ? [b.sourceId] : d.sourceIds?.length ? d.sourceIds : [d.identity?.sourceId ?? '']).map((sourceId: string) => ({ sourceId, packetId: String(b.packetId ?? ''), telemetryId }))); return [...new Map(refs.map(r => [refKey(r), r])).values()]; }
export function indexDefinitions(definitions: Definition[]) {
  const index = new Map<string, Definition>();
  for (const definition of definitions) {
    for (const ref of definitionReferences(definition)) {
      const key = refKey(ref);
      if (!index.has(key)) index.set(key, definition);
      for (const alias of definition.aliases ?? []) {
        const aliasKey = refKey({ ...ref, telemetryId: alias });
        if (!index.has(aliasKey)) index.set(aliasKey, definition);
      }
    }
  }
  return index;
}
export function matchesReference(d: Definition, ref: Reference) { return (String(d.id) === ref.telemetryId || d.aliases?.includes(ref.telemetryId)) && definitionReferences(d).some(r => r.sourceId === ref.sourceId && r.packetId === ref.packetId); }
const storedDefinition = (definition: Definition) => { const result = structuredClone(definition); delete result.identity; delete result.index; return result; };
export const refKey = (r: Reference) => JSON.stringify([r.sourceId, r.packetId, r.telemetryId]);
export const PACKET_PAGE_PREFIX = 'packet:';
export const packetPageId = (packetKey: string) => PACKET_PAGE_PREFIX + packetKey;
export const packetKeyFromPageId = (pageId: string): string | undefined =>
  pageId.startsWith(PACKET_PAGE_PREFIX) ? pageId.slice(PACKET_PAGE_PREFIX.length) : undefined;
export function packetKey(ref: { sourceId: string; packetId: string }, definition: Definition) {
  return JSON.stringify([ref.sourceId, ref.packetId, ref.packetId ? '' : definition.subsystem ?? '']);
}
// The same definition can belong to different packets. Resolve the display
// labels from the selected binding, never by telemetry ID alone.
export function selectionLabels(state: Pick<TmState, 'protocol'>) {
  const active = state.protocol?.setMetadata ?? state.protocol?.protocol;
  const sources = new Map<string, string>();
  const packets = new Map<string, Map<string, string>>();
  const add = (id: string, protocol?: Definition) => packets.set(id, new Map(
    (protocol?.telemetryModel?.packets ?? []).map((packet: Definition) => [String(packet.id), String(packet.name || '')])));
  add('', active);
  for (const source of active?.sources ?? []) {
    sources.set(source.sourceId, source.groupName || source.protocol?.protocolName || '');
    add(source.sourceId, source.protocol);
  }
  return (definition: Definition, ref = identity(definition)) => {
    const names = packets.get(ref.sourceId) ?? (!sources.size ? packets.get('') : undefined);
    const packetName = names?.get(ref.packetId) || definition.packetName || definition.subsystem;
    const sourceName = sources.get(ref.sourceId) || definition.sourceName;
    return { ...(packetName ? { packetName } : {}), ...(sourceName ? { sourceName } : {}) };
  };
}
export function collectPacketGroups(state: Pick<TmState, 'protocol' | 'definitions'>) {
  const active = state.protocol?.setMetadata ?? state.protocol?.protocol;
  const groups = new Map<string, Map<string, { name: string; count: number }>>();
  for (const source of active?.sources ?? []) groups.set(source.sourceId, new Map());
  const packetNames = (protocol?: Definition) => new Map<string, string>(
    (protocol?.telemetryModel?.packets ?? []).map((packet: Definition) => [packet.id, packet.name]));
  const names = new Map<string, Map<string, string>>([['', packetNames(active)]]);
  for (const source of active?.sources ?? []) names.set(source.sourceId, packetNames(source.protocol));
  for (const definition of state.definitions) {
    for (const ref of definitionReferences(definition)) {
      const key = packetKey(ref, definition), group = groups.get(ref.sourceId) ?? new Map();
      const existing = group.get(key);
      if (existing) existing.count++;
      else group.set(key, { name: names.get(ref.sourceId)?.get(ref.packetId) || definition.subsystem || '未命名分包', count: 1 });
      groups.set(ref.sourceId, group);
    }
  }
  for (const [sourceId, group] of groups) {
    const ordered = [...(names.get(sourceId)?.keys() ?? [])];
    const rank = new Map(ordered.map((id, index) => [id, index]));
    const orderOf = (key: string) => { const [, packetId] = JSON.parse(key); return rank.get(packetId) ?? ordered.length; };
    groups.set(sourceId, new Map([...group].sort(([left], [right]) => orderOf(left) - orderOf(right))));
  }
  return groups;
}
export function packetPageTitles(state: Pick<TmState, 'protocol' | 'definitions'>): Map<string, string> {
  const active = state.protocol?.setMetadata ?? state.protocol?.protocol;
  const sources = active?.sources ?? [];
  const sourceNames = new Map<string, string>(
    sources.map((source: Definition) => [String(source.sourceId ?? ''), String(source.groupName || source.protocol?.protocolName || source.sourceId || '')]),
  );
  const groups = collectPacketGroups(state);
  const nameSources = new Map<string, Set<string>>();
  for (const [sourceId, packets] of groups) {
    for (const packet of packets.values()) {
      const owners = nameSources.get(packet.name) ?? new Set<string>();
      owners.add(sourceId);
      nameSources.set(packet.name, owners);
    }
  }
  const titles = new Map<string, string>();
  for (const [sourceId, packets] of groups) {
    const prefix = sourceNames.get(sourceId) || sourceId;
    for (const [key, packet] of packets) {
      const ambiguous = (nameSources.get(packet.name)?.size ?? 0) > 1 && Boolean(prefix);
      titles.set(packetPageId(key), ambiguous ? `${prefix} / ${packet.name}` : packet.name);
    }
  }
  return titles;
}
export interface Page { id: string; name: string; references: Reference[]; layout?: Record<string, any>; order?: number; saved: boolean; dirty?: boolean; revision: string; protocolResourceId?: string }
export interface WorkspaceDockPreference { primary: string; rightPages: string[]; activeRight?: string; detached: string[]; splitRatio: number }
export interface VisibleWindowHint {
  prefetchReferences?: Reference[];
  viewportRevision?: string;
  startIndex?: number;
  endIndex?: number;
  totalRows?: number;
}
export interface PlotSample { time: number; timeNs: string; batchSequence: string; gapBefore?: boolean; values: Record<string, number>; rawValues: Record<string, string>; quality: Record<string, string>; sourceChannels: Record<string, string> }
export function plotEngineeringValue(item: Definition): number | undefined {
  if (!item.hasData || item.quality !== 'VALID') return undefined;
  const value = item.engineeringValue;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const integer = BigInt(value);
    if (integer >= BigInt(Number.MIN_SAFE_INTEGER) && integer <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(integer);
  }
  return undefined;
}
export function appendSampleBatches(existing: PlotSample[], batches: Definition[], originNs?: string, gap = false) {
  const origin = originNs ? BigInt(originNs) : batches.length ? BigInt(String(batches[0].timestampNs)) : 0n;
  const output = [...existing];
  for (const [batchIndex, batch] of batches.entries()) {
    const timestampNs = String(batch.timestampNs ?? '');
    if (!/^\d+$/.test(timestampNs)) continue;
    const values: Record<string, number> = {}, rawValues: Record<string, string> = {}, quality: Record<string, string> = {}, sourceChannels: Record<string, string> = {};
    for (const sample of batch.samples ?? []) {
      const reference = sample.identity ?? sample.reference;
      if (!reference) continue;
      const key = refKey(reference);
      quality[key] = String(sample.quality ?? 'UNKNOWN');
      sourceChannels[key] = String(sample.sourceChannel ?? batch.sourceChannel ?? '');
      if (sample.rawValue !== undefined) rawValues[key] = String(sample.rawValue);
      if (sample.quality === 'VALID' && sample.engineeringValue !== undefined) {
        const value = plotEngineeringValue({hasData:true,quality:'VALID',engineeringValue:sample.engineeringValue});
        if (value !== undefined) values[key] = value;
      }
    }
    output.push({ time: Number(BigInt(timestampNs) - origin) / 1e6, timeNs: timestampNs, batchSequence: String(batch.batchSequence ?? ''), gapBefore: gap && batchIndex === 0, values, rawValues, quality, sourceChannels });
  }
  return { samples: output, originNs: origin.toString() };
}
interface ActiveSelection extends TelemetryBrowseRequest {
  keys: string[];
  catalog: Map<string, Definition>;
  archivedKeys?: Set<string>;
  protocolVersion?: string;
  protocolId?: string;
  message?: string;
}

export interface TmState {
  modelId: string; resources: Definition[]; libraryCategories: string[]; packetOrganizations?: Record<string, any>; saveLocations: SaveLocations; protocol?: TmResult; definitions: Definition[]; originals: Definition[]; metadata?: Definition; originalMetadata?: Definition;
  editor?: ProtocolDraft; editorFocus?: { rowIndex: number; field?: string; edit?: boolean; packetId?: string }; recentPageId?: string; page: string; packet: string; comparison?: { left: string; right: string }; query: string; selected: string[]; activeCell?: { key: string; column: string }; values: Record<string, Definition>; historyReplay: boolean; paused: boolean; twoColumns: boolean; autoUpdateFollowing: boolean;
  selectionRequest?: ActiveSelection;
  packetNavigation?: { page: string; rowKey?: string };
  dirty: boolean; editorIssues: EditorIssue[]; externalChange: boolean; busy: string; error: string; notice: string; status?: TmResult; pages: Page[]; workspaceDock?: WorkspaceDockPreference; dockRevision?: number; workspaceDockLoaded: boolean; plotStreams: Record<string, { samples: PlotSample[]; originNs?: string; cursor?: string; gap?: boolean; streamEpoch?: string }>; plotReferences: Reference[]; plotSamples: PlotSample[]; plotType: 'time' | 'step' | 'xy' | 'xyz'; plotTemplates: any[]; tableDisplay: Definition; agentExpanded: boolean; modal: { kind: string; [key: string]: any } | null;
}
export type PacketDestination = { packetId: string; name: string; replace: boolean };
type ProtocolDraft = Pick<TmState, 'protocol' | 'definitions' | 'originals' | 'metadata' | 'originalMetadata' | 'dirty' | 'editorIssues'> & { importDraft?: TmResult; sourceName?: string; isNew?: boolean; offsetError?: string; offsetText?: string;
  importTarget?: { resourceId: string; base: ProtocolDraft; previousOffset: number; packet?: PacketDestination; actions?: Record<string, PacketConflictAction>; replaceFlat?: boolean };
  packetImport?: PacketDestination & { parent: ProtocolDraft } };

export function packetDestination(editor?: ProtocolDraft) {
  return editor?.importTarget?.packet ?? editor?.packetImport;
}

// A multi-packet workbook and a multi-file batch retain their individual packet routes.
function workbookDestination(editor: ProtocolDraft, base: ProtocolDraft): PacketDestination | undefined {
  if (!editor.sourceName || !/\.xlsx$/i.test(editor.sourceName) || editor.importDraft?.sourceNames?.length > 1) return;
  const packets: Definition[] = editor.metadata?.telemetryModel?.packets ?? [];
  if (packets.length > 1 || (!packets.length && new Set(editor.definitions.map(d => d.subsystem).filter(Boolean)).size > 1)) return;
  const name = packets[0]?.name?.trim() || editor.sourceName.replace(/\.xlsx$/i, '');
  const existing: Definition[] = base.metadata?.telemetryModel?.packets ?? [];
  const matches = existing.filter(p => (packets[0]?.id && packets[0].id === p.id) || (p.name || p.id) === name);
  return { packetId: matches.length === 1 ? matches[0].id : '', name, replace: false };
}

const initial = (modelId: string): TmState => ({ modelId, resources: [], libraryCategories: [], saveLocations: {}, definitions: [], originals: [], page: 'live', packet: '', query: '', selected: [], values: {}, historyReplay: false, paused: false, twoColumns: true, autoUpdateFollowing: false, dirty: false, editorIssues: [], externalChange: false, busy: '', error: '', notice: '', pages: [], workspaceDockLoaded: false, plotStreams: {}, plotReferences: [], plotSamples: [], plotType: 'time', plotTemplates: [], tableDisplay: {}, agentExpanded: false, modal: null });
export class TelemetryController {
  addToMonitoring?: (definitions: Definition[]) => void;
  testingSelection?: () => import('../../vtsuite-library-ui/src/workbench.js').VTSuiteWorkbench['testing'];
  historySelection?: () => import('../../vtsuite-library-ui/src/workbench.js').VTSuiteWorkbench['history'];
  private readonly restoredViews = new Set<string>();
  private readonly plotEdits = new Map<string, () => Promise<void>>();

  registerPlotEdits(modelId: string, pageId: string, flush: () => Promise<void>) {
    const key = JSON.stringify([modelId, pageId]);
    this.plotEdits.set(key, flush);
    return () => { if (this.plotEdits.get(key) === flush) this.plotEdits.delete(key); };
  }

  async flushPageEdits(page: Page) {
    const modelId = this.selectedId;
    const flush = this.plotEdits.get(JSON.stringify([modelId, page.id]));
    if (flush) {
      if (this.getSnapshot().error) this.patch({ error: '' }, modelId);
      await flush();
      if (this.getSnapshot().error) return undefined;
    }
    if (modelId !== this.selectedId) return undefined;
    return this.getSnapshot().pages.find(item => item.id === page.id);
  }

  private states = new Map<string, TmState>(); private empty = initial(''); private listeners = new Set<() => void>(); private off: () => void; private selectedId: string;
  private visibleReferences = new Map<string, { modelId: string; visible: Reference[]; prefetch: Reference[]; revision: string }>();
  private valueCaches = new Map<string, LiveValueCache>();
  private valueRequestMetrics = new Map<string, { requests: number; returnedItems: number; responseBytes: number; latencyMs: number[] }>();
  private valueFlights = new Map<string, Promise<Set<string>>>();
  private valueAbort = new Map<string, AbortController>();
  private historyReplaySessions = new Map<string, {
    token: object;
    protocolKey: string;
    previousValues: Record<string, Definition>;
    previousPage: string;
  }>();
  private pendingValues = new Set<string>();
  private viewportRevision = new Map<string, number>();
  private laneFlights = new Map<string, Map<string, Promise<void>>>();
  private laneLastRun = new Map<string, Map<string, number>>();
  private disposed = false;
  private stamps = new Map<string, string>(); private resourceSync = new Map<string,string>(); private plotCursors = new Map<string,Map<string,string>>(); private plotOrigins = new Map<string,Map<string,string>>(); private activePlotPages = new Map<string,Set<string>>(); private issueRequest = 0;
  private readonly valueCacheCapacity = 12000;
  private panelOwned: boolean;
  // Independent of cached model snapshots, paused tables and historical replay.
  private receiving?: boolean;
  private readonly receptionMaxAge = 8000;
  private receptionAt = 0;
  private receptionRequest = 0;
  private detachedRead?: AbortController;
  private detachedReadAt = -Infinity;
  getReception = () => this.receiving;
  private setReception(value: unknown) {
    const next = typeof value === 'boolean' ? value : undefined;
    this.receptionAt = Date.now();
    if (this.receiving === next) return;
    this.receiving = next;
    this.emit();
  }
  async readReception(method: 'tm.runtime.status' | 'tm.source.status', modelId: string, signal?: AbortSignal) {
    // Ignore requests started by a previous model's source editor after a handoff.
    if (modelId !== this.selectedId || !(this.isPanelOwner() || (signal && signal === this.detachedRead?.signal)))
      return this.request(method, {}, modelId, signal);
    const id = ++this.receptionRequest;
    const started = Date.now();
    const current = () => !this.disposed && id === this.receptionRequest && modelId === this.selectedId && !signal?.aborted;
    try {
      const status = await this.request(method, {}, modelId, signal);
      if (current()) this.setReception(status.status === 'OK' && Date.now() - started <= this.receptionMaxAge
        ? status.running : undefined);
      return status;
    } catch (error) {
      if (current()) this.setReception(undefined);
      throw error;
    }
  }
  // Reuse the owner's status updates. Only a detached panel needs a read-only
  // status check from the main navigation rail, never a second workspace poll.
  checkReception() {
    const now = Date.now();
    if (now - this.receptionAt > this.receptionMaxAge && this.receiving !== undefined) this.setReception(undefined);
    if (this.disposed || this.standalone || this.panelOwned || !this.selectedId) return;
    const ready = this.library.detachedWindow?.('vtsuite-telemetry')?.ready;
    if (!ready || (this.detachedRead && now - this.detachedReadAt > this.receptionMaxAge)) {
      this.detachedRead?.abort();
      this.detachedRead = undefined;
      this.setReception(undefined);
      return;
    }
    if (this.detachedRead || now - this.detachedReadAt < 1500) return;
    this.detachedReadAt = now;
    const read = this.detachedRead = new AbortController();
    return this.readReception('tm.source.status', this.selectedId, read.signal)
      .catch(() => { /* Unknown until the next successful read. */ })
      .finally(() => { if (read === this.detachedRead) this.detachedRead = undefined; });
  }
  private viewEpoch = 0;
  private readonly preferenceWrites = new Map<string, Promise<void>>();
  isPanelOwner() { return this.panelOwned && !this.disposed; }
  windowGuard() {
    if (!this.isPanelOwner()) return;
    const state = this.getSnapshot();
    if (state.busy) return '遥测操作尚未完成，请稍后再试。';
    if (state.dirty || state.editor?.dirty || state.editor?.importDraft) return '请先保存或放弃遥测协议草稿。';
    if (state.historyReplay || state.selectionRequest) return '请先结束遥测回放或变量选择。';
  }
  async flushPreferences() {
    // Switching models does not cancel an already submitted write.
    while (this.preferenceWrites.size) await Promise.all(this.preferenceWrites.values());
  }
  async savePlotTemplates(modelId: string, templates: Definition[]) {
    const epoch = this.viewEpoch;
    if (!modelId || !this.activeView(modelId, epoch)) return false;
    const plotTemplates = structuredClone(templates);
    try { await this.savePreferences(modelId, { plotTemplates }); }
    catch (error) {
      if (this.activeView(modelId, epoch)) throw error;
      return false;
    }
    if (!this.activeView(modelId, epoch)) return false;
    this.patch({ plotTemplates }, modelId);
    return true;
  }
  private savePreferences(modelId: string, preferences: Definition) {
    const pending = this.preferenceWrites.get(modelId);
    const save = async () => {
      if (pending) await pending.catch(() => {});
      await this.request('tm.preferences.update', { preferences }, modelId);
    };
    const write = save().finally(() => {
      if (this.preferenceWrites.get(modelId) === write) this.preferenceWrites.delete(modelId);
    });
    this.preferenceWrites.set(modelId, write);
    return write;
  }
  private activeView(modelId: string, epoch: number) {
    return this.isPanelOwner() && this.selectedId === modelId && epoch === this.viewEpoch;
  }
  private resetReads(id: string) {
    this.viewEpoch++;
    this.bumpViewport(id);
    this.valueAbort.get(id)?.abort();
    this.valueFlights.delete(id);
    this.valueCaches.get(id)?.clear();
    this.valueCaches.delete(id);
    this.pendingValues.delete(id);
    this.plotCursors.delete(id);
    this.plotOrigins.delete(id);
    this.laneLastRun.delete(id);
    this.laneFlights.delete(id);
    for (const [key, viewport] of this.visibleReferences)
      if (viewport.modelId === id) this.visibleReferences.delete(key);
  }
  constructor(readonly library: LibraryController, readonly call: TmCall, private readonly standalone = false) {
    const initialSnapshot = library.getSnapshot() as ReturnType<LibraryController['getSnapshot']> & { directoryRevision?: number };
    this.selectedId = initialSnapshot.selectedId;
    let lastDirectoryRevision = initialSnapshot.directoryRevision;
    this.panelOwned = library.isPanelOwner?.('vtsuite-telemetry') ?? true;
    let handoff = standalone || !!library.detachedWindow?.('vtsuite-telemetry');
    this.off = library.subscribe(() => {
      const snapshot = library.getSnapshot() as ReturnType<LibraryController['getSnapshot']> & { directoryRevision?: number };
      const id = snapshot.selectedId;
      const owns = library.isPanelOwner?.('vtsuite-telemetry') ?? true;
      const transferred = owns !== this.panelOwned;
      if (!owns && (transferred || library.detachedWindow?.('vtsuite-telemetry'))) handoff = true;
      const dirChanged = snapshot.directoryRevision !== lastDirectoryRevision;
      if (dirChanged) lastDirectoryRevision = snapshot.directoryRevision;
      if (id === this.selectedId && !transferred) {
        if (dirChanged && owns && id) void this.refresh();
        return;
      }
      const previousId = this.selectedId, old = this.states.get(previousId);
      this.panelOwned = owns;
      this.receptionRequest++;
      this.receiving = undefined;
      this.detachedRead?.abort();
      this.detachedRead = undefined;
      this.detachedReadAt = -Infinity;
      this.resetReads(previousId);
      if (old) this.states.set(previousId, { ...old, selectionRequest: undefined, values: {}, plotSamples: [], plotStreams: {} });
      this.selectedId = id;
      if (transferred && owns && id && handoff) {
        // Reattach to the live runtime. A remembered workspace must never reopen
        // a protocol the other window has just unloaded.
        this.restoredViews.add(id);
        const current = this.getSnapshot();
        const keepDraft = current.editor?.dirty || current.editor?.importDraft || current.dirty || current.historyReplay;
        this.states.set(id, { ...current, ...(keepDraft ? {} : {
          // An old protocol may have been unloaded while this panel was hidden.
          // Wait for the runtime snapshot before requesting any of its samples.
          protocol: undefined, status: undefined, metadata: undefined, originalMetadata: undefined,
          definitions: [], originals: [], plotReferences: [], editorIssues: [], externalChange: false,
          page: 'live', editor: undefined, editorFocus: undefined, packet: '', packetNavigation: undefined,
          selected: [], activeCell: undefined, comparison: undefined, modal: null,
        }), workspaceDockLoaded: false, workspaceDock: undefined,
          dockRevision: (current.dockRevision ?? 0) + 1, values: {}, plotSamples: [], plotStreams: {} });
      }
      this.emit();
      old?.selectionRequest?.cancelled(false);
      if (owns) {
        void this.refresh();
        if (transferred) void this.poll();
      }
    });
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  getSnapshot = () => { if (!this.selectedId) return this.empty; if (!this.states.has(this.selectedId)) this.states.set(this.selectedId, initial(this.selectedId)); return this.states.get(this.selectedId)!; };
  private emit() { for (const listener of this.listeners) listener(); }
  patch(value: Partial<TmState>, modelId = this.selectedId) { if (!modelId) { this.empty = { ...this.empty, ...value }; } else {
    const current = this.states.get(modelId) ?? initial(modelId);
    const next = { ...current, ...value };
    if (value.page && next.pages.some(page => page.id === value.page)) next.recentPageId = value.page;
    const request = next.selectionRequest;
    if (request && (next.protocol?.version !== request.protocolVersion ||
        next.protocol?.resourceId !== request.protocolId || next.definitions !== current.definitions || next.historyReplay)) {
      next.selectionRequest = undefined;
      this.states.set(modelId, next);
      this.emit();
      request.cancelled();
      return;
    }
    this.states.set(modelId, next);
  } this.emit(); }
  async request(method: string, args: Record<string, unknown> = {}, modelId = this.selectedId, signal?: AbortSignal) { const result = await this.call('api', JSON.parse(JSON.stringify({ ...args, modelId, method })), signal); if (!['OK', 'VALIDATION_FAILED', 'IMPORT_REVIEW_REQUIRED', 'REVIEW_REQUIRED'].includes(result.status)) throw new Error(result.message ?? result.status); return result; }
  async run(label: string, action: () => Promise<void>) { this.patch({ busy: label, error: '', notice: '' }); try { await action(); } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }); } finally { this.patch({ busy: '' }); } }
  async refresh() {
    const modelId = this.selectedId;
    if (!modelId || !this.isPanelOwner()) return;
    const epoch = this.viewEpoch;
    try {
      const preferencesTask = this.request('tm.preferences.get', {}, modelId);
      const restore = preferencesTask.then(result => this.activeView(modelId, epoch) ? this.restoreWorkspaceView(modelId, result.preferences?.workspaceView) : undefined);
      const [resources, pages, preferences, categories] = await Promise.all([this.request('tm.protocol.list', {}, modelId), this.request('tm.page.list', {}, modelId), preferencesTask, this.request('tm.library.category.list', {}, modelId), restore]);
      const resourceItems = [...(resources.items ?? resources.protocols ?? [])];
      let nextOffset = resources.nextOffset;
      while (nextOffset != null) { const page = await this.request('tm.protocol.list', { offset: nextOffset, limit: 200 }, modelId); resourceItems.push(...(page.items ?? [])); if (page.nextOffset === nextOffset) throw new Error('协议资源分页没有前进。'); nextOffset = page.nextOffset; }
      if (!this.activeView(modelId, epoch)) return;
      const current = this.getSnapshot();
      const savedPage = preferences.preferences?.workspaceDock?.primary;
      const availablePages: Page[] = pages.pages ?? pages.items ?? [];
      const restorePage = !current.workspaceDockLoaded && current.page === 'live' && savedPage &&
        availablePages.some(page => page.id === savedPage && page.saved && !page.dirty);
      this.patch({ ...(restorePage ? {page: savedPage} : {}), packetOrganizations: preferences.preferences?.packetOrganizations ?? {}, saveLocations: preferences.preferences?.saveLocations ?? {}, resources: resourceItems, libraryCategories: categories.categories ?? [], pages: availablePages, workspaceDock: preferences.preferences?.workspaceDock, workspaceDockLoaded: true, autoUpdateFollowing: !!preferences.preferences?.autoUpdateFollowing, plotTemplates: preferences.preferences?.plotTemplates ?? [], tableDisplay: preferences.preferences?.tableDisplay ?? {}, twoColumns: preferences.preferences?.tableDisplay?.twoColumns ?? this.states.get(modelId)?.twoColumns ?? true }, modelId);
    } catch (error) {
      if (this.activeView(modelId, epoch)) this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId);
    }
  }
  private async restoreWorkspaceView(modelId: string, view?: Definition) {
    if (this.disposed || modelId !== this.selectedId || this.restoredViews.has(modelId)) return;
    const epoch = this.viewEpoch;
    const initialView = this.getSnapshot();
    if (initialView.busy || initialView.dirty || initialView.editor?.dirty) return;
    this.restoredViews.add(modelId);
    if (!view?.resourceId || initialView.protocol) return;
    try {
      const status = await this.request('tm.runtime.status', {}, modelId);
      if (!this.activeView(modelId, epoch) || this.getSnapshot().busy || this.getSnapshot().protocol) return;
      if (this.standalone && !status.activeResourceId) return;
      if (status.activeResourceId && status.activeResourceId !== view.resourceId) return;
      await this.loadProtocol(view.resourceId,
        status.activeResourceId ? 'tm.protocol.snapshot' : 'tm.protocol.open', modelId, true, true);
      if (!this.activeView(modelId, epoch)) return;
      const active = this.getSnapshot();
      if (!active.protocol || active.protocol.resourceId !== view.resourceId) return;
      const hasPacket = view.packet && active.definitions.some(definition => definitionReferences(definition).some(ref =>
        packetKey(ref, definition) === view.packet));
      this.patch({ ...(hasPacket ? { page: packetPageId(view.packet), packet: view.packet } : { packet: '' }),
        ...(active.protocol.version !== view.version ? { notice: '协议文件已更新，已恢复当前保存版本。' } : {}) }, modelId);
    } catch (error) {
      if (this.activeView(modelId, epoch)) this.patch({ notice: '未能恢复上次加载的协议集：' + (error instanceof Error ? error.message : String(error)) }, modelId);
    } finally {
      if (this.selectedId !== modelId) this.restoredViews.delete(modelId);
    }
  }
  private async rememberWorkspaceView(modelId: string, workspaceView: { resourceId: string; version: string; packet: string } | null) {
    try { await this.savePreferences(modelId, { workspaceView }); }
    catch (error) {
      this.patch({ notice: '工作区选择未保存：' + (error instanceof Error ? error.message : String(error)) }, modelId);
    }
  }
  showPacketForRow(row: Definition) {
    const ref = identity(row);
    // A saved page can refer to an alias. The live table uses the canonical ID.
    this.showPacket(packetKey(ref, row), refKey({ ...ref, telemetryId: String(row.id ?? ref.telemetryId) }));
  }
  showPacket(packet: string, rowKey?: string) {
    const state = this.getSnapshot();
    const page = packet ? packetPageId(packet) : 'live';
    // A packet click can follow a search without a row click. Keep the selected
    // hit when it belongs to this packet, otherwise locate its first match.
    const fromSearch = !!packet && !!state.query.trim() && state.selected.length <= 1;
    if (!rowKey && fromSearch) {
      const matches = telemetrySearch(state.query);
      for (const definition of state.definitions) {
        if (!matches(definition)) continue;
        const ref = definitionReferences(definition).find(item => packetKey(item, definition) === packet);
        if (!ref) continue;
        const key = refKey(ref);
        rowKey ??= key;
        if (!state.selected.length || state.selected[0] === key) {
          rowKey = key;
          break;
        }
      }
    }
    this.patch({
      page, packet, comparison: undefined, query: '', activeCell: undefined,
      selected: rowKey ? [rowKey] : fromSearch ? [] : state.selected,
      packetNavigation: { page, rowKey },
    });
    if (state.protocol && (state.protocol.setMetadata ?? state.metadata)?.documentType === 'vtm.protocol-set') {
      void this.rememberWorkspaceView(state.modelId, {
        resourceId: state.protocol.resourceId, version: String(state.protocol.version ?? ''), packet,
      });
    }
  }
  private async refreshResources(modelId: string) { const epoch = this.viewEpoch; const [first,categories]=await Promise.all([this.request('tm.protocol.list',{},modelId),this.request('tm.library.category.list',{},modelId)]),items=[...(first.items??[])];let offset=first.nextOffset;while(offset!=null){const part=await this.request('tm.protocol.list',{offset,limit:200},modelId);items.push(...(part.items??[]));if(part.nextOffset===offset)throw new Error('协议资源分页没有前进。');offset=part.nextOffset;}if (this.activeView(modelId, epoch)) this.patch({resources:items,libraryCategories:categories.categories??[]},modelId); }
  private runLane(modelId: string, name: string, intervalMs: number, action: () => Promise<void>) {
    let lastRuns = this.laneLastRun.get(modelId);
    if (!lastRuns) this.laneLastRun.set(modelId, lastRuns = new Map());
    let lanes = this.laneFlights.get(modelId);
    if (!lanes) this.laneFlights.set(modelId, lanes = new Map());
    const existing = lanes.get(name);
    if (existing) return existing;
    const now = Date.now();
    if (now - (lastRuns.get(name) ?? 0) < intervalMs) return;
    lastRuns.set(name, now);
    const epoch = this.viewEpoch;
    const flight = Promise.resolve().then(() => this.activeView(modelId, epoch) ? action() : undefined).catch(error => {
      if (this.activeView(modelId, epoch) && !(error instanceof DOMException && error.name === 'AbortError')) {
        this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId);
      }
    }).finally(() => {
      if (lanes!.get(name) === flight) lanes!.delete(name);
    });
    lanes.set(name, flight);
    return flight;
  }

  async poll(waitForRuntime = true, refreshTable = true) {
    if (!this.selectedId || !this.isPanelOwner()) return;
    const modelId = this.selectedId;
    const runtime = this.runLane(modelId, 'runtime', waitForRuntime ? 0 : 750, () => this.refreshRuntimeAndPages(modelId));
    void this.runLane(modelId, 'plot-samples', 500, () => this.refreshPlotSamples(modelId));
    void this.runLane(modelId, 'resources', 5000, () => this.refreshResourceState(modelId));
    if (waitForRuntime) await runtime;
    // Status, recording and live plot streams stay active in the background.
    // A retained table only needs a new batch of display values when visible.
    if (refreshTable) await this.refreshCurrentValues(modelId);
  }

  private async refreshRuntimeAndPages(modelId: string) {
    const epoch = this.viewEpoch;
    const protocol = this.getSnapshot().protocol;
    const status = await this.readReception('tm.runtime.status', modelId);
    if (!this.activeView(modelId, epoch) || this.getSnapshot().protocol !== protocol) return;
    this.patch({ status }, modelId);
    const state = this.states.get(modelId) ?? initial(modelId);
    if (state.protocol && !state.busy && status.state === 'IDLE' && status.activeResourceId === '') {
      this.clearLiveProtocol(modelId, true);
      if (!state.workspaceDockLoaded) void this.refresh();
      return;
    }
    if (status.activeResourceId && (state.protocol?.resourceId !== status.activeResourceId
        || state.protocol?.version !== status.protocolVersion)) {
      if (state.dirty || state.editor?.dirty) this.patch({ externalChange: true }, modelId);
      else await this.loadProtocol(String(status.activeResourceId), 'tm.protocol.snapshot', modelId, true);
    }
    if (!this.activeView(modelId, epoch)) return;
    void this.runLane(modelId, 'pages', 1500, async () => {
      const result = await this.request('tm.page.list', {}, modelId);
      if (this.activeView(modelId, epoch)) this.mergePages(modelId, result.pages ?? result.items ?? []);
    });
  }

  private mergePages(modelId: string, incoming: Page[]) {
    if (this.selectedId !== modelId || this.disposed) return;
    const previous = (this.states.get(modelId) ?? initial(modelId)).pages;
    const priorById = new Map(previous.map(page => [page.id, page]));
    const stable = incoming.map(page => priorById.get(page.id)?.revision === page.revision ? priorById.get(page.id)! : page);
    if (stable.length !== previous.length || stable.some((page, index) => page !== previous[index])) this.patch({ pages: stable }, modelId);
  }

  private async refreshResourceState(modelId: string) {
    const epoch = this.viewEpoch;
    const state = this.states.get(modelId) ?? initial(modelId);
    const sync = await this.call('synchronize', { modelId, ...(state.protocol ? { protocolResourceId: state.protocol.resourceId } : {}) });
    if (!this.activeView(modelId, epoch)) return;
    const resourceRevision = String(sync.revision ?? '') + ':' + String(sync.sourceRevision ?? '');
    if (this.resourceSync.get(modelId) !== resourceRevision) {
      this.resourceSync.set(modelId, resourceRevision);
      await this.refreshResources(modelId);
      if (!this.activeView(modelId, epoch)) return;
    }
    const key = modelId + ':' + String(state.protocol?.resourceId ?? '');
    const previous = this.stamps.get(key);
    this.stamps.set(key, sync.protocolStamp ?? '');
    if (previous !== undefined && previous !== sync.protocolStamp && state.protocol
        && (state.dirty || state.editor?.dirty)) this.patch({ externalChange: true }, modelId);
  }

  private async refreshPlotSamples(modelId: string) {
    const epoch = this.viewEpoch;
    let state = this.states.get(modelId) ?? initial(modelId);
    if (!state.protocol) return;
    const protocolKey = JSON.stringify([state.protocol.resourceId, state.protocol.version]);
    const active = this.activePlotPages.get(modelId) ?? new Set<string>();
    const pages = state.pages.filter(page => page.layout?.kind === 'plot' && active.has(page.id));
    if (state.plotReferences.length && active.has('plot')) {
      pages.push({ id: 'plot', name: '实时临时图', references: state.plotReferences,
        layout: { kind: 'plot', plotSettings: { references: state.plotReferences } }, saved: false, revision: '' });
    }
    let streams = state.plotStreams;
    let changed = false;
    const cursors = this.plotCursors.get(modelId) ?? new Map<string, string>();
    const origins = this.plotOrigins.get(modelId) ?? new Map<string, string>();
    this.plotCursors.set(modelId, cursors);
    this.plotOrigins.set(modelId, origins);
    for (const page of pages) {
      state = this.states.get(modelId) ?? state;
      if (this.selectedId !== modelId || this.disposed || !state.protocol
          || JSON.stringify([state.protocol.resourceId, state.protocol.version]) !== protocolKey) return;
      const layout = page.layout ?? {};
      const references: Reference[] = layout.plotPanels?.length
        ? page.references ?? []
        : layout.plotSettings?.references ?? page.references ?? [];
      if (layout.paused || !references.length) continue;
      const response = await this.request('tm.samples.read', {
        resourceId: state.protocol.resourceId,
        references,
        ...(cursors.has(page.id) ? { cursor: cursors.get(page.id) } : {}),
        limit: 128,
      }, modelId);
      if (!this.activeView(modelId, epoch) || this.plotCursors.get(modelId) !== cursors ||
          JSON.stringify([this.getSnapshot().protocol?.resourceId, this.getSnapshot().protocol?.version]) !== protocolKey) return;
      const before = streams[page.id] ?? { samples: [] };
      const epochChanged = !!(before.streamEpoch && response.streamEpoch && before.streamEpoch !== response.streamEpoch);
      const previousSamples = epochChanged ? [] : before.samples;
      if (epochChanged) origins.delete(page.id);
      if (!origins.has(page.id) && (response.items ?? []).length) origins.set(page.id, String(response.items[0].timestampNs));
      const gap = !!response.gap || epochChanged;
      const appended = appendSampleBatches(previousSamples, response.items ?? [], origins.get(page.id), gap);
      if (response.nextCursor != null) cursors.set(page.id, String(response.nextCursor));
      const next = { samples: appended.samples.slice(-10000), originNs: appended.originNs,
        cursor: cursors.get(page.id), gap, streamEpoch: response.streamEpoch };
      if (JSON.stringify(streams[page.id] ?? { samples: [] }) !== JSON.stringify(next)) {
        if (!changed) streams = { ...streams };
        streams[page.id] = next;
        changed = true;
      }
    }
    if (changed && this.selectedId === modelId && !this.disposed) {
      this.patch({ plotStreams: streams, ...(streams.plot ? { plotSamples: streams.plot.samples } : {}) }, modelId);
    }
  }

  private valueCache(modelId: string) {
    let cache = this.valueCaches.get(modelId);
    if (!cache) this.valueCaches.set(modelId, cache = new LiveValueCache(this.valueCacheCapacity));
    return cache;
  }

  liveValueMetrics(modelId = this.selectedId) {
    const cache = this.valueCache(modelId).metrics;
    const requests = this.valueRequestMetrics.get(modelId) ?? { requests: 0, returnedItems: 0, responseBytes: 0, latencyMs: [] };
    const sorted = [...requests.latencyMs].sort((left, right) => left - right);
    return { ...cache, requests: requests.requests, returnedItems: requests.returnedItems,
      responseBytes: requests.responseBytes, requestP95Ms: sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)] : 0 };
  }

  beginHistoryReplayDisplay(): HistoryReplayDisplaySession {
    const modelId = this.selectedId;
    const state = this.states.get(modelId) ?? initial(modelId);
    if (!state.protocol) throw new Error('请先在遥测工作区加载与历史记录相同的协议。');
    if (this.historyReplaySessions.has(modelId)) throw new Error('当前型号已有历史回放正在显示。');

    const token = {};
    const protocolKey = JSON.stringify([state.protocol.resourceId, state.protocol.version]);
    const previousValues = state.values;
    const previousPage = state.page;
    this.valueAbort.get(modelId)?.abort();
    this.pendingValues.delete(modelId);
    this.historyReplaySessions.set(modelId, { token, protocolKey, previousValues, previousPage });
    this.patch({ historyReplay: true, page: 'live', values: {} }, modelId);

    let appliedValueCount = 0;
    return {
      apply: (position: HistoryReplayPosition) => {
        if (this.selectedId !== modelId || this.historyReplaySessions.get(modelId)?.token !== token) return false;
        const current = this.states.get(modelId) ?? initial(modelId);
        if (JSON.stringify([current.protocol?.resourceId, current.protocol?.version]) !== protocolKey) return false;

        const values: Record<string, Definition> = {};
        let matchedValues = 0;
        const matchedRows = new Set<string>();
        for (const replayValue of position.values) {
          const telemetryId = String(replayValue.telemetryId ?? '');
          if (!telemetryId) continue;
          const matches = current.definitions.flatMap(definition => definitionReferences(definition)
            .filter(reference => {
              const definitionMatches = reference.telemetryId === telemetryId
                || (definition.aliases ?? []).includes(telemetryId);
              return definitionMatches
                && (!replayValue.referenceSourceId || reference.sourceId === replayValue.referenceSourceId)
                && (!replayValue.packetId || reference.packetId === replayValue.packetId);
            })
            .map(reference => ({ definition, reference })));
          if (matches.length !== 1) continue;

          const { definition, reference } = matches[0]!;
          const key = refKey(reference);
          const rowKey = refKey(identity(definition));
          const quality = replayValue.stale && String(replayValue.quality) === 'VALID'
            ? 'STALE' : String(replayValue.quality ?? 'NO_DATA');
          const replayValueState = {
            hasData: replayValue.hasData ?? quality !== 'NO_DATA',
            quality,
            rawValue: replayValue.rawValue,
            engineeringValue: replayValue.engineeringValue,
            displayValue: replayValue.displayValue,
            receiveTimeNs: String(replayValue.timeNs || position.timeNs),
            timestampNs: String(replayValue.timeNs || position.timeNs),
            sourceChannel: String(position.provenance?.channel ?? ''),
            stale: replayValue.stale === true,
          };
          values[key] = replayValueState;
          values[rowKey] = replayValueState;
          matchedRows.add(rowKey);
          matchedValues++;
        }
        appliedValueCount = matchedValues;
        this.patch({ values }, modelId);
        const expectedRows = new Set(current.definitions.map(definition => refKey(identity(definition))));
        const everyDisplayRowMatched = [...expectedRows].every(key => matchedRows.has(key));
        return matchedValues === position.values.length && everyDisplayRowMatched;
      },
      appliedValueCount: () => appliedValueCount,
      restore: async (): Promise<HistoryReplayRestoreResult> => {
        if (this.historyReplaySessions.get(modelId)?.token !== token)
          return { liveRestored: false, reason: '回放显示已不属于此次操作。', refreshedReferences: 0, dataReferences: 0, noDataReferences: 0 };
        this.historyReplaySessions.delete(modelId);
        const current = this.states.get(modelId) ?? initial(modelId);
        const sameProtocol = JSON.stringify([current.protocol?.resourceId, current.protocol?.version]) === protocolKey;
        this.patch({ historyReplay: false, page: previousPage, values: {} }, modelId);
        if (!sameProtocol) return { liveRestored: false, reason: '回放期间实际生效的协议或版本已改变。', refreshedReferences: 0, dataReferences: 0, noDataReferences: 0 };
        try {
          const revision = this.viewportRevision.get(modelId);
          const read = () => this.refreshCurrentValues(modelId, { latest: true, includePaused: true, requireAll: true });
          let refreshed: Set<string> | undefined;
          try {
            refreshed = await read();
          } catch (error) {
            // Returning to the previous page may replace its viewport during the read.
            const currentState = this.states.get(modelId);
            if (revision === this.viewportRevision.get(modelId) || this.selectedId !== modelId || this.disposed ||
                currentState?.historyReplay || JSON.stringify([currentState?.protocol?.resourceId, currentState?.protocol?.version]) !== protocolKey)
              throw error;
          }
          let targets = this.desiredValues(modelId);
          if (!refreshed || targets.some(target => !refreshed!.has(target.key))) {
            refreshed = await read();
            targets = this.desiredValues(modelId);
          }
          const liveRestored = targets.every(target => refreshed.has(target.key));
          const cache = this.valueCache(modelId);
          const dataReferences = targets.filter(target => cache.peek(target.key)?.hasData === true).length;
          return { liveRestored, refreshedReferences: refreshed.size, dataReferences,
            noDataReferences: targets.length - dataReferences,
            ...(!liveRestored ? { reason: '实时显示范围仍在变化，尚未读到所有当前可见遥测。' } : {}) };
        } catch (error) {
          // Keep the last live display available if the fresh read fails, but do not
          // report a successful restore to an Agent command.
          this.patch({ values: previousValues }, modelId);
          throw error;
        }
      },
    };
  }

  refreshVisibleValues(modelId = this.selectedId) {
    return this.refreshCurrentValues(modelId);
  }

  private desiredValues(modelId: string) {
    const visible = new Map<string, Reference>(), prefetch = new Map<string, Reference>();
    for (const viewport of this.visibleReferences.values()) {
      if (viewport.modelId !== modelId) continue;
      for (const reference of viewport.visible) visible.set(refKey(reference), reference);
    }
    for (const viewport of this.visibleReferences.values()) {
      if (viewport.modelId !== modelId) continue;
      for (const reference of viewport.prefetch) {
        const key = refKey(reference);
        if (!visible.has(key)) prefetch.set(key, reference);
      }
    }
    const state = this.states.get(modelId) ?? initial(modelId);
    const plot = new Map<string, Reference>();
    const active = this.activePlotPages.get(modelId) ?? new Set<string>();
    for (const page of state.pages) {
      if (page.layout?.kind !== 'plot' || !active.has(page.id)) continue;
      const references: Reference[] = page.layout.plotPanels?.length
        ? page.references ?? []
        : page.layout.plotSettings?.references ?? page.references ?? [];
      for (const reference of references) plot.set(refKey(reference), reference);
    }
    if (state.plotReferences.length && active.has('plot')) {
      for (const reference of state.plotReferences) plot.set(refKey(reference), reference);
    }
    const targets = new Map<string, { reference: Reference; priority: number }>();
    for (const [key, reference] of visible) targets.set(key, { reference, priority: 3 });
    for (const [key, reference] of prefetch) if (!targets.has(key)) targets.set(key, { reference, priority: 2 });
    for (const [key, reference] of plot) if (!targets.has(key)) targets.set(key, { reference, priority: 1 });
    return [...targets.entries()].slice(0, this.valueCacheCapacity)
      .map(([key, value]) => ({ key, ...value }));
  }

  private async refreshCurrentValues(modelId: string, options: { latest?: boolean; includePaused?: boolean; requireAll?: boolean } = {}): Promise<Set<string>> {
    if (!this.isPanelOwner() || modelId !== this.selectedId) {
      if (options.requireAll) throw new Error('实时遥测工作区已切换，无法确认当前值。');
      return new Set();
    }
    const existing = this.valueFlights.get(modelId);
    if (existing) {
      if (!options.latest) return existing;
      await existing.catch(() => {});
      if (!this.isPanelOwner() || modelId !== this.selectedId) {
        if (options.requireAll) throw new Error('实时遥测工作区已切换，无法确认当前值。');
        return new Set();
      }
      return this.refreshCurrentValues(modelId, options);
    }
    let state = this.states.get(modelId) ?? initial(modelId);
    if (!state.protocol || (!options.includePaused && state.paused) || state.historyReplay) {
      if (options.requireAll) throw new Error('遥测协议或实时显示状态已变化，无法恢复当前值。');
      return new Set();
    }
    const targets = this.desiredValues(modelId);
    if (!targets.length) return new Set();
    const protocolKey = JSON.stringify([state.protocol.resourceId, state.protocol.version]);
    const cache = this.valueCache(modelId);
    if (cache.use({ resourceId: state.protocol.resourceId, protocolVersion: state.protocol.version })) {
      this.patch({ values: {} }, modelId);
    }
    const viewRevision = this.viewportRevision.get(modelId) ?? 0;
    const controller = new AbortController();
    this.valueAbort.set(modelId, controller);
    const work = async () => {
      const returned = new Set<string>();
      const superseded = () => {
        if (options.requireAll) throw new Error('恢复实时遥测期间显示范围或协议发生变化。');
        return returned;
      };
      let offset = 0;
      while (offset < targets.length) {
        if (controller.signal.aborted) return superseded();
        state = this.states.get(modelId) ?? initial(modelId);
        if (this.disposed || this.selectedId !== modelId || (!options.includePaused && state.paused) || !state.protocol
            || JSON.stringify([state.protocol.resourceId, state.protocol.version]) !== protocolKey
            || (this.viewportRevision.get(modelId) ?? 0) !== viewRevision) return superseded();
        const priority = targets[offset]!.priority;
        const batch: typeof targets = [];
        while (offset < targets.length && batch.length < 160 && targets[offset]!.priority === priority)
          batch.push(targets[offset++]!);
        const references = batch.map(item => item.reference);
        const knownValues = batch.map(item => currentValueHint(item.reference, cache.get(item.key)));
        let metrics = this.valueRequestMetrics.get(modelId);
        if (!metrics) this.valueRequestMetrics.set(modelId, metrics = { requests: 0, returnedItems: 0, responseBytes: 0, latencyMs: [] });
        const batchChanged: Record<string, LiveValue> = {};
        let responseOffset = 0;
        while (responseOffset < references.length) {
          const startedAt = performance.now();
          const response = await this.request('tm.telemetry.values', {
            resourceId: state.protocol.resourceId, references,
            ...(!options.latest ? { knownValues } : {}),
            offset: responseOffset, limit: references.length,
          }, modelId, controller.signal);
          metrics.requests++;
          metrics.returnedItems += response.items?.length ?? 0;
          metrics.responseBytes += new TextEncoder().encode(JSON.stringify(response)).byteLength;
          metrics.latencyMs.push(performance.now() - startedAt);
          if (metrics.latencyMs.length > 256) metrics.latencyMs.shift();
          if (this.disposed || this.selectedId !== modelId || controller.signal.aborted
              || (this.viewportRevision.get(modelId) ?? 0) !== viewRevision) return superseded();
          const nextOffset = response.nextOffset == null ? references.length : Number(response.nextOffset);
          if (!Number.isSafeInteger(nextOffset) || nextOffset <= responseOffset || nextOffset > references.length)
            throw new Error('遥测当前值分页位置无效，刷新已停止。');
          const stillWanted = new Set(this.desiredValues(modelId).map(item => item.key));
          const current = this.states.get(modelId) ?? initial(modelId);
          if (JSON.stringify([current.protocol?.resourceId, current.protocol?.version]) !== protocolKey) return superseded();
          for (const item of response.items ?? []) {
            const key = refKey(identity(item));
            if (!stillWanted.has(key) || item.protocolVersion && item.protocolVersion !== current.protocol?.version) continue;
            returned.add(key);
            cache.set(key, item);
            batchChanged[key] = item;
          }
          responseOffset = nextOffset;
        }
        if (this.disposed || this.selectedId !== modelId || controller.signal.aborted
            || (this.viewportRevision.get(modelId) ?? 0) !== viewRevision) return superseded();
        const stillWanted = new Set(this.desiredValues(modelId).map(item => item.key));
        const current = this.states.get(modelId) ?? initial(modelId);
        if (JSON.stringify([current.protocol?.resourceId, current.protocol?.version]) !== protocolKey) return superseded();
        for (const key of Object.keys(batchChanged)) if (!stillWanted.has(key)) delete batchChanged[key];
        if (Object.keys(batchChanged).length && this.selectedId === modelId && (options.includePaused || !current.paused)
            && (this.viewportRevision.get(modelId) ?? 0) === viewRevision) {
          this.patch({ values: cache.snapshot() }, modelId);
        }
      }
      if (options.requireAll) {
        const missing = targets.filter(target => !returned.has(target.key));
        if (missing.length) throw new Error(`实时遥测刷新未返回 ${missing.length} 项当前值或无数据状态。`);
      }
      if (options.latest && this.selectedId === modelId && (options.includePaused || !state.paused)
          && (this.viewportRevision.get(modelId) ?? 0) === viewRevision) {
        this.patch({ values: cache.snapshot() }, modelId);
      }
      return returned;
    };
    const flight = work().catch(error => {
      if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')
          && !this.disposed && this.selectedId === modelId) this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId);
      if (options.requireAll) throw error;
      return new Set<string>();
    }).finally(() => {
      if (this.valueFlights.get(modelId) === flight) this.valueFlights.delete(modelId);
      if (this.valueAbort.get(modelId) === controller) this.valueAbort.delete(modelId);
      if (this.pendingValues.has(modelId) && !this.disposed && this.selectedId === modelId) {
        this.pendingValues.delete(modelId);
        void this.refreshCurrentValues(modelId);
      }
    });
    this.valueFlights.set(modelId, flight);
    return flight;
  }

  visible(references: Reference[], consumerId = 'main', hint: VisibleWindowHint = {}, modelId = this.selectedId) {
    const consumerKey = JSON.stringify([modelId, consumerId]);
    const prefetch = hint.prefetchReferences ?? [];
    const signature = JSON.stringify([references.map(refKey), prefetch.map(refKey), hint.viewportRevision,
      hint.startIndex, hint.endIndex, hint.totalRows]);
    const previous = this.visibleReferences.get(consumerKey);
    if (!references.length && !prefetch.length) {
      if (previous) {
        this.visibleReferences.delete(consumerKey);
        this.bumpViewport(modelId);
        this.valueAbort.get(modelId)?.abort();
        this.pendingValues.add(modelId);
      }
      return;
    }
    if (previous?.revision === signature) return;
    this.visibleReferences.set(consumerKey, { modelId, visible: [...references], prefetch: [...prefetch], revision: signature });
    if (modelId !== this.selectedId) return;
    this.bumpViewport(modelId);
    if (this.states.get(modelId)?.paused) return;
    if (this.valueFlights.has(modelId)) {
      this.pendingValues.add(modelId);
      this.valueAbort.get(modelId)?.abort();
    } else {
      void this.refreshCurrentValues(modelId);
    }
  }

  private bumpViewport(modelId: string) {
    this.viewportRevision.set(modelId, (this.viewportRevision.get(modelId) ?? 0) + 1);
  }


  setActivePlotPages(modelId:string,pageIds:string[]) { const previous=this.activePlotPages.get(modelId)??new Set<string>(),next=new Set(pageIds);for(const id of previous)if(!next.has(id)){this.plotCursors.get(modelId)?.delete(id);this.plotOrigins.get(modelId)?.delete(id);const state=this.states.get(modelId);if(state?.plotStreams[id]){const streams={...state.plotStreams};delete streams[id];this.patch({plotStreams:streams,...(id==='plot'?{plotSamples:[]}:{})},modelId);}}this.activePlotPages.set(modelId,next); }
  private clearLiveProtocol(modelId: string, remote: boolean) {
    const state = this.states.get(modelId);
    if (!state) return;
    this.resetReads(modelId);
    this.historyReplaySessions.delete(modelId);
    // Keep the editor detached from the active view, including legacy inline drafts.
    const editor = state.editor ?? (state.dirty ? {
      protocol: state.protocol, definitions: state.definitions, originals: state.originals,
      metadata: state.metadata, originalMetadata: state.originalMetadata, editorIssues: state.editorIssues, dirty: true,
    } : undefined);
    this.patch({ protocol: undefined, metadata: undefined, originalMetadata: undefined, editor,
      dirty: false, editorIssues: [], definitions: [], originals: [], values: {}, selected: [], activeCell: undefined,
      plotSamples: [], plotStreams: {}, plotReferences: [], historyReplay: false, packetNavigation: undefined,
      packet: '', comparison: undefined, page: editor ? 'editor' : 'live', externalChange: false,
      notice: remote ? '遥测协议已在其他窗口取消加载。' : '已取消加载遥测协议。' }, modelId);
  }
  async unloadProtocol() {
    const state = this.getSnapshot();
    if (!state.protocol) return;
    if (state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃协议草稿，再取消加载。' });
      return;
    }
    await this.run('取消加载遥测协议', async () => {
      await this.request('tm.protocol.close', { resourceId: state.protocol!.resourceId }, state.modelId);
      this.clearLiveProtocol(state.modelId, false);
      await this.rememberWorkspaceView(state.modelId, null);
    });
  }
  async addProtocolToSet(resourceId: string, sourceResourceId?: string, sourceFileToken?: string) {
    const state = this.getSnapshot();
    let addedProtocolSourceId = '';
    await this.run('添加遥测协议', async () => {
      if ((state.dirty && state.protocol?.resourceId === resourceId) ||
          (state.editor?.dirty && state.editor.protocol?.resourceId === resourceId)) {
        throw new Error('请先保存或放弃此协议集的草稿。');
      }
      const target = await this.request('tm.protocol.describe', { resourceId, saved: true, limit: 1 }, state.modelId);
      const metadata = target.protocol ?? target.metadata ?? {};
      if (metadata.documentType !== 'vtm.protocol-set') throw new Error('添加来源的目标必须是正式遥测协议集。');
      if (!sourceResourceId && !sourceFileToken) throw new Error('请选择普通遥测协议文件。');
      const result = await this.request('tm.protocolSet.add', {
        resourceId, ...(sourceResourceId ? { sourceResourceId } : { sourceFileToken }), version: target.version,
      }, state.modelId);
      if (result.status !== 'OK') throw new Error(result.message ?? result.status);
      addedProtocolSourceId = String(result.addedProtocolSourceId ?? '');
      const stillActive = this.getSnapshot().protocol?.resourceId === resourceId;
      if (stillActive && !result.pendingApply) await this.loadProtocol(resourceId, 'tm.protocol.open', state.modelId, true, true);
      await this.refreshResources(state.modelId);
      this.patch({ modal: null, notice: result.pendingApply ? '来源已保存，正在接收的数据继续使用原解码配置，停止后重新启动即应用。'
        : stillActive ? '来源已添加并应用到当前协议集。' : '来源已添加到型号库协议集。' }, state.modelId);
    });
    return addedProtocolSourceId || undefined;
  }
  async previewSourceReplacement(resourceId: string, protocolSourceId: string, sourceResourceId?: string, sourceFileToken?: string) {
    const state = this.getSnapshot();
    if ((state.dirty && state.protocol?.resourceId === resourceId) ||
        (state.editor?.dirty && state.editor.protocol?.resourceId === resourceId)) {
      throw new Error('请先保存或放弃此协议集的草稿，再预览替换来源。');
    }
    const target = await this.request('tm.protocol.describe', { resourceId, saved: true, limit: 1 }, state.modelId);
    const root = target.protocol ?? target.metadata ?? {};
    if (root.documentType !== 'vtm.protocol-set') throw new Error('替换目标不是遥测协议集。');
    const source = root.sources?.find((item: Definition) => item.sourceId === protocolSourceId);
    if (!source) throw new Error('协议集来源已经变化，请重新打开来源管理。');
    if (!sourceResourceId && !sourceFileToken) throw new Error('请选择普通遥测协议文件。');
    const preview = await this.request('tm.protocolSet.replace', {
      resourceId, version: target.version, protocolSourceId, sourceResourceId, sourceFileToken, dryRun: true,
    }, state.modelId);
    if (preview.valid === false) throw new Error(preview.message ?? '替换来源未通过完整协议集校验。');
    if (!preview.sourceReplacementPreview) throw new Error('Host 未返回替换影响预览。');
    return preview.sourceReplacementPreview;
  }
  async loadProtocolSet(resourceId: string) {
    const state = this.getSnapshot();
    if (state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃协议草稿，再加载其他协议集。' });
      return;
    }
    await this.run('加载遥测协议集', async () => {
      await this.loadProtocol(resourceId, 'tm.protocol.open', state.modelId, false, true);
      const active = this.states.get(state.modelId)?.protocol;
      if (active?.resourceId === resourceId) {
        await this.rememberWorkspaceView(state.modelId, { resourceId, version: String(active.version ?? ''), packet: '' });
      }
    });
  }
  async refreshActiveProtocolSet(resourceId: string) {
    const state = this.getSnapshot();
    if (state.protocol?.resourceId !== resourceId) return;
    if ((state.dirty && state.protocol.resourceId === resourceId) ||
        (state.editor?.dirty && state.editor.protocol?.resourceId === resourceId)) {
      throw new Error('当前协议集有未保存的草稿，不能应用刚保存的来源修改。');
    }
    await this.loadProtocol(resourceId, 'tm.protocol.open', state.modelId, true, true);
  }
  async open(resourceId: string) { if (this.getSnapshot().dirty) { this.patch({ modal: { kind: 'unsaved', action: 'open', resourceId } }); return; } await this.openNow(resourceId); }
  async openNow(resourceId: string) { await this.run('打开遥测协议', async () => {
    await this.loadProtocol(resourceId, 'tm.protocol.open', this.selectedId, false);
  }); }
  private async loadProtocol(resourceId: string, method: 'tm.protocol.open' | 'tm.protocol.snapshot', modelId: string, preserveView: boolean, requireProtocolSet = false) {
    const epoch = this.viewEpoch;
    const info = await this.request(method, { resourceId, offset: 0, limit: 1000, ...(requireProtocolSet ? { requireProtocolSet } : {}) }, modelId), definitions = [...(info.definitions ?? info.telemetry ?? [])];
    for (let offset = definitions.length; offset < Number(info.total ?? definitions.length);) { const part = await this.request('tm.protocol.snapshot', { resourceId, offset, limit: 1000 }, modelId), rows = part.definitions ?? part.telemetry ?? []; if (!rows.length) throw new Error('协议分页未返回剩余遥测定义。'); definitions.push(...rows); offset = definitions.length; }
    if (!this.activeView(modelId, epoch)) return;
    const current = this.states.get(modelId) ?? initial(modelId);
    if (preserveView && (current.dirty || current.editor?.dirty || (method === 'tm.protocol.snapshot' && current.busy))) {
      if (current.dirty || current.editor?.dirty) this.patch({ externalChange: true }, modelId);
      return;
    }
    const normalizedPath = (value: unknown) => String(value ?? '').replaceAll('\\', '/').toLowerCase();
    const sameDocument = current.protocol?.version === info.version && normalizedPath(current.protocol?.file?.path) === normalizedPath(info.file?.path);
    this.patch({ ...(!sameDocument ? { plotSamples: [], plotStreams:{}, values: {}, comparison: undefined } : {}), protocol: info, definitions, originals: structuredClone(definitions), metadata: structuredClone(info.protocol ?? info.metadata ?? {}), originalMetadata: structuredClone(info.protocol ?? info.metadata ?? {}), dirty: false, externalChange: false, error: '', ...(preserveView ? {} : { selected: [], packet: '', comparison: undefined, page: 'live', modal: null }) }, modelId);
  }
  async openFile(path: string, registered?: Definition, importResource = !!registered) {
    const current = this.getSnapshot();
    if (current.editor?.dirty || current.dirty) { this.patch({ error: '请先保存或放弃当前协议草稿。' }); return; }
    await this.run('读取遥测协议', async () => {
      let resourceId = registered?.resourceId;
      if (!resourceId) {
        const modelId = this.selectedId;
        const resolved = await this.call('resolve_path', { modelId, path });
        if (resolved.status === 'REGISTRATION_REQUIRED') throw new Error('请先在型号库登记此资源，再加载协议。');
        if (resolved.status !== 'OK') throw new Error(resolved.message ?? '文件登记失败。');
        resourceId = resolved.resourceId ?? resolved.resource?.resourceId;
      }
      if (!resourceId) throw new Error('未返回已登记资源的 ID。');
      if (/\.json$/i.test(path) && !importResource) { await this.loadProtocolSet(resourceId); return; }
      if (!importResource) throw new Error('请先在型号库导入此来源，保存规范化协议后再加载。');
      const draft = await this.request('tm.protocol.import', { resourceId, limit: 500 });
      await this.loadImportDraft(draft, path.split(/[\\/]/).at(-1));
    });
  }
  async openExport(resourceId = this.getSnapshot().protocol?.resourceId, protocolSourceId = '', packetId = '', chooseFile = false) {
    const state = this.getSnapshot();
    if (state.busy) return;
    if (!resourceId) {
      if (chooseFile) this.patch({ modal: { kind: 'export', chooseFile, protocol: {}, protocolSourceId, packetId }, error: '' });
      return;
    }
    if (state.editor?.dirty && state.editor.protocol?.resourceId === resourceId)
      return this.patch({ error: '请先保存协议修改。' });
    await this.run('读取导出范围', async () => {
      const document = await this.request('tm.protocol.describe', { resourceId, saved: true, limit: 1 }, state.modelId);
      const protocol = document.protocol ?? document.metadata;
      if (!protocol) throw Error('未能读取协议。');
      if (protocolSourceId && !protocol.sources?.some((s: Definition) => s.sourceId === protocolSourceId))
        throw Error('该来源已更改，请重新打开协议。');
      this.patch({ modal: { kind: 'export', resourceId, protocolSourceId, packetId, protocol, chooseFile,
        version: document.version, name: document.file?.name } }, state.modelId);
    });
  }
  async pickPacketWorkbook(packetId = '') {
    const state = this.getSnapshot(), parent = state.editor;
    if (state.busy || !parent || parent.offsetError || parent.importDraft || parent.metadata?.documentType === 'vtm.protocol-set') return;
    await this.run('读取分包 XLSX', async () => {
      const draft = await this.call('pick_import_protocol', { modelId: state.modelId, workbookOnly: true });
      if (draft.status !== 'OK') throw Error(draft.message ?? draft.status);
      if (!draft.draftId) return;
      if (draft.protocolSetResourceId || !/\.xlsx$/i.test(draft.sourceName ?? '')) throw Error('请选择 .xlsx 分包文件。');
      const incoming = await this.readImportDraft(draft, state.modelId);
      if (this.getSnapshot().modelId !== state.modelId || this.getSnapshot().editor !== parent)
        throw Error('编辑中的协议已改变，请重新选择。');
      const name = incoming.telemetryModel?.packets?.[0]?.name?.trim() || draft.sourceName.replace(/\.xlsx$/i, '');
      this.setImportDraft(draft, incoming, draft.sourceName, { parent, packetId, name, replace: false });
      if (incoming.edsByteOffset == null && parent.metadata?.edsByteOffset)
        this.setEdsOffset(String(parent.metadata.edsByteOffset));
    });
  }
  async importPacketInto(protocolSourceId = '', packetId = '') {
    if (this.getSnapshot().editor || this.getSnapshot().busy) return;
    if (protocolSourceId) await this.editSource(protocolSourceId);
    else await this.openEditor();
    await this.pickPacketWorkbook(packetId);
  }
  updatePacketDestination(update: Partial<PacketDestination>) {
    const { busy, editor } = this.getSnapshot();
    if (busy || !editor) return;
    const { importTarget, packetImport } = editor;
    if (importTarget?.packet) this.patchEditor({ importTarget: { ...importTarget, packet: { ...importTarget.packet, ...update } } });
    else if (packetImport) this.patchEditor({ packetImport: { ...packetImport, ...update } });
  }
  renumberImportConflicts() {
    const { busy, editor } = this.getSnapshot();
    const parent = editor?.importTarget?.base ?? editor?.packetImport?.parent;
    const packet = packetDestination(editor);
    if (busy || !editor || !packet || packet.replace || !parent) return;
    try {
      const { definitions, metadata } = renumberPacketConflicts(editor.definitions, editor.metadata ?? {}, parent.definitions);
      this.patchEditor({ definitions, metadata, dirty: true, editorIssues: [] });
      this.patch({ error: '' });
    } catch (error) { this.patch({ error: (error as Error).message }); }
  }
  private applyPacketImport(parent: ProtocolDraft, packet: PacketDestination, incoming: Definition) {
    const target = { ...parent.metadata, telemetry: parent.definitions.map(storedDefinition) };
    const { telemetry, ...metadata } = mergePacket(target, incoming, packet);
    const sourceId = parent.protocol?.protocolSourceId;
    const definitions = sourceId ? telemetry.map((d: Definition) => ({ ...d, identity: { ...identity(d), sourceId } })) : telemetry;
    this.patch({ editor: { ...parent, definitions, metadata, dirty: true, editorIssues: [] },
      modal: null, error: '', notice: '分包已加入编辑草稿。' });
  }
  setReplaceFlat(replaceFlat: boolean) {
    const { busy, editor } = this.getSnapshot();
    const target = editor?.importTarget;
    if (busy || !target || target.base.metadata?.telemetryModel?.packets?.length) return;
    this.patchEditor({ importTarget: { ...target, replaceFlat } });
  }
  setMergeActions(actions: Record<string, PacketConflictAction>) {
    const { busy, editor } = this.getSnapshot();
    const target = editor?.importTarget;
    if (!busy && target && !target.packet) this.patchEditor({ importTarget: { ...target, actions } });
  }
  async pickImportProtocol(folder = false) {
    const current = this.getSnapshot();
    if (current.editor?.dirty || current.dirty) { this.patch({ error: '请先保存或放弃当前协议草稿。' }); return; }
    await this.run(folder ? '合并文件夹中的 XLSX' : '导入遥测协议', async () => {
      const draft = await this.call('pick_import_protocol', { modelId: current.modelId, ...(folder ? { folder } : {}) });
      if (current.modelId !== this.selectedId || current.editor !== this.getSnapshot().editor) return;
      if (draft.status !== 'OK') throw new Error(draft.message ?? draft.status);
      if (draft.draftId) await this.loadImportDraft(draft, draft.sourceName);
    });
  }
  async switchImportSetSource(protocolSourceId: string) {
    const state = this.getSnapshot(), editor = state.editor, draft = editor?.importDraft;
    if (!draft?.protocolSetResourceId || !protocolSourceId
        || protocolSourceId === draft.protocolSetSourceId) return;
    const sourceEdited=!!editor?.dirty||draft.sourceEdited===true;
    await this.run('切换协议集导入来源', async () => {
      const next = await this.request('tm.protocol.importSource', {
        draftId: draft.draftId, protocolSourceId, sourceEdited,
        ...(sourceEdited?{protocol:this.importProtocol()}:{}),
      });
      await this.loadImportDraft(next, next.sourceName);
    });
  }
  private async loadImportDraft(draft: TmResult, sourceName?: string) {
    const modelId = this.selectedId, incoming = await this.readImportDraft(draft, modelId);
    if (modelId !== this.selectedId) return;
    // Only promote the implicit filename group of a plain sheet. Preserve
    // intentionally ungrouped definitions from a saved workbook as-is.
    const stem = sourceName?.replace(/\.xlsx$/i, '');
    if (sourceName && /\.xlsx$/i.test(sourceName) && !draft.sourceNames && !draft.errorTotal
        && incoming.telemetry.length && !incoming.telemetryModel?.packets?.length
        && incoming.telemetry.every((row: Definition) => row.subsystem === stem && !row.packetBindings?.length)) {
      const grouped = combineProtocols([{ sourceName, protocol: incoming }]);
      grouped.protocolName = incoming.protocolName || stem;
      this.setImportDraft(draft, grouped, sourceName);
    } else this.setImportDraft(draft, incoming, sourceName);
  }
  private async readImportDraft(draft: TmResult, modelId: string): Promise<Definition> {
      const protocol = draft.protocol ?? draft.draft?.protocol ?? {};
      const telemetry = [...(draft.definitions ?? protocol.telemetry ?? [])];
      for (let offset = telemetry.length; offset < Number(draft.total ?? telemetry.length);) {
        const page = await this.request('tm.protocol.importPage', { draftId: draft.draftId, offset, limit: 500 }, modelId);
        const rows = page.definitions ?? page.protocol?.telemetry ?? [];
        if (!rows.length) throw new Error('导入草稿分页不完整。');
        telemetry.push(...rows);
        offset = telemetry.length;
      }
      return { ...protocol, telemetry };
  }

  setImportDraft(draft: TmResult, protocol: Definition, sourceName = this.getSnapshot().editor?.sourceName, packetImport?: ProtocolDraft['packetImport']) {
    const { telemetry = [], ...metadata } = protocol;
    const issueSeverity: IssueSeverity = Number(draft.errorTotal) > 0 ? 'error' : Number(draft.warningTotal) > 0 ? 'warning' : 'all';
    this.patch({ editor: { packetImport, importDraft: { ...draft, issueSeverity, issueQuery: '' }, sourceName, metadata, definitions: telemetry, originals: telemetry, originalMetadata: metadata, editorIssues: [], dirty: false }, modal: null });
    if (draft.draftId && (Number(draft.errorTotal) || Number(draft.warningTotal))) void this.filterIssues(issueSeverity, '');
  }
  setEdsOffset(text: string) {
    const editor = this.getSnapshot().editor;
    if (!editor) return;
    try {
      if (!/^[+-]?\d+$/.test(text.trim())) throw Error('请输入整数字节数，可用负号向前移动');
      const offset = Number(text);
      const previous = Number(editor.metadata?.edsByteOffset ?? 0);
      const definitions = offsetDefinitions(editor.definitions, previous, offset);
      if (definitions === editor.definitions) {
        this.patchEditor({ offsetText: text, offsetError: undefined });
        return;
      }
      this.patchEditor({ definitions, metadata: { ...editor.metadata, edsByteOffset: offset },
        dirty: true, offsetError: undefined, offsetText: text });
    } catch (error) {
      this.patchEditor({ offsetText: text, offsetError: (error as Error).message });
    }
  }
  importProtocol() {
    const state = this.editorState();
    if (state.editor?.offsetError) throw Error(state.editor.offsetError);
    return { ...state.metadata, telemetry: state.definitions.map(storedDefinition) };
  }
  async confirmImport() {
    await this.run('校验导入协议', async () => {
      const modelId = this.selectedId, before = this.getSnapshot().editor, draft = before?.importDraft;
      if (!draft) return;
      const packet = packetDestination(before);
      if (packet && !packet.packetId && !packet.name.trim()) throw Error('请输入新分包名称。');
      const protocol = this.importProtocol();
      let result = await this.request('tm.protocol.importValidate', { draftId: draft.draftId,
        protocol, issueSeverity: 'error', issueQuery: '', issueOffset: 0, issueLimit: 50 }, modelId);
      if (!Number(result.errorTotal) && Number(result.warningTotal) > 0) {
        result = await this.request('tm.protocol.importValidate', { draftId: draft.draftId,
          protocol, issueSeverity: 'warning', issueQuery: '', issueOffset: 0, issueLimit: 50 }, modelId);
      }
      const issueSeverity: IssueSeverity = Number(result.errorTotal) > 0 ? 'error'
        : Number(result.warningTotal) > 0 ? 'warning' : 'all';
      const warningReviewRequired = Number(result.warningTotal) > 0;
      const warningReviewAccepted = warningReviewRequired && !!draft.warningReviewAccepted;
      const displayedDraft = { ...draft, ...result, issueSeverity, issueQuery: '',
        warningReviewRequired, warningReviewAccepted, definitions: undefined };
      const current = this.getSnapshot().editor;
      if (current?.importDraft?.draftId !== draft.draftId || before?.definitions !== current?.definitions
          || before?.metadata !== current?.metadata || before?.packetImport !== current?.packetImport
          || before?.importTarget !== current?.importTarget || before?.offsetError !== current?.offsetError
          || modelId !== this.selectedId)
        throw Error('导入草稿已改变，请重新确认。');
      this.patchEditor({ importDraft: displayedDraft });
      const target = current?.importTarget;
      // Keep the version and original snapshot for the normal patch/save checks.
      const base = target?.replaceFlat && !target.base.metadata?.telemetryModel?.packets?.length
        ? { ...target.base, definitions: [] } : target?.base;
      if (packet) {
        const parent = base ?? current?.packetImport?.parent;
        if (parent && result.valid && !Number(result.errorTotal) && (!warningReviewRequired || warningReviewAccepted))
          this.applyPacketImport(parent, packet, protocol);
        return;
      }
      if (target && base) {
        if (!result.valid || Number(result.errorTotal) || (warningReviewRequired && !warningReviewAccepted)) return;
        const { telemetry, ...metadata } = appendProtocol(
          { ...base.metadata, telemetry: base.definitions.map(storedDefinition) }, protocol, current.sourceName || '导入分包', target.actions ?? {});
        this.patch({ editor: { ...base, definitions: telemetry, metadata, dirty: true }, modal: null,
          notice: '已合并至目标协议草稿，保存后生效。' }, modelId);
        return;
      }
      if (draft.protocolSetResourceId && result.valid === true
          && (!warningReviewRequired || warningReviewAccepted)) {
        const completed = await this.request('tm.protocol.importValidate', {
          draftId: draft.draftId, protocol: this.importProtocol(),
          confirmSource: true, confirmWarnings: warningReviewAccepted,
          issueSeverity, issueQuery: '', issueOffset: 0, issueLimit: 50,
        });
        const completedDraft = { ...displayedDraft, ...completed,
          warningReviewRequired, warningReviewAccepted, sourceEdited: false, definitions: undefined };
        this.patchEditor({ importDraft: completedDraft, dirty: false });
        if (completed.protocolSetAllSourcesReviewed === true) {
          this.patch({ modal: { kind: 'save-as' } });
          return;
        }
        const nextSource = (completed.protocolSetSources ?? []).find((source: Definition) => source.reviewed !== true);
        if (!nextSource?.sourceId) throw new Error('协议集来源状态不完整，请逐项检查后再保存。');
        const switched = await this.request('tm.protocol.importSource', {
          draftId: String(completed.draftId ?? draft.draftId),
          protocolSourceId: String(nextSource.sourceId), sourceEdited: false,
        });
        await this.loadImportDraft(switched, switched.sourceName);
        this.patch({ notice: '当前来源已确认，已定位下一项需要修正或确认的来源。' });
        return;
      }
      this.patch({ modal: result.valid && (!warningReviewRequired || warningReviewAccepted)
        ? { kind: 'save-as' } : null });
    });
  }  async nextImportIssues() {
    const draft = this.getSnapshot().editor?.importDraft;
    if (draft?.nextIssueOffset == null) return;
    await this.filterIssues((draft.issueSeverity ?? 'all') as IssueSeverity,
      String(draft.issueQuery ?? ''), Number(draft.nextIssueOffset));
  }
  async filterIssues(severity: IssueSeverity, query: string, offset = 0) {
    const draft = this.getSnapshot().editor?.importDraft;
    if (!draft?.draftId) return;
    const sequence = ++this.issueRequest, draftId = String(draft.draftId), modelId = this.selectedId;
    await this.run('筛选导入诊断', async () => {
      const result = await this.request('tm.protocol.importPage', {
        draftId, offset: 0, limit: 1, issueSeverity: severity, issueQuery: query,
        issueOffset: offset, issueLimit: 50,
      }, modelId);
      const current = this.states.get(modelId)?.editor?.importDraft;
      if (sequence !== this.issueRequest || current?.draftId !== draftId) return;
      const active = this.states.get(modelId)?.editor;
      if (active) this.patch({ editor: { ...active, importDraft: {
        ...current, ...result, issueSeverity: severity, issueQuery: query,
      } } }, modelId);
    });
  }
  async validateIssuePage(severity: IssueSeverity, query: string, offset = 0) {
    const modelId = this.selectedId, editor = this.getSnapshot().editor;
    if (editor?.importDraft?.draftId) {
      await this.filterIssues(severity, query, offset);
      return;
    }
    const currentModal = this.getSnapshot().modal;
    if (currentModal?.kind !== 'issues') return;
    const sequence = ++this.issueRequest, state = this.editorState();
    await this.run('筛选协议诊断', async () => {
      const args: Definition = {
        resourceId: state.protocol?.resourceId, protocolSourceId: state.protocol?.protocolSourceId,
        version: state.protocol?.version, changes: this.changes(state),
        issueSeverity: severity, issueQuery: query, issueOffset: offset, issueLimit: 50,
        ...(!state.protocol ? { protocol: { ...state.metadata, telemetry: state.definitions.map(storedDefinition) } } : {}),
      };
      const result = await this.request('tm.protocol.validate', args, modelId);
      if (sequence !== this.issueRequest || this.getSnapshot().modal !== currentModal) return;
      this.patch({ modal: { ...currentModal, result, issueSeverity: severity, issueQuery: query } }, modelId);
    });
  }
  locateIssue(issue: ProtocolIssue, edit: boolean) {
    const snapshot = this.getSnapshot(), state = this.editorState();
    const sourceId = String(issue.sourceId ?? issue.source_id ?? issue.protocolSourceId ?? '');
    const issueDraftId = String(issue.draftId ?? issue.draft_id ?? '');
    const activeDraftId = String(state.editor?.importDraft?.draftId ?? '');
    if (issueDraftId && issueDraftId !== activeDraftId) {
      this.patch({ error: '该诊断属于已经替换的导入草稿，请重新校验当前草稿后定位。' });
      return;
    }
    const issueResourceId = String(issue.resourceId ?? issue.resource_id ?? '');
    const activeResourceId = String(state.editor?.importDraft?.resourceId
      ?? state.protocol?.resourceId ?? snapshot.protocol?.resourceId ?? '');
    if (issueResourceId && activeResourceId && issueResourceId !== activeResourceId) {
      this.patch({ error: '该诊断属于其他协议文件，请重新校验当前协议后定位。' });
      return;
    }
    const issueVersion = String(issue.protocolVersion ?? issue.version ?? '');
    const activeVersion = String(state.editor?.importDraft?.version
      ?? state.protocol?.version ?? snapshot.protocol?.version ?? '');
    if (issueVersion && activeVersion && issueVersion !== activeVersion) {
      this.patch({ error: '协议版本已改变，请重新校验后定位诊断。' });
      return;
    }
    if (sourceId && !state.editor?.importDraft
        && state.metadata?.documentType === 'vtm.protocol-set'
        && !state.protocol?.protocolSourceId) {
      void this.editSource(sourceId).then(() => {
        const current = this.getSnapshot();
        if (current.error) return;
        this.locateIssue(issue, edit);
      });
      return;
    }
    const readIndex = (value: unknown) => value === null || value === undefined || value === ''
      ? Number.NaN : Number(value);
    const table = readIndex(issue.table_index ?? issue.source_table_index ?? issue.sourceTableIndex);
    const row = readIndex(issue.row_index ?? issue.source_row_index ?? issue.sourceRowIndex);
    const telemetryId = String(issue.telemetryId ?? issue.telemetry_id ?? issue.id ?? '');
    const editorSourceId = String(state.editor?.importDraft?.protocolSetSourceId
      ?? state.protocol?.protocolSourceId ?? '');
    if (sourceId && editorSourceId && sourceId !== editorSourceId && state.editor?.importDraft?.draftId) {
      void this.switchImportSetSource(sourceId).then(() => {
        const current = this.getSnapshot();
        if (!current.error && current.editor?.importDraft?.protocolSetSourceId === sourceId) this.locateIssue(issue, edit);
      });
      return;
    }
    const draftRow = readIndex(issue.draftRowIndex ?? issue.draft_row_index);
    const packetId = String(issue.packetId ?? issue.packet_id ?? '');
    const field = String(issue.field ?? issue.field_name ?? '');
    const matches = state.definitions.map((definition, rowIndex) => ({ definition, rowIndex })).filter(item => {
      const definition = item.definition;
      if (sourceId && sourceId !== editorSourceId && !definitionReferences(definition).some(ref => ref.sourceId === sourceId)) return false;
      if (Number.isInteger(table) && Number.isInteger(row)) {
        return Number(definition.sourceTableIndex) === table && Number(definition.sourceRowIndex) === row;
      }
      if (Number.isInteger(draftRow)) return item.rowIndex === draftRow
        && (!telemetryId || String(definition.id ?? definition.telemetryId ?? '') === telemetryId);
      if (packetId && !definitionReferences(definition).some(ref => ref.packetId === packetId)) return false;
      return !!telemetryId && (String(definition.id ?? definition.telemetryId ?? '') === telemetryId
        || (definition.aliases ?? []).includes(telemetryId));
    });
    if (!matches.length && state.editor && !telemetryId && !Number.isInteger(draftRow)
        && !Number.isInteger(row) && /protocol|packet|template|schema|framing|source/i.test(field)) {
      this.patch({ modal: { kind: 'metadata', definition: state.metadata, packetId } });
      return;
    }
    if (matches.length !== 1) {
      this.patch({ error: matches.length > 1
        ? '该问题对应多条遥测，不能唯一定位。请查看来源和行号。'
        : '无法唯一恢复问题行（表 ' + (Number.isInteger(table) ? table + 1 : '—')
          + '，行 ' + (Number.isInteger(row) ? row + 1 : '—') + '）。' });
      return;
    }
    this.patch({ modal: null, editorFocus: {
      rowIndex: matches[0]!.rowIndex,
      field, edit,
      packetId: String(issue.packetId ?? issue.packet_id
        ?? definitionReferences(matches[0]!.definition)[0]?.packetId ?? '') || undefined,
    } });
  }
  editorState(): TmState { const state = this.getSnapshot(); return state.editor ? { ...state, ...state.editor } : state; }
  patchEditor(value: Partial<ProtocolDraft>) {
    const editor = this.getSnapshot().editor;
    if (editor) {
      const definitionChanged = Object.prototype.hasOwnProperty.call(value, 'definitions')
        || Object.prototype.hasOwnProperty.call(value, 'metadata');
      const draft = value.importDraft ?? editor.importDraft;
      const importDraft = definitionChanged && draft
        ? { ...draft, warningReviewRequired: false, warningReviewAccepted: false }
        : draft;
      this.patch({ editor: { ...editor, ...value, ...(importDraft ? { importDraft } : {}) } });
    }
  }
  async openEditor() {
    const state = this.getSnapshot();
    if (state.editor || !state.protocol) return;
    if (state.status?.pendingApply) {
      await this.editSource('');
      return;
    }
    const { protocol, definitions, metadata } = state;
    this.patch({ editor: { protocol, definitions, originals: definitions, metadata, originalMetadata: metadata, dirty: false, editorIssues: [] } });
  }
  beginNewProtocolDraft() {
    const state = this.getSnapshot();
    if (state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃当前协议草稿。' });
      return false;
    }
    const metadata = newTelemetryProtocol({ protocolName: '新遥测协议' });
    this.patch({ editor: {
      protocol: undefined, definitions: [], originals: [], metadata,
      originalMetadata: structuredClone(metadata), dirty: false, editorIssues: [], isNew: true,
    }, modal: null, error: '', notice: '' }, state.modelId);
    return true;
  }
  closeEditor() {
    if (this.getSnapshot().editor?.dirty) this.patch({ modal: { kind: 'close-editor' } });
    else this.discardEditor();
  }
  discardEditor() {
    this.patch({ editor: this.getSnapshot().editor?.packetImport?.parent, modal: null, error: '' });
  }
  edit(index: number, definition: Definition) {
    const state = this.editorState(), definitions = [...state.definitions];
    definitions[index] = definition;
    if (state.editor) this.patchEditor({ definitions, dirty: true });
    else this.patch({ definitions, dirty: true });
  }
  beginFieldInsert(index: number, base: Definition) {
    const state = this.editorState();
    const definition = { ...base, id: nextTelemetryId(state.definitions, state.metadata ?? {}, base) };
    // Preview the linked ID on a copy. Cancel, Escape and backdrop dismissal are pure dismissals.
    if (state.autoUpdateFollowing) {
      const proposed = this.prepareOperation(state, { kind: 'insert', index, definition });
      definition.id = proposed.definitions[index].id;
    }
    this.patch({ modal: { kind: 'field', index, insert: true, definition }, error: '' });
  }
  confirmField(definition: Definition) {
    const state = this.editorState(), modal = state.modal;
    if (!state.editor || modal?.kind !== 'field') return;
    const index = modal.index;
    if (!String(definition.name ?? '').trim()) return this.patch({ error: '遥测名称不能为空。' });
    const success = this.operate({ kind: modal.insert ? 'insert' : 'replace', index, definition }, true);
    if (!success) return;
    this.patch({ modal: null, error: '', ...(modal.insert ? { editorFocus: {
      rowIndex: index, packetId: definition.packetBindings?.[0]?.packetId ?? definition.packetId,
    } } : {}) });
  }
  private prepareOperation(state: TmState, operation: EditorOperation) {
    const scoped = operation.kind !== 'delete' && state.protocol?.protocolSourceId
      ? { ...operation, definition: { ...operation.definition,
        identity: { ...identity(operation.definition), sourceId: state.protocol.protocolSourceId } } } : operation;
    return applyEditorOperation(state.definitions, scoped, state.autoUpdateFollowing, state.metadata ?? {});
  }
  operate(operation: EditorOperation, fromFieldDialog = false) {
    try {
      const state = this.editorState();
      const result = this.prepareOperation(state, operation);
      if (fromFieldDialog && operation.kind !== 'delete') {
        const requested = String(operation.definition.id).trim();
        const applied = result.definitions[operation.index];
        if (requested !== applied.id) {
          if (!state.autoUpdateFollowing) throw new Error('同一来源、分包和路由中的遥测 ID 重复。');
          // A manually entered ID overrides the predicted insertion ID, just as when editing the row afterwards.
          const override = applyEditorOperation(result.definitions, {
            kind: 'replace', index: operation.index, definition: { ...applied, id: requested },
          }, false, state.metadata ?? {});
          result.definitions = override.definitions;
          result.issues = override.issues;
        }
        const problem = result.issues.find(issue => issue.telemetryId === requested);
        if (problem) throw new Error(problem.message);
      }
      const rewritten = rewriteProtocolReferences(state.metadata ?? {}, state.definitions, result.referenceChanges);
      const issues = [...result.issues, ...rewritten.issues];
      this.patchEditor({ definitions: result.definitions, metadata: rewritten.metadata, editorIssues: issues, dirty: true });
      return true;
    } catch (error) {
      this.patch({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }
  metadata(metadata: Definition) { this.patchEditor({ metadata, dirty: true }); }
  async organizePacket(args:Definition){const state=this.getSnapshot();if(!state.protocol||state.dirty||state.editor?.dirty){this.patch({error:'请先保存或放弃当前草稿。'});return;}
    await this.run('整理分包',async()=>{const result=await this.request('tm.packet.organize',{resourceId:state.protocol!.resourceId,version:state.protocol!.version,...args});
      if(args.action==='move'){await this.loadProtocol(state.protocol!.resourceId,'tm.protocol.snapshot',state.modelId,false);const remap=(ref:Reference)=>ref.sourceId===args.protocolSourceId&&ref.packetId===args.packetId&&result.telemetryIds?.includes(ref.telemetryId)?{...ref,sourceId:args.targetSourceId}:ref;this.patch({packet:JSON.stringify([args.targetSourceId,args.packetId,'']),selected:state.selected.map(key=>{const [sourceId,packetId,telemetryId]=JSON.parse(key);return refKey(remap({sourceId,packetId,telemetryId}));}),plotSamples:[],plotReferences:state.plotReferences.map(remap)});}
      await this.refresh();this.patch({modal:null,notice:'分包组织已保存。'});
    });
  }
  async movePacket(sourceId: string, packetId: string, targetIndex: number) {
    const state = this.getSnapshot();
    if (!state.protocol || state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃当前草稿，再移动分包。' });
      return;
    }
    const resourceId = state.protocol.resourceId;
    await this.run('移动分包', async () => {
      const protocolSourceId = sourceId || undefined;
      const saved = await this.request('tm.protocol.snapshot', { resourceId, protocolSourceId, saved: true, limit: 1 }, state.modelId);
      const metadata = saved.protocol ?? saved.metadata;
      const model = metadata?.telemetryModel;
      const packets: Definition[] = [...(model?.packets ?? [])];
      const index = packets.findIndex(packet => packet.id === packetId);
      if (index < 0 || !Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= packets.length) throw new Error('分包或目标位置已变化，请重新选择。');
      const [packet] = packets.splice(index, 1);
      packets.splice(targetIndex, 0, packet);
      const result = await this.request('tm.protocol.patch', { resourceId, protocolSourceId, version: saved.version,
        metadata: { telemetryModel: { ...model, packets }, packetOrder: packets.map(item=>item.name??item.id) },
      }, state.modelId);
      if (result.status !== 'OK' || result.valid === false) throw new Error(result.message ?? '分包顺序校验未通过。');
      if (!result.pendingApply) await this.loadProtocol(resourceId, 'tm.protocol.snapshot', state.modelId, false);
      this.patch({ modal: null, notice: result.pendingApply ? '分包顺序已保存，下次启动接收时生效。' : '分包顺序已保存。' }, state.modelId);
    });
  }
  async editRegisteredProtocol(resourceId: string, protocolSourceId?: string) {
    const state = this.getSnapshot();
    if ((state.dirty && state.protocol?.resourceId === resourceId) ||
        (state.editor?.dirty && state.editor.protocol?.resourceId === resourceId)) {
      this.patch({error:'请先保存或放弃此协议文件的草稿。'});
      return;
    }
    await this.run('读取协议编辑草稿', async () => {
      const editor = await this.readSavedDraft(state.modelId, resourceId, protocolSourceId);
      this.patch({ editor, modal: null }, state.modelId);
    });
  }
  private async readSavedDraft(modelId: string, resourceId: string, protocolSourceId?: string): Promise<ProtocolDraft> {
    const info = await this.request('tm.protocol.snapshot', { resourceId, protocolSourceId, saved:true, limit:1000 }, modelId);
    const definitions = [...(info.definitions ?? [])];
    for (let offset=definitions.length; offset<info.total;) {
      const page = await this.request('tm.protocol.snapshot', {resourceId,protocolSourceId,saved:true,offset,limit:1000}, modelId);
      if (!page.definitions?.length || page.version !== info.version) throw new Error('协议在分页读取期间改变，请重新打开。');
      definitions.push(...page.definitions);offset=definitions.length;
    }
    const metadata=info.protocol??info.metadata;
    return { protocol: { ...info, resourceId, protocolSourceId }, definitions, originals: definitions,
      metadata, originalMetadata: metadata, editorIssues: [], dirty: false };
  }
  async selectImportTarget(resourceId: string) {
    const state = this.getSnapshot(), editor = state.editor;
    if (state.busy || !editor?.importDraft || editor.packetImport || editor.importDraft.protocolSetResourceId) return;
    const previousOffset = editor.importTarget?.previousOffset ?? Number(editor.metadata?.edsByteOffset ?? 0);
    await this.run('读取目标协议', async () => {
      const base = resourceId ? await this.readSavedDraft(state.modelId, resourceId) : undefined;
      if (base && (!base.metadata || base.metadata.documentType === 'vtm.protocol-set' || !base.protocol?.version))
        throw Error('请选择已登记的单个遥测协议 JSON。');
      if (state.modelId !== this.selectedId || this.getSnapshot().editor !== editor) return;
      const offset = base ? Number(base.metadata?.edsByteOffset ?? 0) : previousOffset;
      const definitions = offsetDefinitions(editor.definitions, Number(editor.metadata?.edsByteOffset ?? 0), offset);
      this.patchEditor({ importTarget: base ? { resourceId, base, previousOffset, packet: workbookDestination(editor, base) } : undefined,
        definitions, metadata: { ...editor.metadata, edsByteOffset: offset }, offsetText: undefined, offsetError: undefined });
    });
  }
  async editSource(protocolSourceId: string) { const state = this.getSnapshot(); if (!state.protocol) return; if (state.editor?.dirty) { this.patch({ error: '请先保存或放弃当前草稿，再切换来源。' }); return; } await this.run('打开来源协议编辑器', async () => {
    const resourceId = state.protocol!.resourceId, info = await this.request('tm.protocol.snapshot', { resourceId, protocolSourceId, saved: true, limit: 1000 }), definitions = [...(info.definitions ?? info.telemetry ?? [])];
    for (let offset = definitions.length; offset < info.total;) { const part = await this.request('tm.protocol.snapshot', { resourceId, protocolSourceId, saved: true, offset, limit: 1000 }), rows = part.definitions ?? part.telemetry ?? []; if (!rows.length) throw new Error('来源定义分页不完整。'); definitions.push(...rows); offset = definitions.length; }
    this.patch({ editor: { protocol: { ...state.protocol, ...info, resourceId, setMetadata: state.protocol?.setMetadata ?? state.metadata, protocolSourceId }, definitions: protocolSourceId ? definitions.map(d => ({ ...d, identity: { ...identity(d), sourceId: protocolSourceId } })) : definitions, originals: structuredClone(definitions), metadata: structuredClone(info.protocol ?? info.metadata), originalMetadata: structuredClone(info.protocol ?? info.metadata), editorIssues: [], dirty: false } });
  }); }
  async preference(value: boolean) { this.patch({ autoUpdateFollowing: value }); await this.run('保存编辑偏好', async () => { await this.savePreferences(this.selectedId, { autoUpdateFollowing: value }); }); }
  select(key: string, additive: boolean, column?: string) { const state = this.getSnapshot(); this.patch({ selected: additive ? state.selected.some(k => k === key) ? state.selected.filter(k => k !== key) : [...state.selected, key] : [key], ...(column ? { activeCell: { key, column } } : {}) }); }
  display(patch: Definition) {
    const state = this.getSnapshot(), modelId = state.modelId;
    this.patch({ tableDisplay: { ...state.tableDisplay, ...patch },
      ...(typeof patch.twoColumns === 'boolean' ? { twoColumns: patch.twoColumns } : {}) }, modelId);
    if (modelId && this.isPanelOwner()) void this.savePreferences(modelId, { tableDisplay: patch })
      .catch(error => this.patch({ notice: '显示设置未保存：' + (error instanceof Error ? error.message : String(error)) }, modelId));
  }
  saveWorkspaceDock(value: WorkspaceDockPreference) {
    if (!this.isPanelOwner() || !this.selectedId) return;
    const modelId = this.selectedId;
    const pages = this.getSnapshot().pages;
    const saved = new Set(pages.filter(page => page.saved && !page.dirty).map(page => page.id));
    const primary = value.primary === 'live' || saved.has(value.primary) ? value.primary : 'live';
    const rightPages = [...new Set(value.rightPages.filter(id => saved.has(id) && id !== primary))];
    const detached = [...new Set(value.detached.filter(id => saved.has(id) && id !== primary && !rightPages.includes(id)))];
    const dock: WorkspaceDockPreference = {
      primary, rightPages,
      ...(value.activeRight && rightPages.includes(value.activeRight) ? { activeRight: value.activeRight }
        : rightPages.length ? { activeRight: rightPages.at(-1) } : {}),
      detached,
      splitRatio: Math.max(0.25, Math.min(0.75, Number(value.splitRatio) || 0.5)),
    };
    this.patch({ workspaceDock: dock }, modelId);
    // The splitter already persists on pointer-up. Start saving immediately so
    // closing the detached window cannot discard a queued debounce timer.
    void this.savePreferences(modelId, { workspaceDock: dock })
      .catch(error => this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId));
  }
  beginSelection(request: TelemetryBrowseRequest) {
    const state = this.getSnapshot();
    if (state.selectionRequest || state.historyReplay || !state.modelId || state.editor || state.modal) {
      request.cancelled();
      return false;
    }
    const labels = selectionLabels(state);
    const catalog = new Map<string, Definition>();
    const byId = new Map<string, string[]>();
    const excluded = new Set(request.comparison?.excluded.map(v => refKey(identity(v))));
    const archivedKeys = request.comparison ? new Set<string>() : undefined;
    for (const definition of state.definitions) {
      for (const ref of definitionReferences(definition)) {
        const key = refKey(ref);
        if (catalog.has(key) || excluded.has(key)) continue;
        catalog.set(key, { ...definition, ...labels(definition, ref), identity: ref });
      }
    }
    // This extra catalog exists only for a single report selection. Do not
    // load an old protocol, register its bindings or replace live definitions.
    for (const variable of request.comparison?.archived ?? []) {
      const ref = identity(variable), key = refKey(ref);
      if (!ref.telemetryId || catalog.has(key) || excluded.has(key)) continue;
      archivedKeys!.add(key);
      catalog.set(key, { id: ref.telemetryId, name: variable.name || ref.telemetryId,
        unit: variable.unit, identity: ref, sourceName: ref.sourceId, packetName: ref.packetId });
    }
    for (const [key, definition] of catalog) {
      const id = definition.identity.telemetryId;
      const matches = byId.get(id) ?? [];
      matches.push(key);
      byId.set(id, matches);
    }
    const keys = new Set<string>();
    let message = '';
    const preload = (ref: Reference) => {
      const matches = (byId.get(ref.telemetryId) ?? []).filter(key => {
        const identity = catalog.get(key)!.identity;
        return (!ref.sourceId || ref.sourceId === identity.sourceId) && (!ref.packetId || ref.packetId === identity.packetId);
      });
      if (matches.length === 1) keys.add(matches[0]);
      else message = '部分原有遥测缺失或存在多个绑定，请重新选取。';
    };
    for (const item of request.initial ?? []) preload(identity(item));
    const initialIds = new Set([...keys].map(key => catalog.get(key)!.identity.telemetryId));
    for (const id of request.ids) if (!initialIds.has(id)) preload({ telemetryId: id, sourceId: '', packetId: '' });
    if (request.max > 0 && keys.size > request.max) message = '最多选择 ' + request.max + ' 项遥测，请移除多余选项。';
    if (!catalog.size) message = request.comparison ? '没有可添加的对比曲线。' : '请先加载遥测协议后再浏览选取。';
    this.patch({ selectionRequest: { ...request, keys: [...keys], catalog, archivedKeys, message,
      protocolVersion: state.protocol?.version, protocolId: state.protocol?.resourceId },
      page: 'live', packet: '', comparison: undefined, query: '', selected: [], activeCell: undefined });
    return true;
  }

  addSelection(keys: string[]) {
    const request = this.getSnapshot().selectionRequest;
    if (!request) return;
    const next = new Set(request.keys);
    let message = '';
    for (const key of keys) {
      if (next.has(key)) continue;
      if (!request.catalog.has(key)) { message = '该遥测不在当前协议中。'; continue; }
      if (request.max > 0 && next.size >= request.max) {
        message = '最多选择 ' + request.max + ' 项遥测，请先移除已有选择。';
        break;
      }
      next.add(key);
    }
    this.patch({ selectionRequest: { ...request, keys: [...next], message } });
  }

  removeSelection(keys?: string[]) {
    const request = this.getSnapshot().selectionRequest;
    if (!request) return;
    const remove = new Set(keys);
    this.patch({ selectionRequest: { ...request, keys: keys ? request.keys.filter(key => !remove.has(key)) : [],
      message: '' } });
  }

  finishSelection(clickedKey?: string) {
    if (clickedKey) this.addSelection([clickedKey]);
    const request = this.getSnapshot().selectionRequest;
    if (!request || (clickedKey && !request.keys.includes(clickedKey)) ||
        (!request.keys.length && !request.allowEmpty) || (request.max > 0 && request.keys.length > request.max)) return;
    const rows = request.keys.map(key => request.catalog.get(key)!);
    this.patch({ selectionRequest: undefined, selected: [], activeCell: undefined });
    request.completed(rows);
  }

  cancelSelection(restore = true) {
    const request = this.getSnapshot().selectionRequest;
    if (!request) return;
    this.patch({ selectionRequest: undefined, selected: [], activeCell: undefined });
    if (restore) request.cancelled(); else request.cancelled(false);
  }

  selectedDefinitions(): Definition[] {
    const state = this.getSnapshot();
    if (!state.selected.length) return [];
    const index = indexDefinitions(state.definitions);
    return state.selected.flatMap(key => {
      const definition = index.get(key);
      if (!definition) return [];
      const [sourceId, packetId, telemetryId] = JSON.parse(key) as string[];
      return [{ ...definition, identity: { sourceId, packetId, telemetryId } }];
    });
  }
  async validate() { await this.run('校验协议', async () => { const state = this.editorState();
    if (state.editor?.offsetError) throw Error(state.editor.offsetError);
    if (state.editor?.importDraft) {
      const result = await this.request('tm.protocol.importValidate', { draftId: state.editor.importDraft.draftId, protocol: this.importProtocol() });
      this.patchEditor({ importDraft: { ...state.editor.importDraft, ...result, definitions: undefined } });
      return;
    }
    const changes = this.changes(state), common: Definition = { resourceId: state.protocol?.resourceId,
      protocolSourceId: state.protocol?.protocolSourceId, version: state.protocol?.version, changes,
      metadata: state.metadata, issueQuery: '', issueOffset: 0, issueLimit: 50,
      ...(!state.protocol ? { protocol: { ...state.metadata, telemetry: state.definitions.map(storedDefinition) } } : {}) };
    let result = await this.request('tm.protocol.validate', { ...common, issueSeverity: 'error' });
    if (!Number(result.errorTotal) && Number(result.warningTotal) > 0)
      result = await this.request('tm.protocol.validate', { ...common, issueSeverity: 'warning' });
    const issueSeverity: IssueSeverity = Number(result.errorTotal) > 0 ? 'error'
      : Number(result.warningTotal) > 0 ? 'warning' : 'all';
    this.patch({ modal: { kind: 'issues', result, issueSeverity, issueQuery: '' }, notice: result.valid ? '协议校验通过。' : '' }); }); }
  private changes(state: TmState) { const changes: Definition[] = []; for (let index = state.originals.length - 1; index >= 0; index--) if (index >= state.definitions.length) changes.push({ index, definition: null }); state.definitions.forEach((definition, index) => { const stored = storedDefinition(definition); if (JSON.stringify(stored) !== JSON.stringify(storedDefinition(state.originals[index] ?? {}))) changes.push({ index, definition: stored }); }); return changes; }
  async save(saveTo?: Record<string, unknown>, overwrite = false) {
    const isNew = this.getSnapshot().editor?.isNew;
    let savedCopy: { modelId: string; resourceId: string; protocolSourceId?: string } | undefined;
    await this.run('保存遥测协议', async () => {
      const state = this.editorState();
      if (state.editor?.offsetError) throw Error(state.editor.offsetError);
      if (state.editor?.packetImport || state.editor?.importTarget) throw Error('请先将分包加入编辑草稿。');
      if (saveTo && !/\.json$/i.test(String(saveTo.relativePath ?? ''))) throw new Error('请先将协议保存为 .json，再通过“导出”选择 XLSX 或 XML。');
      if (state.editor?.isNew) {
        if (!saveTo) throw new Error('请选择遥测协议保存目录和文件名。');
        const created = await this.request('tm.protocol.create', {
          protocol: { ...state.metadata, telemetry: state.definitions.map(storedDefinition) },
          saveTo, overwrite: false, limit: 1,
        });
        if (created.status !== 'OK' || typeof created.catalogResourceId !== 'string')
          throw new Error(created.message ?? '新建遥测协议保存或型号库登记失败。');
        savedCopy = { modelId: state.modelId, resourceId: created.catalogResourceId };
        this.patch({ editor: undefined, modal: null }, state.modelId);
        await this.library.refresh();
        await this.refresh();
        return;
      }
      if (state.editor?.importDraft && saveTo) {
        const result = await this.request('tm.protocol.importConfirm', { draftId: state.editor.importDraft.draftId, protocol: this.importProtocol(), saveTo, overwrite });
        if (result.status !== 'OK' || result.valid === false) { this.patchEditor({ importDraft: { ...state.editor.importDraft, ...result } }); this.patch({ modal: null }); return; }
        this.patch({ editor: undefined, modal: null });
        await this.library.refresh();
        await this.refresh();
        this.patch({ notice: result.pendingApply ? '协议已保存，待重新加载后生效。' : '已保存规范化协议。可在协议集中选择加载。' }, state.modelId);
        return;
      }
      if (!state.protocol) return;
      if (state.definitions.some(d => JSON.stringify(d).includes('__deleted__')) || JSON.stringify(state.metadata ?? {}).includes('__deleted__')) throw new Error('协议含有已删除遥测的公式或条件引用，请修复后再保存。');
      const setRoot = state.metadata?.documentType === 'vtm.protocol-set' && !state.protocol.protocolSourceId;
      if (setRoot && !saveTo) throw new Error('请在协议集来源管理中选择“编辑来源”，再修改来源内的遥测。');
      const result = await this.request('tm.protocol.patch', {
        resourceId: state.protocol.resourceId, protocolSourceId: state.protocol.protocolSourceId, version: state.protocol.version,
        ...(!setRoot ? { changes: this.changes(state), metadata: state.metadata } : {}),
        ...(saveTo ? { saveTo, overwrite } : {}), limit: 1,
      });
      if (result.valid === false || result.status === 'VALIDATION_FAILED') { this.patch({ modal: { kind: 'issues', result } }); return; }
      this.patch({ editor: undefined, modal: null }, state.modelId);
      if (saveTo && result.catalogResourceId) {
        savedCopy = { modelId: state.modelId, resourceId: result.catalogResourceId, protocolSourceId: state.protocol.protocolSourceId };
        await this.library.refresh();
      }
      await this.refresh();
      this.patch({ notice: result.pendingApply ? '协议已保存，下次启动接收时生效。'
        : savedCopy ? '协议已另存并登记。' : '协议已保存。' }, state.modelId);
    });
    if (savedCopy && savedCopy.modelId === this.selectedId) {
      await this.editRegisteredProtocol(savedCopy.resourceId, savedCopy.protocolSourceId);
      if (!this.getSnapshot().error) this.patch({ notice: isNew ? '遥测协议已保存并登记。' : '协议已另存并登记。' }, savedCopy.modelId);
    }
  }
  reloadChangedProtocol() { return this.run('重新加载协议', async () => {
    const state = this.getSnapshot(), modelId = this.selectedId;
    const status = await this.request('tm.runtime.status', {}, modelId);
    const activeResourceId = status.activeResourceId ?? state.status?.activeResourceId;
    const resourceId = String(activeResourceId ?? state.protocol!.resourceId);
    await this.loadProtocol(resourceId, resourceId === state.protocol?.resourceId ? 'tm.protocol.open' : 'tm.protocol.snapshot', modelId, false);
  }); }
  discard() { const state = this.getSnapshot(); this.patch({ definitions: structuredClone(state.originals), metadata: structuredClone(state.originalMetadata), dirty: false, externalChange: false, modal: null }); }
  async rememberSaveLocation(group:SaveLocationGroup,sourceId:string,relativePath:string,modelId=this.selectedId) { const location={sourceId,relativeDirectory:destinationDirectory(relativePath)},state=this.states.get(modelId)??initial(modelId);this.patch({saveLocations:{...state.saveLocations,[group]:location}},modelId);try {await this.savePreferences(modelId,{saveLocations:{[group]:location}});}catch(error){this.patch({notice:'文件操作已完成，但保存位置偏好未能持久化：'+(error instanceof Error?error.message:String(error))},modelId);} }
  async addPage(includeSelection = false) { await this.run('创建临时页面', async () => { const state = this.getSnapshot(); const names = new Set(state.pages.map(page => page.name)); let number = 1; while (names.has('临时页面 ' + number)) number++; const name = '临时页面 ' + number; const result = await this.request('tm.page.create', { name, references: includeSelection ? this.selectedDefinitions().map(identity) : [], layout: { twoColumns: state.twoColumns }, protocolResourceId: state.protocol?.resourceId }); const page = result.page ?? result; await this.refresh(); this.patch({ page: page.id, modal: null }); }); }
  async addPlotPage(type: TmState['plotType'] = 'time', references: Reference[] = []) {
    await this.run('创建临时绘图', async () => {
      const state = this.getSnapshot(), names = new Set(state.pages.map(page => page.name));
      let number = 1;
      while (names.has('实时绘图 ' + number)) number++;
      const result = await this.request('tm.page.create', {
        name: '实时绘图 ' + number, references,
        layout: { kind: 'plot', paused: false, plotSettings: { type, references } },
        protocolResourceId: state.protocol?.resourceId,
      }, state.modelId);
      const page = result.page ?? result;
      if (this.selectedId !== state.modelId) return;
      await this.refresh();
      this.patch({ page: page.id, modal: null }, state.modelId);
    });
  }
  async updatePlotPage(page: Page, patch: { plotSettings?: Definition; paused?: boolean; references?: Reference[] }) { const layout={...(page.layout??{}),kind:'plot' as const,...(patch.plotSettings?{plotSettings:patch.plotSettings}:{}),...(patch.paused!==undefined?{paused:patch.paused}:{})}; await this.updatePage(page,{layout,references:patch.references??page.references}); }
  clearPlotPage(pageId: string) { const streams={...this.getSnapshot().plotStreams,[pageId]:{samples:[],cursor:this.getSnapshot().plotStreams[pageId]?.cursor,gap:false}}; this.patch({plotStreams:streams}); }
  async addSelectionToPage(targetPageId?: string) {
    const state = this.getSnapshot();
    const page = targetPageId
      ? state.pages.find(item => item.id === targetPageId && item.layout?.kind !== 'plot')
      : state.pages.find(item => item.id === state.page) ?? state.pages.find(item => item.id === state.recentPageId);
    if (targetPageId && !page) { this.patch({ error: '目标遥测页面已经关闭。' }); return; }
    if (!page) { await this.addPage(true); return; }
    const references = [...new Map([...page.references, ...this.selectedDefinitions().map(identity)].map(ref => [refKey(ref), ref])).values()];
    await this.updatePage(page, { references });
    if (page.saved && !this.getSnapshot().error) {
      const updated = this.getSnapshot().pages.find(item => item.id === page.id);
      if (updated) await this.savePage(updated);
    }
    if (targetPageId && !this.getSnapshot().error) this.patch({ page: page.id, modal: null });
  }
  async addSelectionToPlotPage(targetPageId: string) {
    const snapshot = this.getSnapshot();
    const page = snapshot.pages.find(item => item.id === targetPageId && item.layout?.kind === 'plot');
    if (!page) { this.patch({ error: '目标绘图页面已经关闭。' }); return; }
    const current = await this.flushPageEdits(page);
    if (!current) return;
    const references = this.selectedDefinitions().map(identity);
    await this.run('加入目标绘图页面', async () => {
      const { appendPlotPageReferences } = await import('./plot-model.js');
      const update = appendPlotPageReferences(current, references);
      await this.request('tm.page.update', { pageId: current.id, expectedRevision: current.revision, ...update });
      await this.refresh();
      const refreshed = this.getSnapshot().pages.find(item => item.id === current.id);
      if (refreshed?.saved) await this.request('tm.page.save', { pageId: refreshed.id, expectedRevision: refreshed.revision });
      await this.refresh();
      this.patch({ page: current.id, modal: null, notice: refreshed?.saved ? '已加入并保存常用绘图。' : '已加入临时绘图。' });
    });
  }
  async updatePage(page: Page, value: Record<string, unknown>) { await this.run('更新页面', async () => { await this.request('tm.page.update', { pageId: page.id, expectedRevision: page.revision, ...value }); await this.refresh(); }); }
  async copyPage(page: Page, saveAsFavorite = page.saved) {
    const current = await this.flushPageEdits(page);
    if (!current) return;
    await this.run('复制页面', async () => {
      const result = await this.request('tm.page.create', { name: current.name + ' 副本', references: current.references,
        layout: current.layout, protocolResourceId: current.protocolResourceId ?? this.getSnapshot().protocol?.resourceId });
      const created = result.page ?? result;
      if (saveAsFavorite) await this.request('tm.page.save', { pageId: created.id, expectedRevision: created.revision });
      await this.refresh();
      this.patch({ page: created.id, notice: saveAsFavorite ? '已复制为常用页面。' : '已复制临时页面。' });
    });
  }
  async setPlotPaused(page: Page, paused: boolean) { await this.updatePlotPage(page,{paused}); }
  async closePage(page: Page, discard = false) { if ((!page.saved || page.dirty) && !discard) { this.patch({ modal: { kind: 'close-page', page } }); return; } this.patch({ page: 'live', modal: null }); }
  async savePage(page: Page) {
    const current = await this.flushPageEdits(page);
    if (!current) return;
    await this.run('保存页面', async () => {
      await this.request('tm.page.save', { pageId: current.id, expectedRevision: current.revision });
      await this.refresh();
      this.patch({ modal: null, notice: '页面已保存到当前型号。' });
    });
  }
  async savePageToProtocolSet(page: Page) {
    const current = await this.flushPageEdits(page);
    const active = this.getSnapshot().protocol;
    if (!current || !active) return;
    await this.run('保存页面到协议集', async () => {
      const saved = await this.request('tm.page.saveToProtocolSet', {
        pageId: current.id, expectedRevision: current.revision,
        protocolResourceId: active.resourceId, expectedVersion: active.version,
      });
      this.patch({ protocol: { ...active, version: saved.version ?? active.version }, notice: '页面已保存到当前协议集。' });
      await this.refresh();
    });
  }
  async plot(type: TmState['plotType']) {
    const selected = this.selectedDefinitions().map(identity);
    if (!selected.length) { this.patch({ error: '请先选择需要绘图的遥测。' }); return; }
    if (type === 'xy' && selected.length !== 2 || type === 'xyz' && selected.length !== 3) {
      this.patch({ error: type === 'xy' ? 'XY 图需要选择两个遥测。' : 'XYZ 图需要选择三个遥测。' });
      return;
    }
    await this.addPlotPage(type, selected);
  }
  desktopQuit() {
    type Pending = Pick<Page, 'id' | 'name' | 'revision'> & { modelId: string };
    let decision: Pending[] | undefined;
    const pending = async (): Promise<Pending[]> => {
      await this.flushPreferences();
      const result = await this.call('pending_pages', {});
      if (result.status !== 'OK' || !Array.isArray(result.pages))
        throw new Error(result.message || '无法读取未保存的遥测页面。');
      return result.pages;
    };
    return {
      inspect: async () => {
        decision = undefined;
        if ([...this.states.values()].some(s => s.busy || s.editor?.dirty || s.editor?.importDraft || s.dirty))
          throw new Error('请先完成遥测操作，保存或放弃协议草稿后再退出。');
        decision = await pending();
        const models = this.library.getSnapshot().models;
        return decision.map(page => (models.find(m => m.id === page.modelId)?.name ?? page.modelId) + ' · ' + page.name);
      },
      finish: async (action: 'save' | 'discard') => {
        const pages = decision;
        decision = undefined;
        if (!pages || (action !== 'save' && action !== 'discard')) throw new Error('请重新确认退出。');
        for (const page of pages) {
          await this.request('tm.page.' + action, { pageId: page.id, expectedRevision: page.revision }, page.modelId);
        }
        // Refresh from the Host. Updating the saved-page list can itself enqueue a dock write.
        for (const modelId of new Set(pages.map(page => page.modelId))) {
          if (!this.states.has(modelId)) continue;
          const result = await this.request('tm.page.list', {}, modelId);
          this.patch({ pages: result.pages }, modelId);
        }
        if ((await pending()).length) throw new Error('另有遥测页面已修改，请重新确认退出。');
        await this.flushPreferences();
      },
    };
  }
  hasUnsavedChanges() { return this.preferenceWrites.size > 0 || [...this.states.values()].some(s => s.editor?.dirty || s.editor?.importDraft || s.dirty || s.pages.some(page=>!page.saved||page.dirty)); }
  dispose() { this.cancelSelection(false); this.disposed = true; this.detachedRead?.abort(); for (const controller of this.valueAbort.values()) controller.abort(); this.off(); this.listeners.clear(); }
}
