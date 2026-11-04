import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { destinationDirectory, type SaveLocations, type SaveLocationGroup } from './save-locations.js';
import type { TmCall, TmResult } from './remote.js';
import { applyEditorOperation, rewriteProtocolReferences, type EditorIssue, type EditorOperation } from '../../vtsuite-telemetry/src/editor-operations.js';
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
export interface Page { id: string; name: string; references: Reference[]; layout?: Record<string, any>; order?: number; saved: boolean; dirty?: boolean; revision: string }
export interface PlotSample { time: number; values: Record<string, number> }
export function plotEngineeringValue(item: Definition): number | undefined {
  if(!item.hasData||item.quality!=='VALID')return undefined;const value=item.engineeringValue;
  if(typeof value==='number')return Number.isFinite(value)?value:undefined;
  if(typeof value==='string'&&/^-?\d+$/.test(value)){const integer=BigInt(value);if(integer>=BigInt(Number.MIN_SAFE_INTEGER)&&integer<=BigInt(Number.MAX_SAFE_INTEGER))return Number(integer);}
  return undefined;
}
export function appendObservationPlotSamples(existing: PlotSample[], items: Definition[], seen: Map<string,string>): PlotSample[] {
  const groups=new Map<number,Definition[]>();
  for(const item of items){const key=refKey(identity(item)),stamp=[item.protocolVersion,item.streamEpoch,item.updateSequence,item.receiveTimeNs].join(':');if(seen.get(key)===stamp)continue;seen.set(key,stamp);
    const rawTime=item.receiveTimeNs??item.sampleTimeNs;if(!item.hasData||typeof rawTime!=='string'||!/^\d+$/.test(rawTime))continue;const ms=BigInt(rawTime)/1000000n;if(ms>BigInt(Number.MAX_SAFE_INTEGER))continue;const time=Number(ms);if(!groups.has(time))groups.set(time,[]);groups.get(time)!.push(item);
  }
  if(!groups.size)return existing;const output=[...existing],current={...(existing.at(-1)?.values??{})};
  for(const [time,updates] of [...groups].sort(([a],[b])=>a-b)){for(const item of updates){const key=refKey(identity(item)),value=plotEngineeringValue(item);if(value===undefined)delete current[key];else current[key]=value;}if(output.at(-1)?.time===time)output[output.length-1]={time,values:{...current}};else output.push({time,values:{...current}});}
  return output.slice(-1200);
}
export interface MonitoringSelectionRequest {modelId?:string;protocolId?:string;protocolVersion?:string;max:number;ids:string[];completed(definitions:Definition[]):void;cancelled():void}
export interface MonitoringSelection extends MonitoringSelectionRequest {modelId:string;sessionId:string}
export interface TmState {
  modelId: string; resources: Definition[]; libraryCategories: string[]; packetOrganizations?: Record<string, any>; saveLocations: SaveLocations; protocol?: TmResult; definitions: Definition[]; originals: Definition[]; metadata?: Definition; originalMetadata?: Definition;
  editor?: ProtocolDraft; editorFocus?: string; recentPageId?: string; page: string; packet: string; comparison?: { left: string; right: string }; query: string; selected: string[]; activeCell?: { key: string; column: string }; values: Record<string, Definition>; paused: boolean; twoColumns: boolean; autoUpdateFollowing: boolean;
  selectionRequest?: MonitoringSelection;
  dirty: boolean; editorIssues: EditorIssue[]; externalChange: boolean; busy: string; error: string; notice: string; status?: TmResult; pages: Page[]; plotReferences: Reference[]; plotSamples: PlotSample[]; plotType: 'time' | 'step' | 'xy' | 'xyz'; plotTemplates: any[]; tableDisplay: Definition; agentExpanded: boolean; modal: { kind: string; [key: string]: any } | null;
}
type ProtocolDraft = Pick<TmState, 'protocol' | 'definitions' | 'originals' | 'metadata' | 'originalMetadata' | 'dirty' | 'editorIssues'> & { creating?: boolean; importDraft?: TmResult; sourceName?: string };
const initial = (modelId: string): TmState => ({ modelId, resources: [], libraryCategories: [], saveLocations: {}, definitions: [], originals: [], page: 'live', packet: '', query: '', selected: [], values: {}, paused: false, twoColumns: true, autoUpdateFollowing: false, dirty: false, editorIssues: [], externalChange: false, busy: '', error: '', notice: '', pages: [], plotReferences: [], plotSamples: [], plotType: 'time', plotTemplates: [], tableDisplay: {}, agentExpanded: false, modal: null });
export class TelemetryController {
  addToMonitoring?: (definitions: Definition[]) => void;

  private states = new Map<string, TmState>(); private empty = initial(''); private listeners = new Set<() => void>(); private off: () => void; private selectedId: string; private polling = false; private visibleReferences = new Map<string, Reference[]>(); private disposed = false; private displayTimers = new Map<string, ReturnType<typeof setTimeout>>(); private syncCount = 0; private stamps = new Map<string, string>(); private resourceSync = new Map<string,string>(); private plotSequences = new Map<string,Map<string,string>>();
  constructor(readonly library: LibraryController, readonly call: TmCall) { this.selectedId = library.getSnapshot().selectedId; this.off = library.subscribe(() => { const id = library.getSnapshot().selectedId; if (id !== this.selectedId) { const old=this.states.get(this.selectedId);if(old?.selectionRequest){const request=old.selectionRequest;this.states.set(this.selectedId,{...old,selectionRequest:undefined});request.cancelled();} this.selectedId = id; this.visibleReferences.clear(); this.emit(); void this.refresh(); } }); }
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
  async run(label: string, action: () => Promise<void>) { const modelId=this.selectedId;this.patch({ busy: label, error: '', notice: '' },modelId); try { await action(); } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) },modelId); } finally { this.patch({ busy: '' },modelId); } }
  beginMonitoringSelection(request:MonitoringSelectionRequest):boolean {
    const state=this.getSnapshot();if(request.modelId&&request.modelId!==state.modelId||request.protocolId&&request.protocolId!==state.protocol?.resourceId||request.protocolVersion&&request.protocolVersion!==state.protocol?.version){request.cancelled();return false;}
    if(state.selectionRequest)this.endMonitoringSelection(state.selectionRequest,null);
    this.patch({selectionRequest:{...request,ids:[...request.ids],sessionId:crypto.randomUUID(),modelId:state.modelId,protocolId:state.protocol?.resourceId,protocolVersion:state.protocol?.version},selected:[]},state.modelId);return true;
  }
  endMonitoringSelection(request:MonitoringSelection,definitions:Definition[]|null):boolean {
    const state=this.states.get(request.modelId);if(state?.selectionRequest?.sessionId!==request.sessionId)return false;
    this.patch({selectionRequest:undefined},request.modelId);
    if(this.selectedId!==request.modelId||state.protocol?.resourceId!==request.protocolId||state.protocol?.version!==request.protocolVersion){request.cancelled();return false;}
    if(definitions===null)request.cancelled();else request.completed(definitions);return true;
  }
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
      if (++this.syncCount % 5 === 0) { const sync = await this.call('synchronize', { modelId, ...(state.protocol ? { protocolResourceId: state.protocol.resourceId } : {}) }); const resourceRevision=String(sync.revision??'')+':'+String(sync.sourceRevision??'');if(this.resourceSync.get(modelId)!==resourceRevision){this.resourceSync.set(modelId,resourceRevision);await this.refreshResources(modelId);}const key = modelId + ':' + String(state.protocol?.resourceId ?? ''), previous = this.stamps.get(key); this.stamps.set(key, sync.protocolStamp ?? ''); if (previous !== undefined && previous !== sync.protocolStamp && state.protocol) { if (state.dirty) this.patch({ externalChange: true }, modelId); else if (state.editor?.dirty) this.patch({ externalChange: true }, modelId); } }
      if (state.protocol && !(state.dirty && state.externalChange)) {
        const refs = [...new Map([...[...this.visibleReferences.values()].flat(), ...state.plotReferences].map(r => [refKey(r), r])).values()];
        if (refs.length) {
          const result: TmResult = { status: 'OK', items: [] }; for(let offset=0;offset<refs.length;offset+=1000){const references=refs.slice(offset,offset+1000);let cursor=0;
            for(;;){const page=await this.request('tm.telemetry.values',{resourceId:state.protocol.resourceId,references,offset:cursor},modelId);result.items.push(...(page.items??[]));if(page.nextOffset==null)break;if(page.nextOffset<=cursor)throw new Error('遥测值分页未前进。');cursor=page.nextOffset;}}
          const next = { ...(this.states.get(modelId)?.values ?? {}) };for(const item of result.items??[])next[refKey(identity(item))]=item;
          const current = this.states.get(modelId)!,plotKeys=new Set(current.plotReferences.map(refKey));if(!this.plotSequences.has(modelId))this.plotSequences.set(modelId,new Map());const plotSamples=appendObservationPlotSamples(current.plotSamples,(result.items??[]).filter((item:Definition)=>plotKeys.has(refKey(identity(item)))),this.plotSequences.get(modelId)!);
          this.patch({ ...(!current.paused ? { values: next } : {}), ...(state.plotReferences.length ? { plotSamples } : {}) }, modelId);
        }
      }
    } catch (error) { this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId); } finally { this.polling = false; }
  }
  visible(references: Reference[], consumerId = 'main') { if (references.length) this.visibleReferences.set(consumerId, references); else this.visibleReferences.delete(consumerId); }
  async unloadProtocol() {
    const state = this.getSnapshot();
    if (!state.protocol) return;
    if (state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃协议草稿，再取消加载。' });
      return;
    }
    await this.run('取消加载遥测协议', async () => {
      await this.request('tm.protocol.close', { resourceId: state.protocol!.resourceId }, state.modelId);
      this.plotSequences.delete(state.modelId);
      this.patch({ protocol: undefined, metadata: undefined, originalMetadata: undefined, editor: undefined,
        definitions: [], originals: [], values: {}, selected: [], activeCell: undefined, plotSamples: [],
        packet: '', comparison: undefined, page: 'live', externalChange: false, notice: '已取消加载遥测协议。' }, state.modelId);
    });
  }
  async loadProtocolSet(resourceId: string) {
    const state = this.getSnapshot();
    if (state.editor?.dirty || state.dirty) {
      this.patch({ error: '请先保存或放弃协议草稿，再加载其他协议集。' });
      return;
    }
    await this.run('加载遥测协议集', () => this.loadProtocol(resourceId, 'tm.protocol.open', state.modelId, false, true));
  }
  async open(resourceId: string) { if (this.getSnapshot().dirty) { this.patch({ modal: { kind: 'unsaved', action: 'open', resourceId } }); return; } await this.openNow(resourceId); }
  async openNow(resourceId: string) { await this.run('打开遥测协议', async () => {
    await this.loadProtocol(resourceId, 'tm.protocol.open', this.selectedId, false);
  }); }
  private async loadProtocol(resourceId: string, method: 'tm.protocol.open' | 'tm.protocol.snapshot', modelId: string, preserveView: boolean, requireProtocolSet = false) {
    const info = await this.request(method, { resourceId, offset: 0, limit: 1000, ...(requireProtocolSet ? { requireProtocolSet } : {}) }, modelId), definitions = [...(info.definitions ?? info.telemetry ?? [])];
    for (let offset = definitions.length; offset < Number(info.total ?? definitions.length);) { const part = await this.request('tm.protocol.snapshot', { resourceId, offset, limit: 1000 }, modelId), rows = part.definitions ?? part.telemetry ?? []; if (!rows.length) throw new Error('协议分页未返回剩余遥测定义。'); definitions.push(...rows); offset = definitions.length; }
    const current = this.states.get(modelId) ?? initial(modelId);
    if (preserveView && (current.dirty || current.busy)) { if (current.dirty) this.patch({ externalChange: true }, modelId); return; }
    const normalizedPath = (value: unknown) => String(value ?? '').replaceAll('\\', '/').toLowerCase();
    const sameDocument = current.protocol?.version === info.version && normalizedPath(current.protocol?.file?.path) === normalizedPath(info.file?.path);
    if (!sameDocument) this.plotSequences.delete(modelId);
    this.patch({ ...(!sameDocument ? { plotSamples: [], values: {}, comparison: undefined } : {}), protocol: info, definitions, originals: structuredClone(definitions), metadata: structuredClone(info.protocol ?? info.metadata ?? {}), originalMetadata: structuredClone(info.protocol ?? info.metadata ?? {}), dirty: false, externalChange: false, error: '', ...(preserveView ? {} : { selected: [], packet: '', comparison: undefined, page: 'live', modal: null }) }, modelId);
  }
  async openFile(path: string, registered?: Definition, importResource = !!registered) {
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
  async pickImportXml() {
    await this.run('导入 XML 遥测协议', async () => {
      const draft = await this.call('pick_import_xml', { modelId: this.selectedId });
      if (draft.status !== 'OK') throw new Error(draft.message ?? draft.status);
      if (draft.draftId) await this.loadImportDraft(draft, draft.sourceName);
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
    this.patch({ editor: { importDraft: draft, sourceName, metadata, definitions: telemetry, originals: telemetry, originalMetadata: metadata, editorIssues: [], dirty: false }, modal: null });
  }
  importProtocol() {
    const state = this.editorState();
    return { ...state.metadata, telemetry: state.definitions.map(storedDefinition) };
  }
  async confirmImport() {
    await this.run('校验导入协议', async () => {
      const draft = this.getSnapshot().editor?.importDraft;
      if (!draft) return;
      const result = await this.request('tm.protocol.importValidate', { draftId: draft.draftId, protocol: this.importProtocol() });
      this.patchEditor({ importDraft: { ...draft, ...result, definitions: undefined } });
      this.patch({ modal: result.valid ? { kind: 'save-as' } : null });
    });
  }
  async nextImportIssues() {
    const draft = this.getSnapshot().editor?.importDraft;
    if (draft?.nextIssueOffset == null) return;
    await this.run('读取导入问题', async () => {
      const result = await this.request('tm.protocol.importPage', { draftId: draft.draftId, limit: 1, issueOffset: draft.nextIssueOffset });
      this.patchEditor({ importDraft: { ...draft, issues: result.issues, nextIssueOffset: result.nextIssueOffset } });
    });
  }
  editorState(): TmState { const state = this.getSnapshot(); return state.editor ? { ...state, ...state.editor } : state; }
  patchEditor(value: Partial<ProtocolDraft>) {
    const editor = this.getSnapshot().editor;
    if (editor) this.patch({ editor: { ...editor, ...value } });
  }
  async openEditor(metadata?: Definition) {
    const state = this.getSnapshot();
    if (state.editor) return;
    if (metadata === undefined && state.protocol && state.status?.pendingApply) {
      await this.editSource('');
      return;
    }
    const creating = metadata !== undefined, definitions = creating ? [] : state.definitions;
    const header = metadata ?? state.metadata;
    this.patch({ editor: { creating, protocol: creating ? undefined : state.protocol, definitions, originals: definitions, metadata: header, originalMetadata: header, dirty: false, editorIssues: [] } });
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
  async editRegisteredProtocol(resourceId: string) {
    const state = this.getSnapshot();
    if (state.editor?.dirty || state.dirty) { this.patch({error:'请先保存或放弃当前协议草稿。'}); return; }
    await this.run('读取协议编辑草稿', async () => {
      const info = await this.request('tm.protocol.snapshot', { resourceId, saved:true, limit:1000 }, state.modelId);
      const definitions = [...(info.definitions ?? [])];
      for (let offset=definitions.length; offset<info.total;) {
        const page = await this.request('tm.protocol.snapshot', {resourceId,saved:true,offset,limit:1000}, state.modelId);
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
    const changes = this.changes(state); const result = await this.request('tm.protocol.validate', { resourceId: state.protocol?.resourceId, protocolSourceId: state.protocol?.protocolSourceId, version: state.protocol?.version, changes, metadata: state.metadata, ...(!state.protocol ? { protocol: { ...state.metadata, telemetry: state.definitions.map(storedDefinition) } } : {}) }); this.patch({ modal: { kind: 'issues', result }, notice: result.valid ? '协议校验通过。' : '' }); }); }
  private changes(state: TmState) { const changes: Definition[] = []; for (let index = state.originals.length - 1; index >= 0; index--) if (index >= state.definitions.length) changes.push({ index, definition: null }); state.definitions.forEach((definition, index) => { const stored = storedDefinition(definition); if (JSON.stringify(stored) !== JSON.stringify(storedDefinition(state.originals[index] ?? {}))) changes.push({ index, definition: stored }); }); return changes; }
  async save(saveTo?: Record<string, unknown>, overwrite = false) { await this.run('保存遥测协议', async () => {
    const state = this.editorState();
    if (state.editor?.importDraft && saveTo) {
      const result = await this.request('tm.protocol.importConfirm', { draftId: state.editor.importDraft.draftId, protocol: this.importProtocol(), saveTo, overwrite });
      if (result.status !== 'OK' || result.valid === false) { this.patchEditor({ importDraft: { ...state.editor.importDraft, ...result } }); this.patch({ modal: null }); return; }
      this.patch({ editor: undefined, modal: null });
      await this.refresh();
      this.patch({ notice: result.pendingApply ? '协议已保存，待重新加载后生效。' : '已保存规范化协议。可在协议集中选择加载。' }, state.modelId);
      return;
    }
    if (!state.protocol) {
      if (!state.editor?.creating || !saveTo) return;
      await this.request('tm.protocol.create', { protocol: { ...state.metadata, telemetry: state.definitions.map(storedDefinition) }, saveTo, overwrite, activate: false });
      this.patch({ editor: undefined, modal: null });
      await this.refresh();
      this.patch({ notice: '协议已保存到协议集。' }, state.modelId);
      return;
    }
    if (state.definitions.some(d => JSON.stringify(d).includes('__deleted__')) || JSON.stringify(state.metadata ?? {}).includes('__deleted__')) throw new Error('协议含有已删除遥测的公式或条件引用，请修复后再保存。');
    if (state.metadata?.documentType === 'vtm.protocol-set' && !state.protocol.protocolSourceId) throw new Error('请在协议集来源管理中选择“编辑来源”，再修改来源内的遥测。');
    const changes = this.changes(state);
    const result = await this.request('tm.protocol.patch', { resourceId: state.protocol.resourceId, protocolSourceId: state.protocol.protocolSourceId, version: state.protocol.version, changes, metadata: state.metadata, ...(saveTo ? { saveTo, overwrite } : {}) });
    if (result.valid === false || result.status === 'VALIDATION_FAILED') { this.patch({ modal: { kind: 'issues', result } }); return; }
    this.patch({ editor: undefined, modal: null }, state.modelId);
    await this.refresh();
    this.patch({ notice: result.pendingApply ? '协议已保存，下次启动接收时生效。' : '协议已保存。' }, state.modelId);
  }); }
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
  async addSelectionToPage() {
    const state = this.getSnapshot();
    const page = state.pages.find(item => item.id === state.page) ?? state.pages.find(item => item.id === state.recentPageId);
    if (!page) { await this.addPage(true); return; }
    const references = [...new Map([...page.references, ...this.selectedDefinitions().map(identity)].map(ref => [refKey(ref), ref])).values()];
    await this.updatePage(page, { references });
  }
  async updatePage(page: Page, value: Record<string, unknown>) { await this.run('更新页面', async () => { await this.request('tm.page.update', { pageId: page.id, expectedRevision: page.revision, ...value }); await this.refresh(); }); }
  async closePage(page: Page, discard = false) { if ((!page.saved || page.dirty) && !discard) { this.patch({ modal: { kind: 'close-page', page } }); return; } this.patch({ page: 'live', modal: null }); }
  async savePage(page: Page) { await this.run('保存页面', async () => { await this.request('tm.page.save', { pageId: page.id, expectedRevision: page.revision }); await this.refresh(); this.patch({ modal: null, notice: '页面已保存到当前型号。' }); }); }
  plot(type: TmState['plotType']) { const selected = this.selectedDefinitions().map(identity); if (!selected.length) { this.patch({ error: '请先选择需要绘图的遥测。' }); return; } if (type === 'xy' && selected.length !== 2 || type === 'xyz' && selected.length !== 3) { this.patch({ error: type === 'xy' ? 'XY 图需要选择两个遥测。' : 'XYZ 图需要选择三个遥测。' }); return; } this.plotSequences.delete(this.selectedId); this.patch({ plotReferences: selected, plotSamples: [], plotType: type, page: 'plot', modal: null }); }
  hasUnsavedChanges() { return [...this.states.values()].some(s => s.editor?.dirty || s.dirty || s.pages.some(page=>!page.saved||page.dirty)); }
  dispose() { this.disposed = true; for (const timer of this.displayTimers.values()) clearTimeout(timer); this.off(); this.listeners.clear(); }
}
