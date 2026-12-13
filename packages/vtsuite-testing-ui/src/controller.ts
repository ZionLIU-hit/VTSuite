import { makeSpecification, makeStep, normalizeDraftTolerances, publicRef, telemetryAtom, withSteps, type Call, type Json, type Phase, type Preflight, type Publication, type QueueItem, type Run, type Specification } from './model.js';
import type { Diff, ReviewTarget } from './review.js';

export type MonitorTarget = { kind: 'live'; runId: string } | { kind: 'record'; runId: string; previousRunId?: string };
type Specialized = (modelId: string, method: 'approvePublication' | 'startExecution' | 'confirmStep', args: Json) => Promise<object>;
export type TestingState = {
  modelId: string; phase: Phase; draft?: Specification; dirty: boolean; busy: boolean; listed: Specification[]; authorStepId: string;
  viewingRelease?: boolean; reviewTarget?: ReviewTarget; preflight?: Preflight; diff?: Diff; publications: Publication[]; publication?: Publication; catalogPublications: Publication[]; initialRun?: Run;
  queue: QueueItem[]; liveRuns: Run[]; monitorTarget?: MonitorTarget; monitorRefreshTick: number;
  notice: string; error: string; pendingNavigation?: () => void;
};
const initial = (modelId: string): TestingState => ({
  modelId, phase: 'author', authorStepId: '', dirty: false, busy: false, listed: [], publications: [], catalogPublications: [],
  queue: [], liveRuns: [], monitorRefreshTick: 0, notice: '', error: '',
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
export class TestingController {
  private snapshot = initial('');
  private readonly listing = new Map<string, number>();
  private readonly models = new Map<string, TestingState>();
  private readonly listeners = new Set<() => void>();
  constructor(private readonly request: (modelId: string, method: string, args: Json) => Promise<object>, readonly ui: Specialized) {}
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  private emit() { for (const listener of this.listeners) listener(); }
  patch(change: Partial<TestingState>, modelId = this.snapshot.modelId) {
    const state = { ...(this.models.get(modelId) ?? initial(modelId)), ...change };
    if (state.phase !== 'review') state.viewingRelease = undefined;
    if (state.phase !== 'author' || change.draft || change.authorStepId !== undefined && !change.reviewTarget)
      state.reviewTarget = undefined;
    this.models.set(modelId, state);
    if (modelId === this.snapshot.modelId) { this.snapshot = state; this.emit(); }
  }
  selectModel(modelId: string) {
    if (modelId === this.snapshot.modelId) return;
    if (this.snapshot.modelId) this.patch({ pendingNavigation: undefined });
    this.snapshot = this.models.get(modelId) ?? initial(modelId);
    this.models.set(modelId, this.snapshot);
    this.emit();
    if (modelId) void this.list(modelId).catch(error => this.patch({ error: this.message(error) }, modelId));
  }
  call(modelId: string): Call {
    return async <T extends object = Json>(method: string, args: Json = {}) => this.request(modelId, method, args) as Promise<T>;
  }
  message(error: unknown) { return error instanceof Error ? error.message : String(error); }
  async act(action: (modelId: string, call: Call) => Promise<void>) {
    const { modelId, busy } = this.snapshot;
    if (!modelId || busy) return;
    this.patch({ busy: true, error: '', notice: '' }, modelId);
    try { await action(modelId, this.call(modelId)); }
    catch (error) { this.patch({ error: this.message(error) }, modelId); }
    finally { this.patch({ busy: false }, modelId); }
  }
  async list(modelId: string) {
    const version = (this.listing.get(modelId) ?? 0) + 1;
    this.listing.set(modelId, version);
    const call = this.call(modelId);
    const { specifications } = await call<{ specifications: Specification[] }>('test.spec.list');
    const { publications } = await call<{ publications: Publication[] }>('test.publish.list');
    if (this.listing.get(modelId) === version)
      this.patch({ listed: specifications ?? [], catalogPublications: publications ?? [] }, modelId);
  }
  private guarded(continueTo: () => void) {
    if (this.snapshot.busy) return;
    if (this.snapshot.dirty) this.patch({ pendingNavigation: continueTo });
    else continueTo();
  }
  locate(target: ReviewTarget) {
    const { draft, busy } = this.snapshot;
    if (!draft || busy) return;
    const stepId = draft.steps.find(step => step.step_id === target.stepId)?.step_id ?? '';
    this.patch({ phase: 'author', authorStepId: stepId, reviewTarget: { ...target, stepId }, notice: '', error: '' });
  }
  open(specificationId: string) {
    if (this.snapshot.draft?.specification_id === specificationId) { this.patch({ phase: 'author' }); return; }
    this.guarded(() => void this.act(async (id, call) => {
      const { specification } = await call<{ specification: Specification }>('test.spec.get', { specificationId });
      this.patch({ draft: specification, authorStepId: '', dirty: false, phase: 'author', preflight: undefined, diff: undefined, publications: [], publication: undefined }, id);
      await this.loadPublications(id, specificationId);
    }));
  }
  openReleased(specificationId: string) {
    this.guarded(() => void this.act(async (id, call) => {
      const revisions = await call<{ publications: Publication[] }>('test.publish.list', { specificationId });
      const publications = revisions.publications.slice().sort((a, b) => b.publication_revision - a.publication_revision);
      if (!publications.length) throw new Error('未找到当前细则的发布版本。');
      const { publication } = await call<{ publication: Publication }>('test.publish.get', publicRef(publications[0]));
      this.patch({ draft: undefined, dirty: false, phase: 'review', preflight: undefined, diff: undefined, publication, publications }, id);
    }));
  }
  removeDraft(close: () => void) {
    const draft = this.snapshot.draft;
    if (!draft) return;
    return this.act(async (id, call) => {
      if (draft.revision) await call('test.spec.delete', this.idArgs(draft));
      close();
      this.patch({ draft: undefined, dirty: false, phase: this.models.get(id)?.publication ? 'review' : 'author',
        preflight: undefined, diff: undefined, notice: '已删除草稿。' }, id);
      await this.list(id);
    });
  }
  newDraft() {
    this.guarded(() => this.patch({
      draft: makeSpecification(this.snapshot.modelId), authorStepId: '', dirty: true, phase: 'author', preflight: undefined, diff: undefined, publications: [], publication: undefined,
    }));
  }
  beforeImport(openDialog: () => void) { if (!this.snapshot.busy) openDialog(); }
  async acceptImport(specification: Specification, modelId: string) {
    this.patch({ draft: specification, authorStepId: '', dirty: false, phase: 'author', preflight: undefined, diff: undefined, publications: [], publication: undefined,
      notice: '已建立 Excel 导入草稿。' }, modelId);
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
    const { specification } = await call<{ specification: Specification }>('test.spec.saveDraft', {
      specification: { ...draft, name: draft.name.trim() }, ...this.idArgs(draft),
    });
    this.patch({ draft: specification, dirty: false }, id);
    await this.list(id);
    return specification;
  }
  save() {
    return this.act(async (id, call) => {
      await this.saveFor(id, call);
      this.patch({ notice: '草稿已保存。' }, id);
    });
  }
  sendReview() {
    return this.act(async (id, call) => {
      const saved = await this.saveFor(id, call);
      if (saved.review_status !== 'PENDING_REVIEW') {
        const { specification } = await call<{ specification: Specification }>('test.spec.submitReview', this.idArgs(saved));
        this.patch({ draft: specification }, id);
      }
      this.patch({ phase: 'review', notice: '细则已送审。' }, id);
      const reviewDraft = this.models.get(id)?.draft ?? saved;
      await this.checkFor(id, call, reviewDraft);
      await this.list(id);
    });
  }
  private async checkFor(id: string, call: Call, specification: Specification) {
    this.patch({ preflight: undefined, diff: undefined }, id);
    const { preflight } = await call<{ preflight: Preflight }>('test.spec.preflight', this.idArgs(specification));
    this.patch({ preflight }, id);
    const diff = await call<Diff>('test.spec.diff', this.idArgs(specification));
    this.patch({ diff }, id);
  }
  check() {
    const draft = this.snapshot.draft;
    if (!draft?.revision || this.snapshot.dirty) return;
    return this.act((id, call) => this.checkFor(id, call, draft));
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
      const { publication } = await call<{ publication: Publication }>('test.publish.get', { specificationId, publicationRevision: revision });
      if (stillOpen()) this.patch({ publication }, id);
    } else this.patch({ publication: undefined }, id);
  }
  selectPublication(rev: number) {
    const specificationId = (this.snapshot.draft ?? this.snapshot.publication)?.specification_id;
    if (!specificationId || !rev) return;
    return this.act(async (id, call) => {
      const { publication } = await call<{ publication: Publication }>('test.publish.get', { specificationId, publicationRevision: rev });
      this.patch({ publication }, id);
    });
  }
  publish() {
    const { draft, dirty, preflight } = this.snapshot;
    if (!draft?.revision || dirty || draft.review_status !== 'PENDING_REVIEW' ||
        !preflight?.hash || preflight.errors.length || isPublished(draft, this.snapshot.publications)) return;
    return this.act(async (id, call) => {
      const approval = await call<Approval>('test.publish.review', this.idArgs(draft));
      if (this.snapshot.modelId !== id || this.snapshot.draft !== draft || this.snapshot.phase !== 'review') return;
      this.patch({ preflight: approval.preflight }, id);
      if (approval.preflight.errors.length || !approval.bindingMessage) throw new Error('请先处理预检中列出的问题。');
      if (approval.preflight.hash !== preflight.hash) {
        const diff = await call<Diff>('test.spec.diff', this.idArgs(draft));
        this.patch({ diff, notice: '预检结果已变化，请核对后重新批准。' }, id);
        return;
      }
      const { publication } = await this.ui(id, 'approvePublication', {
        ...this.idArgs(draft), bindingMessage: approval.bindingMessage,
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
      expectation: { atoms, mode: 'STRUCTURED', timeout_ms: 10000, stable_for_ms: 0, logic: 'AND' as const } };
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
  async reviseRun(specificationId: string, publicationRevision: number, showEditor: () => void) {
    const { modelId } = this.snapshot;
    let loaded: Publication | undefined;
    await this.act(async (_, request) => {
      const { publication } = await request<{ publication: Publication }>('test.publish.get', { specificationId, publicationRevision });
      if (!publication?.specification || publication.specification_id !== specificationId || publication.publication_revision !== publicationRevision)
        throw new Error('未能读取本次运行的细则版本。');
      loaded = publication;
    });
    // Restore after the fetch releases the busy guard. Show any unsaved-draft
    // prompt in the authoring panel, even when coming from the monitor.
    if (!loaded || this.snapshot.modelId !== modelId) return;
    this.restoreFromPublication(loaded);
    showEditor();
  }
  restoreFromPublication(publication: Publication, onReady?: () => void) {
    if (!publication.specification) return;
    this.guarded(() => {
      const cloned = structuredClone((publication.source_specification ?? publication.specification) as Specification);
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
        publication, publications: revisions.length ? revisions : [publication],
        notice: `已从第 ${publication.publication_revision} 版创建草稿，修改后请重新送审。`,
      });
      onReady?.();
    });
  }
  started(run: Run) {
    this.patch({
      initialRun: run,
      monitorTarget: { kind: 'live', runId: run.runId },
      monitorRefreshTick: this.snapshot.monitorRefreshTick + 1,
    });
  }
  bumpMonitor() {
    this.patch({ monitorRefreshTick: this.snapshot.monitorRefreshTick + 1 });
  }
}
