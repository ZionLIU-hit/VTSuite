import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { destinationDirectory, type SaveLocations, type SaveLocationGroup } from './save-locations.js';
import type { TmCall, TmResult } from './remote.js';
import { applyEditorOperation, rewriteProtocolReferences, type EditorIssue, type EditorOperation } from '../../vtsuite-telemetry/src/editor-operations.js';
import type { IssueSeverity, ProtocolIssue } from './issue-panel.js';
import { newTelemetryProtocol } from '../../vtsuite-telemetry/src/protocol-defaults.js';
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
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value as Definition).sort()
    .map(key => JSON.stringify(key) + ':' + stableJson((value as Definition)[key])).join(',') + '}';
  return JSON.stringify(value) ?? 'undefined';
};
export const refKey = (r: Reference) => JSON.stringify([r.sourceId, r.packetId, r.telemetryId]);
export interface Page { id: string; name: string; references: Reference[]; layout?: Record<string, any>; order?: number; saved: boolean; dirty?: boolean; revision: string; protocolResourceId?: string }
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
export interface TmState {
  modelId: string; resources: Definition[]; libraryCategories: string[]; packetOrganizations?: Record<string, any>; saveLocations: SaveLocations; protocol?: TmResult; definitions: Definition[]; originals: Definition[]; metadata?: Definition; originalMetadata?: Definition;
  editor?: ProtocolDraft; editorFocus?: { rowIndex: number; field?: string; edit?: boolean; packetId?: string }; recentPageId?: string; page: string; packet: string; comparison?: { left: string; right: string }; query: string; selected: string[]; activeCell?: { key: string; column: string }; values: Record<string, Definition>; paused: boolean; twoColumns: boolean; autoUpdateFollowing: boolean;
  selectionRequest?: {max:number;ids:string[];protocolVersion?:string;protocolId?:string;completed(definitions:Definition[]):void;cancelled():void};
  dirty: boolean; editorIssues: EditorIssue[]; externalChange: boolean; busy: string; error: string; notice: string; status?: TmResult; pages: Page[]; plotStreams: Record<string, { samples: PlotSample[]; originNs?: string; cursor?: string; gap?: boolean; streamEpoch?: string }>; plotReferences: Reference[]; plotSamples: PlotSample[]; plotType: 'time' | 'step' | 'xy' | 'xyz'; plotTemplates: any[]; tableDisplay: Definition; agentExpanded: boolean; modal: { kind: string; [key: string]: any } | null;
}
type ProtocolDraft = Pick<TmState, 'protocol' | 'definitions' | 'originals' | 'metadata' | 'originalMetadata' | 'dirty' | 'editorIssues'> & { importDraft?: TmResult; sourceName?: string; isNew?: boolean };
const initial = (modelId: string): TmState => ({ modelId, resources: [], libraryCategories: [], saveLocations: {}, definitions: [], originals: [], page: 'live', packet: '', query: '', selected: [], values: {}, paused: false, twoColumns: true, autoUpdateFollowing: false, dirty: false, editorIssues: [], externalChange: false, busy: '', error: '', notice: '', pages: [], plotStreams: {}, plotReferences: [], plotSamples: [], plotType: 'time', plotTemplates: [], tableDisplay: {}, agentExpanded: false, modal: null });
export class TelemetryController {
  addToMonitoring?: (definitions: Definition[]) => void;

  private states = new Map<string, TmState>(); private empty = initial(''); private listeners = new Set<() => void>(); private off: () => void; private selectedId: string; private polling = false; private visibleReferences = new Map<string, Reference[]>(); private disposed = false; private displayTimers = new Map<string, ReturnType<typeof setTimeout>>(); private syncCount = 0; private stamps = new Map<string, string>(); private resourceSync = new Map<string,string>(); private plotCursors = new Map<string,Map<string,string>>(); private plotOrigins = new Map<string,Map<string,string>>(); private activePlotPages = new Map<string,Set<string>>(); private issueRequest = 0;
  constructor(readonly library: LibraryController, readonly call: TmCall) { this.selectedId = library.getSnapshot().selectedId; this.off = library.subscribe(() => { const id = library.getSnapshot().selectedId; if (id !== this.selectedId) { const old=this.states.get(this.selectedId);if(old?.selectionRequest){old.selectionRequest.cancelled();this.states.set(this.selectedId,{...old,selectionRequest:undefined});} this.selectedId = id; this.visibleReferences.clear(); this.emit(); void this.refresh(); } }); }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  getSnapshot = () => { if (!this.selectedId) return this.empty; if (!this.states.has(this.selectedId)) this.states.set(this.selectedId, initial(this.selectedId)); return this.states.get(this.selectedId)!; };
  private emit() { for (const listener of this.listeners) listener(); }
  patch(value: Partial<TmState>, modelId = this.selectedId) { if (!modelId) { this.empty = { ...this.empty, ...value }; } else {
    const current = this.states.get(modelId) ?? initial(modelId);
    const next = { ...current, ...value };
    if (value.page && next.pages.some(page => page.id === value.page)) next.recentPageId = value.page;
    this.states.set(modelId, next);
  } this.emit(); }
  async request(method: string, args: Record<string, unknown> = {}, modelId = this.selectedId) { const result = await this.call('api', JSON.parse(JSON.stringify({ ...args, modelId, method }))); if (!['OK', 'VALIDATION_FAILED', 'IMPORT_REVIEW_REQUIRED', 'REVIEW_REQUIRED'].includes(result.status)) throw new Error(result.message ?? result.status); return result; }
  async run(label: string, action: () => Promise<void>) { this.patch({ busy: label, error: '', notice: '' }); try { await action(); } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }); } finally { this.patch({ busy: '' }); } }
  async refresh() {
    const modelId = this.selectedId;
    if (!modelId) return;
    try {
      const [resources, pages, preferences, categories] = await Promise.all([this.request('tm.protocol.list', {}, modelId), this.request('tm.page.list', {}, modelId), this.request('tm.preferences.get', {}, modelId), this.request('tm.library.category.list', {}, modelId)]);
      const resourceItems = [...(resources.items ?? resources.protocols ?? [])];
      let nextOffset = resources.nextOffset;
      while (nextOffset != null) { const page = await this.request('tm.protocol.list', { offset: nextOffset, limit: 200 }, modelId); resourceItems.push(...(page.items ?? [])); if (page.nextOffset === nextOffset) throw new Error('协议资源分页没有前进。'); nextOffset = page.nextOffset; }
      this.patch({ packetOrganizations: preferences.preferences?.packetOrganizations ?? {}, saveLocations: preferences.preferences?.saveLocations ?? {}, resources: resourceItems, libraryCategories: categories.categories ?? [], pages: pages.pages ?? pages.items ?? [], autoUpdateFollowing: !!preferences.preferences?.autoUpdateFollowing, plotTemplates: preferences.preferences?.plotTemplates ?? [], tableDisplay: preferences.preferences?.tableDisplay ?? {}, twoColumns: preferences.preferences?.tableDisplay?.twoColumns ?? this.states.get(modelId)?.twoColumns ?? true }, modelId);
    } catch (error) {
      this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId);
    }
  }
  private async refreshResources(modelId: string) { const [first,categories]=await Promise.all([this.request('tm.protocol.list',{},modelId),this.request('tm.library.category.list',{},modelId)]),items=[...(first.items??[])];let offset=first.nextOffset;while(offset!=null){const part=await this.request('tm.protocol.list',{offset,limit:200},modelId);items.push(...(part.items??[]));if(part.nextOffset===offset)throw new Error('协议资源分页没有前进。');offset=part.nextOffset;}this.patch({resources:items,libraryCategories:categories.categories??[]},modelId); }
  async poll() {
    if (!this.selectedId || this.polling || this.disposed) return; this.polling = true; const modelId = this.selectedId; let state = this.getSnapshot();
    try {
      const status = await this.request('tm.runtime.status', {}, modelId); this.patch({ status }, modelId);
      const pages = await this.request('tm.page.list', {}, modelId);
      const incoming: Page[] = pages.pages ?? pages.items ?? [];
      const previous = this.states.get(modelId)!.pages;
      const priorById = new Map(previous.map(page => [page.id, page]));
      const stable = incoming.map(page => priorById.get(page.id)?.revision === page.revision ? priorById.get(page.id)! : page);
      if (stable.length !== previous.length || stable.some((page,index) => page !== previous[index])) this.patch({ pages: stable }, modelId);
      const current = this.states.get(modelId)!;
      if (!current.busy && status.activeResourceId && (current.protocol?.resourceId !== status.activeResourceId || current.protocol?.version !== status.protocolVersion)) {
        if (current.dirty) this.patch({ externalChange: true }, modelId);
        else { if (current.editor?.dirty) this.patch({ externalChange: true }, modelId); await this.loadProtocol(String(status.activeResourceId), 'tm.protocol.snapshot', modelId, true); }
      }
      state = this.states.get(modelId)!;
      if (state.protocol) {
        const active = this.activePlotPages.get(modelId) ?? new Set<string>();
        const pages = state.pages.filter(page => page.layout?.kind === 'plot' && active.has(page.id));
        if (state.plotReferences.length && active.has('plot')) pages.push({id:'plot',name:'实时临时图',references:state.plotReferences,layout:{kind:'plot',plotSettings:{references:state.plotReferences}},saved:false,revision:''});
        const streams = { ...state.plotStreams };
        const cursors = this.plotCursors.get(modelId) ?? new Map<string, string>();
        const origins = this.plotOrigins.get(modelId) ?? new Map<string, string>();
        this.plotCursors.set(modelId, cursors);
        this.plotOrigins.set(modelId, origins);
        for (const page of pages) {
          const layout = page.layout ?? {}, references: Reference[] = layout.plotPanels?.length ? page.references ?? [] : layout.plotSettings?.references ?? page.references ?? [];
          if (layout.paused || !references.length) continue;
          const response = await this.request('tm.samples.read', { resourceId: state.protocol.resourceId, references, ...(cursors.has(page.id) ? { cursor: cursors.get(page.id) } : {}), limit: 256 }, modelId);
          const before = streams[page.id] ?? { samples: [] };
          const epochChanged=!!(before.streamEpoch&&response.streamEpoch&&before.streamEpoch!==response.streamEpoch);
          const previousSamples=epochChanged?[]:before.samples;
          if (epochChanged) origins.delete(page.id);
          if (!origins.has(page.id) && (response.items ?? []).length) origins.set(page.id, String(response.items[0].timestampNs));
          const appended = appendSampleBatches(previousSamples, response.items ?? [], origins.get(page.id), !!response.gap||epochChanged);
          if (response.nextCursor != null) cursors.set(page.id, String(response.nextCursor));
          streams[page.id] = { samples: appended.samples.slice(-10000), originNs: appended.originNs, cursor: cursors.get(page.id), gap: !!response.gap||epochChanged, streamEpoch:response.streamEpoch };
        }
        this.patch({ plotStreams: streams, ...(streams.plot ? { plotSamples:streams.plot.samples } : {}) }, modelId);
      }
      if (++this.syncCount % 5 === 0) { const sync = await this.call('synchronize', { modelId, ...(state.protocol ? { protocolResourceId: state.protocol.resourceId } : {}) }); const resourceRevision=String(sync.revision??'')+':'+String(sync.sourceRevision??'');if(this.resourceSync.get(modelId)!==resourceRevision){this.resourceSync.set(modelId,resourceRevision);await this.refreshResources(modelId);}const key = modelId + ':' + String(state.protocol?.resourceId ?? ''), previous = this.stamps.get(key); this.stamps.set(key, sync.protocolStamp ?? ''); if (previous !== undefined && previous !== sync.protocolStamp && state.protocol) { if (state.dirty) this.patch({ externalChange: true }, modelId); else if (state.editor?.dirty) this.patch({ externalChange: true }, modelId); } }
      if (state.protocol && !(state.dirty && state.externalChange)) {
        const refs = [...new Map([...[...this.visibleReferences.values()].flat(), ...state.plotReferences].map(r => [refKey(r), r])).values()];
        if (refs.length) {
          const result: TmResult = { status: 'OK', items: [] }; for(let offset=0;offset<refs.length;offset+=1000){const references=refs.slice(offset,offset+1000);let cursor=0;
            for(;;){const page=await this.request('tm.telemetry.values',{resourceId:state.protocol.resourceId,references,offset:cursor},modelId);result.items.push(...(page.items??[]));if(page.nextOffset==null)break;if(page.nextOffset<=cursor)throw new Error('遥测值分页未前进。');cursor=page.nextOffset;}}
          const next = { ...(this.states.get(modelId)?.values ?? {}) };for(const item of result.items??[])next[refKey(identity(item))]=item;
          this.patch({ ...(!current.paused ? { values: next } : {}) }, modelId);
        }
      }
    } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId); } finally { this.polling = false; }
  }
  visible(references: Reference[], consumerId = 'main') { if (references.length) this.visibleReferences.set(consumerId, references); else this.visibleReferences.delete(consumerId); }
  setActivePlotPages(modelId:string,pageIds:string[]) { const previous=this.activePlotPages.get(modelId)??new Set<string>(),next=new Set(pageIds);for(const id of previous)if(!next.has(id)){this.plotCursors.get(modelId)?.delete(id);this.plotOrigins.get(modelId)?.delete(id);const state=this.states.get(modelId);if(state?.plotStreams[id]){const streams={...state.plotStreams};delete streams[id];this.patch({plotStreams:streams,...(id==='plot'?{plotSamples:[]}:{})},modelId);}}this.activePlotPages.set(modelId,next); }
  async unloadProtocol() {
    const state = this.getSnapshot();
    if (!state.protocol) return;
    if (state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃协议草稿，再取消加载。' });
      return;
    }
    await this.run('取消加载遥测协议', async () => {
      await this.request('tm.protocol.close', { resourceId: state.protocol!.resourceId }, state.modelId);
      this.patch({ protocol: undefined, metadata: undefined, originalMetadata: undefined, editor: undefined,
        definitions: [], originals: [], values: {}, selected: [], activeCell: undefined, plotSamples: [],
        packet: '', comparison: undefined, page: 'live', externalChange: false, notice: '已取消加载遥测协议。' }, state.modelId);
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
    if (sourceFileToken) {
      const preview = await this.request('tm.protocolSet.replace', {
        resourceId, version: target.version, protocolSourceId, sourceFileToken, dryRun: true,
      }, state.modelId);
      if (preview.valid === false) throw new Error(preview.message ?? '替换来源未通过完整协议集校验。');
      if (!preview.sourceReplacementPreview) throw new Error('Host 未返回单文件替换影响预览。');
      return preview.sourceReplacementPreview;
    }
    if (!sourceResourceId) throw new Error('请选择普通遥测协议文件。');

    const readDefinitions = async (targetResourceId: string, targetSourceId?: string) => {
      const definitions: Definition[] = [];
      let offset = 0;
      let version = '';
      for (;;) {
        const page = await this.request('tm.protocol.snapshot', {
          resourceId: targetResourceId,
          ...(targetSourceId ? { protocolSourceId: targetSourceId } : {}),
          saved: true, offset, limit: 500,
        }, state.modelId);
        if (offset === 0) version = String(page.version ?? '');
        definitions.push(...(page.definitions ?? page.telemetry ?? []));
        const total = Number(page.total ?? definitions.length);
        if (definitions.length >= total) break;
        if (definitions.length <= offset) throw new Error('来源定义分页不完整。');
        offset = definitions.length;
      }
      return { definitions, version };
    };
    const [before, after] = await Promise.all([
      readDefinitions(resourceId, protocolSourceId), readDefinitions(sourceResourceId),
    ]);
    const validation = await this.request('tm.protocolSet.replace', {
      resourceId, version: target.version, protocolSourceId, sourceResourceId, dryRun: true,
    }, state.modelId);
    if (validation.valid === false) throw new Error(validation.message ?? '替换来源未通过完整协议集校验。');

    const indexById = (definitions: Definition[]) => {
      const result = new Map<string, Definition[]>();
      for (const definition of definitions) {
        const id = String(definition.id ?? definition.telemetryId ?? '');
        if (!id) continue;
        const entries = result.get(id) ?? [];
        entries.push(definition);
        result.set(id, entries);
      }
      return result;
    };
    const oldById = indexById(before.definitions), newById = indexById(after.definitions);
    const added: Definition[] = [], modified: Definition[] = [], deleted: Definition[] = [], conflicts: Definition[] = [];
    const changedIds = new Set<string>();
    const summarize = (id: string, definition?: Definition) => ({ id,
      name: String(definition?.name ?? definition?.telemetryName ?? ''),
    });
    const comparable = (definition: Definition) => {
      const value = { ...definition };
      delete value.identity;
      delete value.index;
      delete value.sourceId;
      delete value.protocolSourceId;
      return stableJson(value);
    };
    for (const id of new Set([...oldById.keys(), ...newById.keys()])) {
      const oldRows = oldById.get(id) ?? [], newRows = newById.get(id) ?? [];
      if (oldRows.length > 1 || newRows.length > 1) {
        conflicts.push(summarize(id, newRows[0] ?? oldRows[0]));
        changedIds.add(id);
      } else if (!oldRows.length) {
        added.push(summarize(id, newRows[0]));
      } else if (!newRows.length) {
        deleted.push(summarize(id, oldRows[0]));
        changedIds.add(id);
      } else if (comparable(oldRows[0]) !== comparable(newRows[0])) {
        modified.push(summarize(id, newRows[0]));
        changedIds.add(id);
      }
    }
    const affectedReferences = state.pages.flatMap(page => page.references
      .filter(ref => page.protocolResourceId === resourceId && ref.sourceId === protocolSourceId && changedIds.has(ref.telemetryId))
      .map(ref => ({ page: page.name, telemetryId: ref.telemetryId, saved: page.saved })));
    for (const view of root.displayViews ?? []) for (const ref of view.telemetry ?? view.references ?? []) {
      if (ref.sourceId === protocolSourceId && changedIds.has(String(ref.telemetryId ?? '')))
        affectedReferences.push({ page: String(view.name ?? view.pageId ?? '协议集显示页'), telemetryId: String(ref.telemetryId), saved: true });
    }
    const receiverState = await this.request('tm.source.list', {}, state.modelId).catch(() => ({} as Definition));
    const receiverChannels = (receiverState.configurations ?? []).filter((item: Definition) =>
      item.protocolResourceId === resourceId && (item.protocolSourceIds ?? []).includes(protocolSourceId))
      .map((item: Definition) => item.name ?? item.configurationId ?? '接收通道');
    return { targetVersion: target.version, sourceVersion: after.version, added, modified, deleted, conflicts,
      affectedReferences, receiverChannels, protocolSetName: root.protocolSetName, sourceName: source.groupName };
  }
  async loadProtocolSet(resourceId: string) {
    const state = this.getSnapshot();
    if (state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃协议草稿，再加载其他协议集。' });
      return;
    }
    await this.run('加载遥测协议集', () => this.loadProtocol(resourceId, 'tm.protocol.open', state.modelId, false, true));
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
    const info = await this.request(method, { resourceId, offset: 0, limit: 1000, ...(requireProtocolSet ? { requireProtocolSet } : {}) }, modelId), definitions = [...(info.definitions ?? info.telemetry ?? [])];
    for (let offset = definitions.length; offset < Number(info.total ?? definitions.length);) { const part = await this.request('tm.protocol.snapshot', { resourceId, offset, limit: 1000 }, modelId), rows = part.definitions ?? part.telemetry ?? []; if (!rows.length) throw new Error('协议分页未返回剩余遥测定义。'); definitions.push(...rows); offset = definitions.length; }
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
  async pickImportProtocol() {
    const current = this.getSnapshot();
    if (current.editor?.dirty || current.dirty) { this.patch({ error: '请先保存或放弃当前协议草稿。' }); return; }
    await this.run('导入遥测协议', async () => {
      const draft = await this.call('pick_import_protocol', { modelId: this.selectedId });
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
      const protocol = draft.protocol ?? draft.draft?.protocol ?? {};
      const telemetry = [...(draft.definitions ?? protocol.telemetry ?? [])];
      for (let offset = telemetry.length; offset < Number(draft.total ?? telemetry.length);) {
        const page = await this.request('tm.protocol.importPage', { draftId: draft.draftId, offset, limit: 500 });
        const rows = page.definitions ?? page.protocol?.telemetry ?? [];
        if (!rows.length) throw new Error('导入草稿分页不完整。');
        telemetry.push(...rows);
        offset = telemetry.length;
      }
      this.setImportDraft(draft, { ...protocol, telemetry }, sourceName);
  }

  setImportDraft(draft: TmResult, protocol: Definition, sourceName = this.getSnapshot().editor?.sourceName) {
    const { telemetry = [], ...metadata } = protocol;
    const issueSeverity: IssueSeverity = Number(draft.errorTotal) > 0 ? 'error' : Number(draft.warningTotal) > 0 ? 'warning' : 'all';
    this.patch({ editor: { importDraft: { ...draft, issueSeverity, issueQuery: '' }, sourceName, metadata, definitions: telemetry, originals: telemetry, originalMetadata: metadata, editorIssues: [], dirty: false }, modal: null });
    if (draft.draftId) void this.filterIssues(issueSeverity, '');
  }
  importProtocol() {
    const state = this.editorState();
    return { ...state.metadata, telemetry: state.definitions.map(storedDefinition) };
  }
  async confirmImport() {
    await this.run('校验导入协议', async () => {
      const draft = this.getSnapshot().editor?.importDraft;
      if (!draft) return;
      let result = await this.request('tm.protocol.importValidate', { draftId: draft.draftId,
        protocol: this.importProtocol(), issueSeverity: 'error', issueQuery: '', issueOffset: 0, issueLimit: 50 });
      if (!Number(result.errorTotal) && Number(result.warningTotal) > 0) {
        result = await this.request('tm.protocol.importValidate', { draftId: draft.draftId,
          protocol: this.importProtocol(), issueSeverity: 'warning', issueQuery: '', issueOffset: 0, issueLimit: 50 });
      }
      const issueSeverity: IssueSeverity = Number(result.errorTotal) > 0 ? 'error'
        : Number(result.warningTotal) > 0 ? 'warning' : 'all';
      const warningReviewRequired = Number(result.warningTotal) > 0;
      const warningReviewAccepted = warningReviewRequired && !!draft.warningReviewAccepted;
      const displayedDraft = { ...draft, ...result, issueSeverity, issueQuery: '',
        warningReviewRequired, warningReviewAccepted, definitions: undefined };
      this.patchEditor({ importDraft: displayedDraft });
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
    else this.patch({ editor: undefined });
  }
  edit(index: number, definition: Definition) {
    const state = this.editorState(), definitions = [...state.definitions];
    definitions[index] = definition;
    if (state.editor) this.patchEditor({ definitions, dirty: true });
    else this.patch({ definitions, dirty: true });
  }
  operate(operation: EditorOperation) { try { const state = this.editorState(), scopedOperation = operation.kind !== 'delete' && state.protocol?.protocolSourceId ? { ...operation, definition: { ...operation.definition, identity: { ...identity(operation.definition), sourceId: state.protocol.protocolSourceId } } } : operation, result = applyEditorOperation(state.definitions, scopedOperation, state.autoUpdateFollowing, state.metadata ?? {}), rewritten = rewriteProtocolReferences(state.metadata ?? {}, state.definitions, result.referenceChanges), issues = [...result.issues, ...rewritten.issues]; this.patchEditor({ definitions: result.definitions, metadata: rewritten.metadata, editorIssues: issues, dirty: true }); } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }); } }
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
      const info = await this.request('tm.protocol.snapshot', { resourceId, protocolSourceId, saved:true, limit:1000 }, state.modelId);
      const definitions = [...(info.definitions ?? [])];
      for (let offset=definitions.length; offset<info.total;) {
        const page = await this.request('tm.protocol.snapshot', {resourceId,protocolSourceId,saved:true,offset,limit:1000}, state.modelId);
        if (!page.definitions?.length || page.version !== info.version) throw new Error('协议在分页读取期间改变，请重新打开。');
        definitions.push(...page.definitions);offset=definitions.length;
      }
      const metadata=info.protocol??info.metadata;
      this.patch({editor:{protocol:info,definitions,originals:definitions,metadata,originalMetadata:metadata,editorIssues:[],dirty:false},modal:null},state.modelId);
    });
  }
  async editSource(protocolSourceId: string) { const state = this.getSnapshot(); if (!state.protocol) return; if (state.editor?.dirty) { this.patch({ error: '请先保存或放弃当前草稿，再切换来源。' }); return; } await this.run('打开来源协议编辑器', async () => {
    const resourceId = state.protocol!.resourceId, info = await this.request('tm.protocol.snapshot', { resourceId, protocolSourceId, saved: true, limit: 1000 }), definitions = [...(info.definitions ?? info.telemetry ?? [])];
    for (let offset = definitions.length; offset < info.total;) { const part = await this.request('tm.protocol.snapshot', { resourceId, protocolSourceId, saved: true, offset, limit: 1000 }), rows = part.definitions ?? part.telemetry ?? []; if (!rows.length) throw new Error('来源定义分页不完整。'); definitions.push(...rows); offset = definitions.length; }
    this.patch({ editor: { protocol: { ...state.protocol, ...info, resourceId, setMetadata: state.protocol?.setMetadata ?? state.metadata, protocolSourceId }, definitions: protocolSourceId ? definitions.map(d => ({ ...d, identity: { ...identity(d), sourceId: protocolSourceId } })) : definitions, originals: structuredClone(definitions), metadata: structuredClone(info.protocol ?? info.metadata), originalMetadata: structuredClone(info.protocol ?? info.metadata), editorIssues: [], dirty: false } });
  }); }
  async preference(value: boolean) { this.patch({ autoUpdateFollowing: value }); await this.run('保存编辑偏好', async () => { await this.request('tm.preferences.update', { preferences: { autoUpdateFollowing: value } }); }); }
  select(key: string, additive: boolean, column?: string) { const state = this.getSnapshot(); this.patch({ selected: additive ? state.selected.some(k => k === key) ? state.selected.filter(k => k !== key) : [...state.selected, key] : [key], ...(column ? { activeCell: { key, column } } : {}) }); }
  display(patch: Definition) { const state = this.getSnapshot(), modelId = state.modelId, tableDisplay = { ...state.tableDisplay, ...patch }; this.patch({ tableDisplay, ...(typeof patch.twoColumns === 'boolean' ? { twoColumns: patch.twoColumns } : {}) }); clearTimeout(this.displayTimers.get(modelId)); this.displayTimers.set(modelId, setTimeout(() => { void this.request('tm.preferences.update', { preferences: { tableDisplay } }, modelId).catch(error => this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId)); }, 300)); }
  selectedDefinitions() {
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
    let savedCopy: { modelId: string; resourceId: string; protocolSourceId?: string } | undefined;
    await this.run('保存遥测协议', async () => {
      const state = this.editorState();
      if (state.editor?.isNew) {
        if (!saveTo) throw new Error('请选择遥测协议保存目录和文件名。');
        const created = await this.request('tm.protocol.create', {
          protocol: { ...state.metadata, telemetry: state.definitions.map(storedDefinition) },
          saveTo, overwrite: false, limit: 1,
        });
        if (created.status !== 'OK' || typeof created.catalogResourceId !== 'string')
          throw new Error(created.message ?? '新建遥测协议保存或型号库登记失败。');
        await this.library.refresh();
        await this.refresh();
        await this.loadProtocol(created.catalogResourceId, 'tm.protocol.open', state.modelId, false);
        this.patch({ editor: undefined, modal: null }, state.modelId);
        await this.openEditor();
        this.patch({ notice: '遥测协议已保存并登记。' }, state.modelId);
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
    if (savedCopy && savedCopy.modelId === this.selectedId) await this.editRegisteredProtocol(savedCopy.resourceId, savedCopy.protocolSourceId);
  }
  reloadChangedProtocol() { return this.run('重新加载协议', async () => {
    const state = this.getSnapshot(), modelId = this.selectedId;
    const status = await this.request('tm.runtime.status', {}, modelId);
    const activeResourceId = status.activeResourceId ?? state.status?.activeResourceId;
    const resourceId = String(activeResourceId ?? state.protocol!.resourceId);
    await this.loadProtocol(resourceId, resourceId === state.protocol?.resourceId ? 'tm.protocol.open' : 'tm.protocol.snapshot', modelId, false);
  }); }
  discard() { const state = this.getSnapshot(); this.patch({ definitions: structuredClone(state.originals), metadata: structuredClone(state.originalMetadata), dirty: false, externalChange: false, modal: null }); }
  async rememberSaveLocation(group:SaveLocationGroup,sourceId:string,relativePath:string,modelId=this.selectedId) { const location={sourceId,relativeDirectory:destinationDirectory(relativePath)},state=this.states.get(modelId)??initial(modelId);this.patch({saveLocations:{...state.saveLocations,[group]:location}},modelId);try {await this.request('tm.preferences.update',{preferences:{saveLocations:{[group]:location}}},modelId);}catch(error){this.patch({notice:'文件操作已完成，但保存位置偏好未能持久化：'+(error instanceof Error?error.message:String(error))},modelId);} }
  async addPage(includeSelection = false) { await this.run('创建临时页面', async () => { const state = this.getSnapshot(); const names = new Set(state.pages.map(page => page.name)); let number = 1; while (names.has('临时页面 ' + number)) number++; const name = '临时页面 ' + number; const result = await this.request('tm.page.create', { name, references: includeSelection ? this.selectedDefinitions().map(identity) : [], layout: { twoColumns: state.twoColumns }, protocolResourceId: state.protocol?.resourceId }); const page = result.page ?? result; await this.refresh(); this.patch({ page: page.id, modal: null }); }); }
  async addPlotPage() { await this.run('创建实时绘图页面', async () => { const state=this.getSnapshot(), names=new Set(state.pages.map(page=>page.name)); let number=1; while(names.has('实时绘图 '+number)) number++; const references=this.selectedDefinitions().map(identity); const result=await this.request('tm.page.create',{name:'实时绘图 '+number,references,layout:{kind:'plot',plotSettings:{type:'time',references,axes:{x:{automatic:true},left:{automatic:true},right:{automatic:true},y:{automatic:true},z:{automatic:true}},series:[],view3d:{azimuth:45,elevation:28,zoom:1},referenceLines:[],showLegend:true},paused:false},protocolResourceId:state.protocol?.resourceId}); const page=result.page??result; await this.refresh(); this.patch({page:page.id,modal:null}); }); }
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
    if (targetPageId && !this.getSnapshot().error) this.patch({ page: page.id, modal: null });
  }
  async updatePage(page: Page, value: Record<string, unknown>) { await this.run('更新页面', async () => { await this.request('tm.page.update', { pageId: page.id, expectedRevision: page.revision, ...value }); await this.refresh(); }); }
  async copyPage(page: Page) { await this.run('复制页面', async () => { const result=await this.request('tm.page.create',{name:page.name+' 副本',references:page.references,layout:page.layout,protocolResourceId:this.getSnapshot().protocol?.resourceId}); const created=result.page??result; if(page.saved) await this.request('tm.page.save',{pageId:created.id,expectedRevision:created.revision}); await this.refresh(); this.patch({page:created.id,notice:page.saved?'已复制为常用页面。':'已复制临时页面。'}); }); }
  async setPlotPaused(page: Page, paused: boolean) { await this.updatePlotPage(page,{paused}); }
  async closePage(page: Page, discard = false) { if ((!page.saved || page.dirty) && !discard) { this.patch({ modal: { kind: 'close-page', page } }); return; } this.patch({ page: 'live', modal: null }); }
  async savePage(page: Page) { await this.run('保存页面', async () => { await this.request('tm.page.save', { pageId: page.id, expectedRevision: page.revision }); await this.refresh(); this.patch({ modal: null, notice: '页面已保存到当前型号。' }); }); }
  plot(type: TmState['plotType']) { const selected = this.selectedDefinitions().map(identity); if (!selected.length) { this.patch({ error: '请先选择需要绘图的遥测。' }); return; } if (type === 'xy' && selected.length !== 2 || type === 'xyz' && selected.length !== 3) { this.patch({ error: type === 'xy' ? 'XY 图需要选择两个遥测。' : 'XYZ 图需要选择三个遥测。' }); return; } this.patch({ plotReferences: selected, plotSamples: [], plotType: type, page: 'plot', modal: null }); }
  hasUnsavedChanges() { return [...this.states.values()].some(s => s.editor?.dirty || s.dirty || s.pages.some(page=>!page.saved||page.dirty)); }
  dispose() { this.disposed = true; for (const timer of this.displayTimers.values()) clearTimeout(timer); this.off(); this.listeners.clear(); }
}
