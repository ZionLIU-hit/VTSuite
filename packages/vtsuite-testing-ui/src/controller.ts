import { RunStops, needsStopReview } from './run-control.js';
import { specificationEnd, validateEnd } from './end-strategy.js';
import { bulkLabels, type LibraryAction } from './spec-selection.js';
import { makeSpecification, makeStep, markAllAiReviewed, normalizeDraftTolerances, publicRef, summarizeAiProvenance, telemetryAtom, withSteps, type Call, type EndStrategy, type Json, type Payload, type Phase, type Preflight, type Publication, type VersionNote, type QueueItem, type Run, type Specification, type Step } from './model.js';
import { checkSpecialCommands, fromSpecialSnapshot } from './special-commands.js';
import type { Diff, ReviewTarget } from './review.js';

export type MonitorTarget = { kind: 'live'; runId: string } | { kind: 'record'; runId: string; previousRunId?: string };
type Specialized = (modelId: string, method: 'approvePublication' | 'startExecution' | 'confirmStep', args: Json) => Promise<object>;
export type TestingState = {
  authorEntry?: number;
  modelId: string; phase: Phase; draft?: Specification; dirty: boolean; busy: boolean; listed: Specification[]; folders: string[]; authorStepId: string;
  showMonitor?: boolean; catalogReady?: boolean; importFiles?: string[];
  viewingRelease?: boolean; reviewTarget?: ReviewTarget; preflight?: Preflight; diff?: Diff; publications: Publication[]; publication?: Publication; catalogPublications: Publication[]; initialRun?: Run;
  queue: QueueItem[]; liveRuns: Run[]; stops: RunStops; monitorTarget?: MonitorTarget; monitorRefreshTick: number;
  notice: string; error: string; pendingNavigation?: () => void;
  commandUndo?: Pick<TestingState, 'draft' | 'dirty' | 'authorStepId' | 'phase' | 'preflight' | 'diff' | 'publications' | 'publication' | 'viewingRelease'>;
};
export type CommandTransfer = { ok: true; count: number } | { ok: false; error: string };
export type CommandDestination = { draftId?: string; modelId: string; name: string; newDraft: boolean; stepCount: number };

// Only copy authoring fields. The pending list can also contain UI-only metadata.
function pendingStep(row: Json, modelId: string): Step {
  if (!row || row.model_id !== modelId) throw new Error('型号不一致。');
  const id = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const target = row.target_type;
  if (target !== undefined && target !== 'standard' && target !== 'dynamics') throw new Error('指令来源元数据无效。');
  const payload: Payload = { dispatch_mode: 'FIXED', interface_id: '', ...(target && { target_type: target }) };
  if (row.interface_id !== undefined || row.interface_name !== undefined) {
    const route = id(row.interface_id);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(route)) throw new Error('待发项接口标识无效。');
    payload.interface_id = route;
    payload.interface_name = id(row.interface_name) || route;
  }
  if (row.command_source === 'bin') {
    payload.command_source = 'bin';
    payload.bin_resource_id = id(row.bin_resource_id);
    if (!payload.bin_resource_id) throw new Error('缺少 BIN 资源。');
    if (row.scene_frame !== undefined) {
      const frame = row.scene_frame as Payload['scene_frame'];
      if ((!target && !payload.interface_id) || !frame || !Number.isSafeInteger(frame.number) || !Number.isSafeInteger(frame.total)
          || frame.number <= 0 || frame.number > frame.total || !/^[a-f0-9]{64}$/.test(frame.sha256))
        throw new Error('场景帧标识或校验值无效。');
      payload.scene_frame = { number: frame.number, total: frame.total, sha256: frame.sha256 };
    }
  } else if (row.command_source === 'protocol_command') {
    payload.command_source = 'protocol_command';
    payload.protocol_resource_id = id(row.protocol_resource_id);
    payload.command_id = id(row.command_id);
    if (!payload.protocol_resource_id || !payload.command_id) throw new Error('缺少协议或指令编号。');
    const values = row.parameters;
    if (values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values))) throw new Error('指令参数格式无效。');
    payload.parameters = structuredClone((values ?? {}) as Json);
    if (row.special_snapshot) payload.special_command = fromSpecialSnapshot(row.special_snapshot, payload.parameters);
  } else throw new Error('指令来源无效。');
  const step = makeStep('COMMAND');
  if (payload.scene_frame && payload.scene_frame.number > 1)
    step.dispatch = { mode: 'DELAY', anchor: 'PREVIOUS_STEP', delay_ms: 5 };
  return { ...step, step_name: id(row.display_name) || payload.command_id || payload.bin_resource_id!, payload };
}
const initial = (modelId: string): TestingState => ({
  modelId, phase: 'author', authorStepId: '', dirty: false, busy: false, listed: [], folders: [], publications: [], catalogPublications: [],
  queue: [], liveRuns: [], stops: new RunStops(), monitorRefreshTick: 0, notice: '', error: '',
});
export type Approval = { bindingMessage: string; preflight: Preflight };
// Draft files are immutable inputs to publication. Compare exact source revisions,
// so a later edit with the same human-readable version remains a separate draft.
export function isPublished(draft: Specification, releases: Publication[]) {
  return !!draft.revision && releases.some(item => item.specification_id === draft.specification_id &&
    (item.source_revision ?? item.specification?.revision) === draft.revision);
}
export function explorerVersion(draft: Specification, releases: Publication[], dirty: boolean) {
  const own = releases.filter(item => item.specification_id === draft.specification_id);
  const matching = dirty ? [] : own.filter(item => isPublished(draft, [item]));
  const revision = (matching.length ? matching : own).reduce((last, item) => Math.max(last, item.publication_revision), 0);
  return { revision: revision || undefined, status: dirty ? 'DRAFT' : matching.length ? 'APPROVED' : draft.review_status };
}
// A list item is a summary, not necessarily the draft that is open in the editor.
export function listedDeletionBlock(state: TestingState, target: Specification) {
  const id = target.specification_id;
  const listed = state.listed.find(row => row.specification_id === id);
  if (!id || !target.revision || target.model_id !== state.modelId || listed?.revision !== target.revision)
    return '细则已变化，请刷新后重试。';
  if (isPublished(listed, state.catalogPublications) || listed.review_status === 'APPROVED')
    return '已发布的细则不能删除。';
  if (listed.review_status !== 'DRAFT') return '仅可删除未送审的草稿。';
  const current = state.draft;
  if (current?.specification_id === id) {
    if (state.dirty) return '请先保存当前修改。';
    if (current.revision !== target.revision || state.viewingRelease) return '请先返回当前草稿。';
  } else if (current && state.dirty && current.steps.some(step => {
    const payload = step.payload;
    const version = payload?.publication_revision ?? payload?.target_publication_revision;
    return step.step_kind === 'CALL' && !(typeof version === 'number' && version > 0)
      && (payload?.specification_id ?? payload?.call_specification_id ?? step.target_specification_id) === id;
  })) return '当前未保存的细则仍引用该草稿。';
  return '';
}

export function batchBlock(state: TestingState, targets: Specification[], action: LibraryAction) {
  const listed = new Map(state.listed.map(row => [row.specification_id, row]));
  for (const item of targets) {
    const current = listed.get(item.specification_id);
    if (!current || state.modelId !== item.model_id || !item.revision || current.revision !== item.revision ||
        current.folder !== item.folder) return '细则已变更，请重新选择。';
    if (state.dirty && item.specification_id === state.draft?.specification_id) return '请先保存当前修改。';
    const why = action === 'delete' && listedDeletionBlock(state, item);
    if (why) return '「' + item.name + '」' + why;
  }
  return '';
}

export class TestingController {
  private snapshot = initial('');
  private authorVisit = 0;
  private authorEntry = 0;
  private readonly listing = new Map<string, number>();
  private readonly models = new Map<string, TestingState>();
  private readonly listeners = new Set<() => void>();
  constructor(private readonly request: (modelId: string, method: string, args: Json) => Promise<object>, private readonly control: Specialized,
    private readonly validateDraftRules?: (modelId: string, snapshot: Json) => Promise<void>) {}
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  private emit() { for (const listener of this.listeners) listener(); }
  patch(change: Partial<TestingState>, modelId = this.snapshot.modelId) {
    const state = { ...(this.models.get(modelId) ?? initial(modelId)), ...change };
    // Temporary panel switches retain the editor and its selected step.
    // An explicit open starts a new editor session.
    if (!state.draft || state.phase !== 'author') state.authorEntry = undefined;
    else if (change.phase === 'author' && !('authorEntry' in change)) state.authorEntry = ++this.authorEntry;
    // Undo is scoped to the unchanged draft and must never roll back a later edit or save.
    if (state.commandUndo && !change.commandUndo && ('draft' in change || 'notice' in change || state.busy || state.phase !== 'author')) {
      state.commandUndo = undefined;
    }
    if (state.phase !== 'review') state.viewingRelease = undefined;
    if (state.phase !== 'author' || ((change.draft || change.authorStepId !== undefined) && !change.reviewTarget))
      state.reviewTarget = undefined;
    this.models.set(modelId, state);
    if (modelId === this.snapshot.modelId) { this.snapshot = state; this.emit(); }
  }
  releaseWindow() {
    this.selectModel('');
    this.models.clear();
  }
  leaveAuthoring() {
    ++this.authorVisit;
    if (this.snapshot.authorEntry) this.patch({ authorEntry: undefined });
  }
  selectModel(modelId: string) {
    if (modelId === this.snapshot.modelId) return;
    this.leaveAuthoring();
    if (this.snapshot.modelId) this.patch({ pendingNavigation: undefined });
    this.snapshot = this.models.get(modelId) ?? initial(modelId);
    this.models.set(modelId, this.snapshot);
    this.emit();
    if (modelId) void this.list(modelId).catch(error => this.patch({ error: this.message(error) }, modelId));
  }
  private checkStop(modelId: string, method: string, args: Json) {
    const pending = this.models.get(modelId)?.stops.getSnapshot();
    if (!pending?.size) return;
    if (method === 'startExecution' || method === 'test.execute.start' || method === 'test.judge.start' ||
        (['confirmStep', 'test.execute.pause', 'test.execute.resume', 'test.judge.pause', 'test.judge.resume', 'test.run.finishMonitoring'].includes(method)
          && pending.has(String(args.runId))))
      throw Error([...pending.values()].some(needsStopReview)
        ? '停止结果未知，请在运行监视中核对发令记录并确认。' : '停止请求尚未完成，请等待运行结束。');
  }
  readonly ui: Specialized = async (id, method, args) => {
    this.checkStop(id, method, args);
    return this.control(id, method, args);
  };
  call(modelId: string): Call {
    return async <T extends object = Json>(method: string, args: Json = {}) => {
      this.checkStop(modelId, method, args);
      return this.request(modelId, method, args) as Promise<T>;
    };
  }
  message(error: unknown) { return error instanceof Error ? error.message : String(error); }
  async act(action: (modelId: string, call: Call) => Promise<void | Partial<TestingState>>) {
    const { modelId, busy } = this.snapshot;
    if (!modelId || busy) return;
    this.patch({ busy: true, error: '', notice: '' }, modelId);
    // Commit the destination and its enabled controls in the same notification.
    let result: void | Partial<TestingState>;
    try { result = await action(modelId, this.call(modelId)); }
    catch (error) { result = { error: this.message(error) }; }
    this.patch({ ...result, busy: false }, modelId);
  }
  async list(modelId: string) {
    const version = (this.listing.get(modelId) ?? 0) + 1;
    this.listing.set(modelId, version);
    const call = this.call(modelId);
    const { specifications, folders, importFiles } = await call<{ specifications: Specification[]; folders?: string[]; importFiles?: string[] }>('test.spec.list');
    const { publications } = await call<{ publications: Publication[] }>('test.publish.list');
    if (this.listing.get(modelId) === version) {
      const listed = specifications ?? [];
      const folderList = folders ?? [];
      const catalogPublications = publications ?? [];
      const current = this.models.get(modelId) ?? this.snapshot;
      // A scan can finish during submission, or omit a draft while it is being
      // replaced. Only dismiss stale browsing previews, never an active editor
      // or review. Explicit deletion clears its own selection in removeDraft.
      const removedOpenDraft = !current.busy && !current.authorEntry && current.phase === 'author'
        && !!current.draft && !current.dirty && !!current.draft.revision
        && !listed.some(item => item.specification_id === current.draft!.specification_id);
      this.patch({
        listed, folders: folderList, importFiles, catalogPublications, catalogReady: true,
        ...(removedOpenDraft ? { draft: undefined, preflight: undefined, diff: undefined, authorStepId: '' } : {}),
      }, modelId);
    }
  }
  private guarded(continueTo: () => void) {
    if (this.snapshot.busy) return;
    if (this.snapshot.dirty) this.patch({ pendingNavigation: continueTo });
    else continueTo();
  }
  locate(target: ReviewTarget) {
    return this.returnToAuthor(target);
  }
  returnToAuthor(target?: ReviewTarget) {
    const { draft, busy, dirty, catalogPublications, publications, publication } = this.snapshot;
    if (!draft || busy) return;
    const stepId = target && draft.steps.find(step => step.step_id === target.stepId)?.step_id || '';
    const destination: Partial<TestingState> = {
      phase: 'author', notice: '', error: '',
      ...(target && { authorStepId: stepId, reviewTarget: { ...target, stepId }, showMonitor: false }),
    };
    // A published snapshot retains PENDING_REVIEW on its original source.
    // Only an explicit return from an unpublished submission withdraws it.
    if (dirty || !draft.revision || draft.review_status !== 'PENDING_REVIEW' ||
        isPublished(draft, [...catalogPublications, ...publications, ...(publication ? [publication] : [])])) {
      this.patch(destination);
      return;
    }
    const visit = this.authorVisit;
    return this.act(async (id, call) => {
      const latest = await call<{ publications: Publication[] }>('test.publish.list', { specificationId: draft.specification_id });
      if (this.models.get(id)?.draft !== draft || visit !== this.authorVisit) return;
      if (isPublished(draft, latest.publications)) {
        await this.list(id);
        return { ...destination, publications: latest.publications };
      }
      const { specification } = await call<{ specification: Specification }>('test.spec.saveDraft', {
        specification: { ...draft, review_status: 'DRAFT' }, ...this.idArgs(draft),
      });
      if (specification.review_status !== 'DRAFT' || !specification.revision ||
          specification.specification_id !== draft.specification_id || specification.model_id !== id)
        throw new Error('未能确认撤回结果，请刷新细则。');
      // A failed directory scan must not bring back the old pending revision.
      let error = '';
      try { await this.list(id); }
      catch (cause) { error = '已恢复草稿，细则目录刷新失败，' + this.message(cause); }
      const state = this.models.get(id);
      if (!state || state.draft !== draft) return;
      const listed = state.listed.map(row => row.specification_id === draft.specification_id && row.revision === draft.revision
        ? { ...row, review_status: 'DRAFT', revision: specification.revision, updated_at_utc: specification.updated_at_utc } : row);
      if (!listed.some(row => row.specification_id === draft.specification_id)) listed.push(specification);
      return { ...destination, ...(visit !== this.authorVisit ? { authorEntry: undefined } : {}),
        draft: specification, listed, dirty: false, preflight: undefined, diff: undefined, error };
    });
  }
  open(specificationId: string, phase: 'author' | 'review' = 'author') {
    if (this.snapshot.draft?.specification_id === specificationId) { this.patch({ phase }); return; }
    this.guarded(() => void this.act(async (id, call) => {
      const visit = this.authorVisit;
      const { specification } = await call<{ specification: Specification }>('test.spec.get', { specificationId });
      this.patch({ draft: specification, authorStepId: '', dirty: false, phase,
        ...(visit !== this.authorVisit ? { authorEntry: undefined } : {}),
        preflight: undefined, diff: undefined, publications: [], publication: undefined }, id);
      await this.loadPublications(id, specificationId);
    }));
  }
  openReleased(specificationId: string) {
    this.guarded(() => void this.act(async (id, call) => {
      const revisions = await call<{ publications: Publication[] }>('test.publish.list', { specificationId });
      const publications = revisions.publications.slice().sort((a, b) => b.publication_revision - a.publication_revision);
      if (!publications.length) throw new Error('未找到当前细则的发布版本。');
      const { publication } = await call<{ publication: Publication }>('test.publish.get', { ...publicRef(publications[0]), viewOnly: true });
      this.patch({ draft: undefined, dirty: false, phase: 'review', preflight: undefined, diff: undefined, publication, publications }, id);
    }));
  }
  removeDraft(close: () => void, listed?: Specification) {
    const before = this.snapshot;
    const draft = listed ?? before.draft;
    if (!draft) return;
    return this.act(async (id, call) => {
      const blocked = listed && listedDeletionBlock(before, listed);
      if (blocked) throw new Error(blocked);
      if (!listed && (draft.review_status === 'APPROVED' ||
          isPublished(draft, [...before.catalogPublications, ...before.publications, ...(before.publication ? [before.publication] : [])])))
        throw new Error('已发布的细则不能删除。');
      if (!listed && draft.review_status === 'PENDING_REVIEW') throw new Error('请先返回编制，撤回送审后再删除。');
      if (draft.revision) await call('test.spec.delete', this.idArgs(draft));
      close();
      const current = this.models.get(id);
      if (!current) return;
      const deletingOpenDraft = current.draft === before.draft && current.draft?.specification_id === draft.specification_id;
      this.patch({
        listed: current.listed.filter(row => row.specification_id !== draft.specification_id),
        ...(deletingOpenDraft ? { draft: undefined, authorStepId: '', dirty: false,
          phase: current.publication ? 'review' as const : 'author' as const, preflight: undefined, diff: undefined } : {}),
        notice: '已删除草稿。',
      }, id);
      await this.list(id);
    });
  }
  newDraft(folder?: string) {
    this.guarded(() => {
      const draft = makeSpecification(this.snapshot.modelId);
      if (folder?.trim()) draft.folder = folder.trim();
      this.patch({
        draft, authorStepId: '', dirty: true, phase: 'author', preflight: undefined, diff: undefined, publications: [], publication: undefined,
      });
    });
  }
  createFolder(folder: string) {
    return this.act(async (id, call) => {
      const { folders } = await call<{ folders: string[] }>('test.spec.folder.create', { folder });
      this.patch({ folders: folders ?? [], notice: `已新建分类「${folder}」。` }, id);
    });
  }
  renameFolder(folder: string, newFolder: string) {
    return this.act(async (id, call) => {
      await call('test.spec.folder.rename', { folder, newFolder });
      await this.list(id);
      this.patch({ notice: `已将分类重命名为「${newFolder}」。` }, id);
    });
  }
  removeFolder(folder: string) {
    return this.act(async (id, call) => {
      const { folders } = await call<{ folders: string[] }>('test.spec.folder.remove', { folder });
      this.patch({ folders: folders ?? [], notice: `已删除空分类「${folder}」。` }, id);
    });
  }
  batchSpecs(targets: Specification[], action: LibraryAction, folder: string) {
    return this.act(async (id, call) => {
      const blocked = batchBlock(this.snapshot, targets, action);
      if (blocked) throw new Error(blocked);
      let completed = 0;
      const label = bulkLabels[action];
      try {
        for (const target of targets) {
          if (this.snapshot.modelId !== id) throw new Error('已切换型号。');
          const specificationId = target.specification_id;
          const open = this.snapshot.draft?.specification_id === specificationId;
          if (action === 'delete') {
            await call('test.spec.delete', this.idArgs(target));
            if (open) this.patch({ draft: undefined, authorStepId: '', dirty: false,
              phase: this.snapshot.publication ? 'review' : 'author', preflight: undefined, diff: undefined }, id);
          } else if (action === 'duplicate') {
            await call('test.spec.duplicate', { specificationId, folder });
          } else if ((target.folder ?? '') !== folder) {
            const { specification } = await call<{ specification: Specification }>('test.spec.move', { specificationId, folder });
            if (open) this.patch({ draft: specification }, id);
          }
          completed++;
        }
      } catch (error) {
        return { error: label + '已停止，已完成 ' + completed + '/' + targets.length + ' 份。' + this.message(error) };
      } finally {
        await this.list(id);
      }
      return { notice: '已' + label + ' ' + completed + ' 份细则。' };
    });
  }
  moveSpec(specificationId: string, folder: string) {
    return this.act(async (id, call) => {
      const { specification } = await call<{ specification: Specification }>('test.spec.move', { specificationId, folder });
      await this.list(id);
      const current = this.models.get(id);
      if (current?.draft?.specification_id === specificationId && !current.dirty) {
        this.patch({ draft: specification }, id);
      }
      this.patch({ notice: folder ? `已移动到分类「${folder}」。` : '已移动到未分类。' }, id);
    });
  }
  duplicateSpec(specificationId: string, name?: string, folder?: string) {
    return this.act(async (id, call) => {
      const { specification } = await call<{ specification: Specification }>('test.spec.duplicate', {
        specificationId, ...(name?.trim() ? { name: name.trim() } : {}), ...(folder !== undefined ? { folder } : {}),
      });
      await this.list(id);
      this.patch({
        draft: specification, authorStepId: '', dirty: false, phase: 'author',
        preflight: undefined, diff: undefined, publications: [], publication: undefined,
        notice: `已复制为新工况「${specification.name}」。`,
      }, id);
    });
  }
  queueFolder(folder: string, options: { sendCommands: boolean; endStrategy?: EndStrategy }) {
    return this.act(async (id, call) => {
      const current = this.models.get(id) ?? this.snapshot;
      const inFolder = current.listed
        .filter(item => (item.folder ?? '') === folder)
        .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
      const latestBySpec = new Map<string, Publication>();
      for (const pub of current.catalogPublications) {
        const prev = latestBySpec.get(pub.specification_id);
        if (!prev || pub.publication_revision > prev.publication_revision) latestBySpec.set(pub.specification_id, pub);
      }
      let added = 0;
      for (const item of inFolder) {
        const pub = latestBySpec.get(item.specification_id);
        if (!pub) continue;
        const ref = publicRef(pub);
        const { publication } = await call<{ publication: Publication }>('test.publish.get', ref);
        if (!publication?.specification || publication.specification_id !== ref.specificationId ||
            publication.publication_revision !== ref.publicationRevision || !Array.isArray(publication.specification.steps))
          throw new Error('发布版详情已变化，请重新选择分类。');
        const spec = publication.specification;
        const endStrategy = specificationEnd(options.endStrategy ? { ...spec, end_strategy: options.endStrategy } : spec,
          publication.monitoring_snapshot);
        await validateEnd(endStrategy, call);
        await call('test.queue.add', { ...ref, sendCommands: options.sendCommands && spec.steps.length > 0, endStrategy });
        added++;
      }
      if (!added) throw new Error('该分类下没有已发布的细则，请先审核固化后再加入队列。');
      this.bumpMonitor();
      this.patch({ notice: `已将分类下 ${added} 份已发布细则加入测试队列。` }, id);
    });
  }
  beforeImport(openDialog: () => void) { if (!this.snapshot.busy) openDialog(); }
  async acceptImport(specification: Specification, modelId: string) {
    this.patch({ draft: specification, authorStepId: '', reviewTarget: undefined,
      showMonitor: !specification.steps.length && !!specification.monitoring_snapshot, dirty: false, phase: 'author', preflight: undefined, diff: undefined, publications: [], publication: undefined,
      notice: '已建立导入草稿。' }, modelId);
    try { await this.list(modelId); } catch (error) { this.patch({ error: this.message(error) }, modelId); }
  }
  update(draft: Specification) {
    if (draft.model_id !== this.snapshot.modelId || draft.specification_id !== this.snapshot.draft?.specification_id || this.snapshot.busy) return;
    this.patch({ draft: { ...draft, review_status: 'DRAFT' }, dirty: true, preflight: undefined, diff: undefined });
  }
  private idArgs(specification: Specification) {
    return { specificationId: specification.specification_id, ...(specification.revision ? { expectedRevision: specification.revision } : {}) };
  }
  private async saveFor(id: string, call: Call) {
    const state = this.models.get(id);
    const draft = state?.draft && normalizeDraftTolerances(state.draft);
    if (!draft) throw new Error('请先选择或新建细则。');
    if (!state?.dirty && draft === state?.draft && draft.revision) return draft;
    if (draft.monitoring_snapshot && this.validateDraftRules) {
      await this.validateDraftRules(id, draft.monitoring_snapshot);
      if (this.snapshot.modelId !== id || this.snapshot.draft !== state?.draft) throw new Error('细则已变化，请重新保存。');
    }
    const { specification } = await call<{ specification: Specification }>('test.spec.saveDraft', {
      specification: { ...draft, name: draft.name.trim() }, ...this.idArgs(draft),
    });
    this.patch({ draft: specification, dirty: false }, id);
    return specification;
  }
  save() {
    return this.act(async (id, call) => {
      const before = this.models.get(id)?.draft;
      if (await this.saveFor(id, call) !== before) await this.list(id);
      this.patch({ notice: '草稿已保存。' }, id);
    });
  }
  sendReview() {
    return this.act(async (id, call) => {
      // A submitted revision supersedes the just-saved draft. Refresh the two
      // directory lists once, without keeping the review locked on file scans.
      const saved = await this.saveFor(id, call);
      try {
        const end = specificationEnd(saved);
        if (end.mode === 'UNTIL_CONDITION') {
          await validateEnd(end, call);
          if (this.snapshot.modelId !== id || this.snapshot.draft !== saved) return;
        }
        const reviewDraft = saved.review_status === 'PENDING_REVIEW' ? saved :
          (await call<{ specification: Specification }>('test.spec.submitReview', this.idArgs(saved))).specification;
        return await this.checkFor(call, reviewDraft, true);
      } finally {
        void this.list(id).catch(error => {
          if (this.models.get(id)?.draft?.specification_id === saved.specification_id && !this.models.get(id)?.error)
            this.patch({ error: '细则目录刷新失败：' + this.message(error) }, id);
        });
      }
    });
  }

  // The diff endpoint recompiles the complete sequence. Only an attached Agent
  // consumes it. Never delay the reviewer or publish against a stale response.
  private readonly requestedDiff = new WeakSet<Preflight>();
  requestAgentDiff(id: string) {
    const state = this.models.get(id);
    if (!state || state.phase !== 'review' || state.busy || state.dirty || state.viewingRelease ||
        state.diff || !state.preflight || !state.draft?.revision || this.requestedDiff.has(state.preflight)) return;
    const { draft, preflight } = state;
    this.requestedDiff.add(preflight);
    void this.call(id)<Diff>('test.spec.diff', this.idArgs(draft)).then(diff => {
      const current = this.models.get(id);
      if (current?.draft === draft && current.preflight === preflight) this.patch({ diff }, id);
    }).catch(() => { this.requestedDiff.delete(preflight); });
  }

  private async checkFor(call: Call, specification: Specification, enterReview = false): Promise<Partial<TestingState>> {
    // Keep the current layout while busy. A failed preflight still needs to
    // open the submitted revision for retry without retaining the old check.
    const next = enterReview ? { draft: specification, phase: 'review' as const } : {};
    try {
      checkSpecialCommands(specification.steps);
      const { preflight } = await call<{ preflight: Preflight }>('test.spec.preflight', this.idArgs(specification));
      return { ...next, preflight, diff: undefined, notice: enterReview && preflight ? '细则已送审。' : '' };
    } catch (error) {
      return { ...next, preflight: undefined, diff: undefined, error: this.message(error) };
    }
  }
  check() {
    const draft = this.snapshot.draft;
    if (!draft?.revision || this.snapshot.dirty) return;
    return this.act((_, call) => this.checkFor(call, draft));
  }
  async loadPublications(id: string, specificationId: string, selectedRevision?: number) {
    const call = this.call(id);
    const result = await call<{ publications: Publication[] }>('test.publish.list', { specificationId });
    const stillOpen = () => this.models.get(id)?.draft?.specification_id === specificationId;
    if (!stillOpen()) return;
    const publications = (result.publications ?? []).slice().sort((a, b) => b.publication_revision - a.publication_revision);
    this.patch({ publications }, id);
    const revision = selectedRevision ?? publications[0]?.publication_revision;
    if (revision) {
      const { publication } = await call<{ publication: Publication }>('test.publish.get', { viewOnly: true, specificationId, publicationRevision: revision });
      if (stillOpen()) this.patch({ publication }, id);
    } else this.patch({ publication: undefined }, id);
  }
  exportDelivery(publication: Publication, pickDirectory: () => Promise<string | null>) {
    return this.act(async (id, call) => {
      const directory = await pickDirectory();
      if (!directory || this.snapshot.modelId !== id) return;
      const result = await call<{ count: number; directory: string }>('test.publish.exportDelivery', {
        ...publicRef(publication), directory,
      });
      this.patch({ notice: '已导出第 ' + publication.publication_revision + ' 版交付包（含 ' + result.count +
        ' 个 BIN）至 ' + result.directory }, id);
    });
  }
  deleteVersion(row: Publication) {
    return this.act(async (id, call) => {
      const { publications, publication } = this.snapshot;
      const matches = (item: Publication) => item.specification_id === row.specification_id &&
        item.publication_revision === row.publication_revision;
      const latest = publications[0];
      if (!latest || latest.specification_id !== row.specification_id || matches(latest) ||
          !publications.includes(row) || !row.snapshot_sha256) {
        throw new Error('只能删除当前细则的历史版本，请刷新后重试。');
      }
      // Fetch the replacement before deleting so the viewer never keeps a deleted snapshot.
      const replacement = publication && matches(publication)
        ? (await call<{ publication: Publication }>('test.publish.get', { ...publicRef(latest), viewOnly: true })).publication
        : undefined;
      if (publication && matches(publication) && (!replacement || replacement.specification_id !== latest.specification_id ||
          replacement.publication_revision !== latest.publication_revision)) throw new Error('无法读取最新版，已取消删除。');
      if (this.snapshot.modelId !== id || this.snapshot.publications !== publications) return;
      const result = await call<{ deleted: boolean; noteWarning?: string }>('test.publish.delete', {
        ...publicRef(row), expectedSnapshotSha256: row.snapshot_sha256,
      });
      if (!result.deleted) throw new Error('版本未删除，请刷新后重试。');
      const state = this.models.get(id)!;
      this.listing.set(id, (this.listing.get(id) ?? 0) + 1);
      this.patch({
        publications: state.publications.filter(item => !matches(item)),
        catalogPublications: state.catalogPublications.filter(item => !matches(item)),
        ...(state.publication && matches(state.publication) ? { publication: replacement } : {}),
        notice: '已删除第 ' + row.publication_revision + ' 版。历史运行记录已保留。' + (result.noteWarning ?? ''),
      }, id);
    });
  }
  saveVersionNote(row: Publication, note: VersionNote) {
    return this.act(async (id, call) => {
      const result = await call<{ note: VersionNote }>('test.publish.note', {
        ...publicRef(row), ...note, previous: row.versionNote ?? null,
      });
      const state = this.models.get(id);
      if (!state || !result.note) return;
      const apply = (item: Publication) => item.specification_id === row.specification_id &&
        item.publication_revision === row.publication_revision ? { ...item, versionNote: result.note } : item;
      this.patch({ publications: state.publications.map(apply), catalogPublications: state.catalogPublications.map(apply),
        notice: '版本备注已保存。' }, id);
    });
  }
  selectPublication(rev: number) {
    const specificationId = (this.snapshot.draft ?? this.snapshot.publication)?.specification_id;
    if (!specificationId || !rev) return;
    return this.act(async (id, call) => {
      const { publication } = await call<{ publication: Publication }>('test.publish.get', { viewOnly: true, specificationId, publicationRevision: rev });
      this.patch({ publication }, id);
    });
  }
  publish() {
    const { draft, dirty, preflight } = this.snapshot;
    if (!draft?.revision || dirty || draft.review_status !== 'PENDING_REVIEW' ||
        !preflight?.hash || preflight.errors.length || isPublished(draft, this.snapshot.publications)) return;
    return this.act(async (id, call) => {
      const aiSummary = summarizeAiProvenance(draft);
      if (aiSummary.blockingUnreviewed > 0) {
        throw new Error(`存在 ${aiSummary.blockingUnreviewed} 项未复核的 AI 阻断项，请先逐项确认复核后再批准发布。`);
      }
      const end = specificationEnd(draft);
      if (end.mode === 'UNTIL_CONDITION') {
        await validateEnd(end, call);
        if (this.snapshot.modelId !== id || this.snapshot.draft !== draft || this.snapshot.phase !== 'review') return;
      }
      let targetDraft = draft;
      let expectedHash = preflight.hash;
      if (aiSummary.unreviewed > 0) {
        const reviewed = markAllAiReviewed(draft);
        const saved = await call<{ specification: Specification }>('test.spec.saveDraft', {
          specificationId: draft.specification_id,
          expectedRevision: draft.revision,
          specification: reviewed,
        });
        const submitted = await call<{ specification: Specification }>('test.spec.submitReview', this.idArgs(saved.specification));
        targetDraft = submitted.specification;
        this.patch({ draft: targetDraft, dirty: false }, id);
        expectedHash = '';
      }
      const approval = await call<Approval>('test.publish.review', this.idArgs(targetDraft));
      if (this.snapshot.modelId !== id || this.snapshot.draft !== targetDraft || this.snapshot.phase !== 'review') return;
      this.patch({ preflight: approval.preflight, diff: undefined }, id);
      if (approval.preflight.errors.length || !approval.bindingMessage) throw new Error('请先处理预检中列出的问题。');
      if (expectedHash && approval.preflight.hash !== expectedHash) {
        this.patch({ diff: undefined, notice: '预检结果已变化，请核对后重新批准。' }, id);
        return;
      }
      const { publication } = await this.ui(id, 'approvePublication', {
        ...this.idArgs(targetDraft), bindingMessage: approval.bindingMessage,
      }) as { publication: Publication };
      const merge = (items: Publication[]) => [publication, ...items.filter(item =>
        item.specification_id !== publication.specification_id || item.publication_revision !== publication.publication_revision)];
      const state = this.models.get(id)!;
      this.patch({ publication, publications: merge(state.publications), catalogPublications: merge(state.catalogPublications),
        preflight: undefined, diff: undefined, notice: '已发布第 ' + publication.publication_revision + ' 版。' }, id);
      await this.list(id);
    });
  }
  addTelemetry(definitions: Json[]) {
    const atoms = Array.from(new Map(definitions.map(telemetryAtom).filter(atom => atom.telemetry_ref)
      .map(atom => [JSON.stringify(atom.telemetry_ref), atom])).values());
    if (!atoms.length || this.snapshot.busy || !this.snapshot.modelId) return;
    const draft = this.snapshot.draft ?? makeSpecification(this.snapshot.modelId, '遥测判读细则');
    const step = { ...makeStep('VERDICT'), step_name: '判读所选遥测',
      expectation: { atoms, mode: 'STRUCTURED', timeout_ms: 0, stable_for_ms: 0, logic: 'AND' as const } };
    this.patch({ draft: withSteps({ ...draft, review_status: 'DRAFT' }, [...draft.steps, step]), authorStepId: step.step_id, dirty: true, phase: 'author',
      ...(!this.snapshot.draft ? { publications: [], publication: undefined } : {}),
      preflight: undefined, diff: undefined, notice: '已加入 ' + atoms.length + ' 项遥测，请设置目标值。' });
    return true;
  }
  addCommand(payload: Json) {
    if (!this.snapshot.modelId || this.snapshot.busy) return;
    const draft = this.snapshot.draft ?? makeSpecification(this.snapshot.modelId, '指令测试细则');
    const step = { ...makeStep('COMMAND'), step_name: String(payload.command_id ?? '指令步骤'), payload: { dispatch_mode: 'FIXED', ...payload } };
    this.patch({ draft: withSteps({ ...draft, review_status: 'DRAFT' }, [...draft.steps, step]), authorStepId: step.step_id, dirty: true, phase: 'author',
      ...(!this.snapshot.draft ? { publications: [], publication: undefined } : {}),
      preflight: undefined, diff: undefined, notice: '已将指令加入细则草稿。' });
    return true;
  }
  commandDestination(): CommandDestination {
    const { modelId, draft } = this.snapshot;
    return { modelId, ...(draft ? { draftId: draft.specification_id } : {}), newDraft: !draft, name: draft ? draft.name.trim() || '未命名细则' : '指令测试细则', stepCount: draft?.steps.length ?? 0 };
  }
  addCommands(payloads: Json[]): CommandTransfer {
    const { modelId, draft, busy, pendingNavigation, phase, dirty, authorStepId, preflight, diff, publications, publication, viewingRelease } = this.snapshot;
    if (!modelId || (draft && draft.model_id !== modelId)) return { ok: false, error: '请先选择相同的测试型号。' };
    if (busy || pendingNavigation) return { ok: false, error: '请先完成测试细则中的当前操作。' };
    if (!payloads.length) return { ok: false, error: '请选择待转入的指令。' };
    const steps: Step[] = [];
    try {
      for (const row of payloads) steps.push(pendingStep(row, modelId));
    } catch (error) {
      return { ok: false, error: '第 ' + (steps.length + 1) + ' 条指令未转入，' + this.message(error) + '本次未修改细则。' };
    }
    const { name } = this.commandDestination();
    const base = draft ?? makeSpecification(modelId, name);
    this.patch({
      commandUndo: { draft, dirty, authorStepId, phase, preflight, diff, publications, publication, viewingRelease },
      draft: withSteps({ ...base, review_status: 'DRAFT' }, [...base.steps, ...steps]),
      phase: 'author', authorStepId: steps[0].step_id, dirty: true, preflight: undefined, diff: undefined,
      ...(!draft ? { publications: [], publication: undefined } : {}),
      error: '', notice: (draft ? '已追加至' : '已新建') + '《' + name + '》，共转入 ' + steps.length + ' 条指令。',
    });
    return { ok: true, count: steps.length };
  }
  undoCommands() {
    const { commandUndo, busy } = this.snapshot;
    if (!commandUndo || busy) return;
    this.patch({ ...commandUndo, commandUndo: undefined, notice: '已撤销本次转入。' });
  }
  async reviseRun(specificationId: string, publicationRevision: number, showEditor: () => void, archivedRunId?: string) {
    const { modelId } = this.snapshot;
    let loaded: Publication | undefined;
    let archived: Specification | undefined;
    await this.act(async (_, request) => {
      if (archivedRunId) {
        const { draft } = await request<{ draft: Specification }>('test.record.draft', {
          runId: archivedRunId, specificationId, publicationRevision,
        });
        if (draft?.specification_id !== specificationId || (draft.model_id && draft.model_id !== modelId) ||
            draft.review_status !== 'DRAFT' || !Array.isArray(draft.steps))
          throw new Error('未能读取本次运行的细则草稿。');
        archived = draft;
        return;
      }
      const { publication } = await request<{ publication: Publication }>('test.publish.get', { viewOnly: true, specificationId, publicationRevision });
      if (!publication?.specification || publication.specification_id !== specificationId || publication.publication_revision !== publicationRevision)
        throw new Error('未能读取本次运行的细则版本。');
      loaded = publication;
    });
    // Restore after the fetch releases the busy guard. Show any unsaved-draft
    // prompt in the authoring panel, even when coming from the monitor.
    if (this.snapshot.modelId !== modelId) return;
    if (archived) this.restoreDraft(archived, publicationRevision);
    else if (loaded) this.restoreFromPublication(loaded);
    else return;
    showEditor();
  }
  restoreFromPublication(publication: Publication, onReady?: () => void) {
    if (!publication.specification) return;
    this.restoreDraft((publication.source_specification ?? publication.specification) as Specification,
      publication.publication_revision, publication, onReady);
  }
  private restoreDraft(source: Specification, revision: number, publication?: Publication, onReady?: () => void) {
    this.guarded(() => {
      const cloned = structuredClone(source);
      const revisions = this.snapshot.catalogPublications.filter(item => item.specification_id === cloned.specification_id)
        .sort((a, b) => b.publication_revision - a.publication_revision);
      const existingRevision = this.snapshot.draft?.specification_id === cloned.specification_id
        ? this.snapshot.draft.revision
        : this.snapshot.listed.find(item => item.specification_id === cloned.specification_id)?.revision;
      this.patch({
        draft: {
          ...cloned,
          model_id: this.snapshot.modelId || cloned.model_id,
          review_status: 'DRAFT',
          ...(existingRevision ? { revision: existingRevision } : { revision: undefined }),
        },
        authorStepId: '',
        dirty: true,
        phase: 'author',
        preflight: undefined,
        diff: undefined,
        publication, publications: revisions.length || !publication ? revisions : [publication],
        notice: `已从${publication ? '' : '运行档案中的'}第 ${revision} 版创建草稿，修改后请重新送审。`,
      });
      onReady?.();
    });
  }
  started(run: Run) {
    this.patch({
      initialRun: run,
      liveRuns: [run, ...this.snapshot.liveRuns.filter(item => item.runId !== run.runId)],
      monitorTarget: { kind: 'live', runId: run.runId },
      monitorRefreshTick: this.snapshot.monitorRefreshTick + 1,
    });
  }
  bumpMonitor() {
    this.patch({ monitorRefreshTick: this.snapshot.monitorRefreshTick + 1 });
  }
}
