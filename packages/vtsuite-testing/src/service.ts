import { describeWorkflow } from '../../vtsuite-core/src/testing/workflow-text.js';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { binState, capturedView, describeLiveChanges, removeNote, saveNote, withNotes } from './publication-view.js';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import { exportDelivery, type FrozenPublication } from './delivery.js';
import { businessPayloadBytes, LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { communicationSettingsFor, nativeCommunicationSettings } from '../../vtsuite-library/src/catalog/communication-settings.js';
import { TestingAgentContext } from './agent-context.js';
import { ReportService } from './report-service.js';
import { insertTemplateIntoSpecification, type Step } from '../../vtsuite-core/src/testing/step.js';
type Specification = Args & {steps: Step[]};
import { buildSpecificationFromSimpleDraft, type SimpleDraftInput } from './draft-upsert.js';

type Args = Record<string, unknown>;
export type TestingOperatorMethod = 'test.publish.approve' | 'test.execute.start' | 'test.execute.confirmStep';

const uiMethods = new Set([
  'test.import.preview', 'test.import.recheck', 'test.import.apply', 'test.import.exportConverted',
  'test.spec.list', 'test.spec.get', 'test.spec.readImport', 'test.spec.saveDraft', 'test.spec.delete',
  'test.spec.folder.create', 'test.spec.folder.rename', 'test.spec.folder.remove', 'test.spec.move', 'test.spec.duplicate',
  'test.spec.submitReview', 'test.spec.preflight', 'test.spec.diff', 'test.spec.validateCriterion', 'test.publish.review',
  'test.publish.list', 'test.publish.get', 'test.publish.delete', 'test.publish.exportDelivery', 'test.publish.binState', 'test.publish.note',
  'test.queue.list', 'test.queue.add', 'test.queue.updateSelection', 'test.queue.reorder', 'test.queue.remove', 'test.queue.clear',
  'test.execute.reviewGrant', 'test.execute.pause', 'test.execute.resume', 'test.execute.stop',
  'test.judge.start', 'test.judge.stop', 'test.judge.list', 'test.judge.state',
  'test.run.snapshot', 'test.run.ackAbnormal', 'test.run.finishMonitoring',
  'test.draft.upsert', 'test.phaseTemplate.list', 'test.phaseTemplate.save',
  'test.record.list', 'test.record.get', 'test.record.draft', 'test.record.ackAbnormal', 'test.record.delete',
  'test.record.exportCsv', 'test.record.exportXlsx', 'test.record.exportDocx', 'test.record.exportChunk',
  'test.report.locations', 'test.report.begin', 'test.report.chunk', 'test.report.finish', 'test.report.cancel',
]);

const agentMethods = new Set([
  'test.draft.preview', 'test.phaseTemplate.list', 'test.spec.list', 'test.spec.get', 'test.spec.preflight', 'test.spec.diff', 'test.spec.saveDraft', 'test.draft.upsert',
  'test.spec.folder.create', 'test.spec.move', 'test.spec.duplicate',
  'test.publish.list', 'test.publish.get', 'test.run.snapshot', 'test.record.list', 'test.record.get',
]);

export class TestingService {
  readonly agentContext: TestingAgentContext;
  private readonly access: LibraryScopeResolver;
  private reports?: ReportService;
  private startup?: Promise<() => Promise<void>>;

  constructor(readonly runtime: RuntimeManager, private readonly library: ReturnType<typeof createServices>) {
    this.agentContext = new TestingAgentContext(async (sessionId, signal) =>
      (await library.project.modelForSession(sessionId, signal))?.id);
    this.access = new LibraryScopeResolver(library);
  }

  private ready() {
    return this.startup ??= this.runtime.acquire('vtsuite-testing-host', ['test']).catch(error => {
      this.startup = undefined;
      throw error;
    });
  }

  async dispose() {
    this.agentContext.clear();
    await this.reports?.dispose();
    const startup = this.startup;
    this.startup = undefined;
    if (startup) await startup.then(release => release(), () => {});
  }

  private async nativeArgs(scope: NativeModelScope, args: Args, signal: AbortSignal) {
    // Prompt-only hosts can bind UI context without a model catalog. Resolve settings only after model access.
    const communications = this.library.communications ?? communicationSettingsFor(this.library.catalog);
    const settings = await communications.snapshot(scope.modelId, signal);
    const interfaceConfigurations = nativeCommunicationSettings(settings);
    return this.access.nativeArguments({ ...scope, interfaceConfigurations }, args);
  }

  private async request(scope: NativeModelScope, method: string, args: Args, signal: AbortSignal) {
    await this.ready();
    const timeout = method.startsWith('test.record.export') ? 130_000 : method.startsWith('test.import.') ? 60_000 : undefined;
    const nativeArgs = method.startsWith('test.record.') || method === 'test.publish.delete'
      ? this.access.nativeArguments(scope, args) : await this.nativeArgs(scope, args, signal);
    let callArgs = nativeArgs;
    let transferFile: string | undefined;
    if ((method === 'test.spec.saveDraft' || method === 'test.import.recheck') && scope.rootPath && args.specification !== undefined) {
      if (businessPayloadBytes(nativeArgs) > 700_000) {
        const transferId = randomUUID();
        const transferDir = path.join(scope.rootPath, '.vtsuite', 'testing', 'transfers');
        await mkdir(transferDir, { recursive: true });
        transferFile = path.join(transferDir, transferId + '.json');
        await writeFile(transferFile, JSON.stringify({ modelId: scope.modelId, method, payload: { specification: args.specification } }), { flag: 'wx', signal });
        const { specification: _omitted, ...rest } = nativeArgs;
        callArgs = { ...rest, testPayloadId: transferId };
      }
    }
    let result: Record<string, unknown>;
    try {
      result = await this.runtime.call(method, callArgs, signal, timeout);
    } finally {
      if (transferFile) await rm(transferFile, { force: true }).catch(() => {});
    }
    if (result.status !== 'OK' || !scope.rootPath ||
        (method !== 'test.spec.saveDraft' && method !== 'test.spec.submitReview' && method !== 'test.import.apply'
          && method !== 'test.spec.folder.create' && method !== 'test.spec.duplicate')) return result;
    try {
      const root = path.join(scope.rootPath, '测试细则');
      const source = await this.library.catalog.register({
        modelId: scope.modelId, path: root, displayName: '测试细则', category: '测试细则', resourceKind: 'test_specification',
      }, signal);
      return { ...result, sourceId: source.id };
    } catch (error) {
      // The write already committed in Native. A Catalog issue must not make
      // the caller retry with a stale optimistic revision.
      return { ...result, catalogWarning: (error as Error).message };
    }
  }

  async forModel(modelId: string, operation: string, args: Args, signal: AbortSignal) {
    const method = operation.startsWith('test.') ? operation : 'test.' + operation;
    if (method === 'test.ui.context') {
      signal.throwIfAborted();
      this.agentContext.update(modelId, args);
      return { status: 'OK' };
    }
    if (!uiMethods.has(method)) throw new RuntimeFailure('TEST_METHOD_DENIED', '此测试操作没有常规调用入口。');
    const scope = await this.access.forModel(modelId, signal);
    if (method === 'test.publish.binState') return binState(scope, args.ids, signal);
    if (method === 'test.publish.delete') {
      const { specificationId, publicationRevision, expectedSnapshotSha256 } = args;
      const result = await this.request(scope, method, { specificationId, publicationRevision, expectedSnapshotSha256 }, signal);
      // Native has committed the deletion. A failed sidecar cleanup must not
      // cause the operator or the caller to retry the destructive operation.
      if (result.deleted === true && result.status === 'OK') {
        try { await removeNote(scope, specificationId, expectedSnapshotSha256); }
        catch { return { ...result, noteWarning: '版本已删除，未能清理其备注。' }; }
      }
      return result;
    }
    if (method === 'test.publish.list' && args.specificationId) {
      const result = await this.request(scope, method, args, signal);
      if (!Array.isArray(result.publications)) return result;
      try { return { ...result, publications: await withNotes(scope, String(args.specificationId), result.publications) }; }
      catch { return { ...result, noteWarning: '版本备注不可用，已保留全部发布记录。' }; }
    }
    if (method === 'test.publish.note' || (method === 'test.publish.get' && args.viewOnly === true)) {
      const { specificationId, publicationRevision } = args;
      if (typeof specificationId !== 'string' || !specificationId || !Number.isSafeInteger(publicationRevision))
        throw new RuntimeFailure('INVALID_ARGUMENT', '请选择有效发布版本。');
      let failure: unknown;
      if (method === 'test.publish.get') {
        try {
          const live = await this.request(scope, method, { specificationId, publicationRevision }, signal);
          if (live.status === 'OK') {
            const publication = live.publication as Args;
            return { ...live, publication: await describeLiveChanges(scope, publication).catch(() => publication) };
          }
          failure = new Error(String(live.message || '无法读取关联文件。'));
        } catch (e) { failure = e; }
      }
      signal.throwIfAborted();
      const result = await this.request(scope, 'test.publish.list', { specificationId }, signal);
      const summary = (result.publications as Args[] | undefined)?.find(row =>
        row.specification_id === specificationId && row.publication_revision === publicationRevision);
      if (!summary) throw failure ?? new Error('发布版本不存在。');
      if (method === 'test.publish.note') return saveNote(scope, summary, args);
      return { status: 'OK', publication: await capturedView(scope, summary,
        failure instanceof Error ? failure.message : '请检查关联资源。') };
    }
    if (method === 'test.publish.exportDelivery') {
      const { specificationId, publicationRevision, directory } = args;
      if (typeof directory !== 'string' || !Number.isInteger(publicationRevision) || Number(publicationRevision) < 1)
        throw new RuntimeFailure('INVALID_ARGUMENT', '请选择已发布版本和导出文件夹。');
      const result = await this.request(scope, 'test.publish.get', { specificationId, publicationRevision }, signal);
      if (result.status !== 'OK') return result;
      return exportDelivery(result.publication as FrozenPublication, directory, signal, path.dirname(this.runtime.options.executable));
    }
    if (method.startsWith('test.report.')) {
      this.reports ??= new ReportService(this.runtime.options.executable, path.join(this.runtime.options.stateDirectory, 'test-report-cache'));
      return this.reports.request(scope, method, args, signal,
        async (operation, payload, token) => {
          await this.ready();
          return this.runtime.call(operation, this.access.nativeArguments(scope, payload), token, 30_000);
        });
    }
    if (method === 'test.import.preview' && args.bytesBase64 !== undefined) return this.previewUpload(scope, args, signal);
    if (method.startsWith('test.phaseTemplate.')) return this.phaseTemplate(scope, method, args, signal);
    if (method === 'test.draft.upsert') return this.upsertSimpleDraft(scope, args, signal);
    return this.request(scope, method, args, signal);
  }

  private async phaseTemplate(scope: NativeModelScope, method: string, args: Args, signal: AbortSignal) {
    if (!scope.rootPath) throw new RuntimeFailure('ROOT_REQUIRED', '请先设置型号主目录。');
    const dir = path.join(scope.rootPath, '.vtsuite', 'testing', 'phase-templates');
    if (method === 'test.phaseTemplate.list') {
      const names = await readdir(dir).catch(e => { if (e.code === 'ENOENT') return [] as string[]; throw e; });
      const templates = [];
      for (const file of names.filter(n => n.endsWith('.json'))) {
        const t = JSON.parse(await readFile(path.join(dir, file), {encoding:'utf8',signal}));
        if (t.modelId === scope.modelId) templates.push(t);
      }
      return { status:'OK', templates:templates.sort((a,b) => b.createdAt.localeCompare(a.createdAt)) };
    }
    const input = args.template as Args, profile = input?.profile as Args;
    if (!String(input?.name ?? '').trim() || !Array.isArray(profile?.groups))
      throw new RuntimeFailure('INVALID_ARGUMENT','请填写模板名称和判读内容。');
    const template = {name:input.name,profile,templateId:randomUUID(),modelId:scope.modelId,createdAt:new Date().toISOString()};
    await mkdir(dir,{recursive:true});
    await writeFile(path.join(dir,template.templateId+'.json'), JSON.stringify(template,null,2),{flag:'wx',signal});
    return { status:'OK',template };
  }

  private async upsertSimpleDraft(scope: NativeModelScope, args: Args, signal: AbortSignal) {
    const draft = args.draft as SimpleDraftInput | undefined;
    if (!draft || typeof draft !== 'object' || typeof draft.name !== 'string' || !draft.name.trim()) {
      throw new RuntimeFailure('TEST_DRAFT_INVALID', '请提供包含细则名称（name）的简化草稿定义。');
    }
    let specification = buildSpecificationFromSimpleDraft(scope.modelId, draft);
    if (draft.templateIds?.length) {
      const { templates } = await this.phaseTemplate(scope,'test.phaseTemplate.list',{},signal);
      for (const id of draft.templateIds) {
        const template = templates?.find(t=>t.templateId===id);
        if (!template) throw new RuntimeFailure('TEMPLATE_NOT_FOUND','当前型号找不到判读模板 '+id);
        specification = insertTemplateIntoSpecification(specification as Specification, template).specification;
      }
    }
    const workflow = describeWorkflow(specification);
    if (args.previewOnly === true) return {status:'OK',workflow,specification};
    const saveArgs: Args = {
      specification,
      ...(typeof args.expectedRevision === 'string' && args.expectedRevision ? { expectedRevision: args.expectedRevision } : {}),
    };
    const saved: Args = {...await this.request(scope, 'test.spec.saveDraft', saveArgs, signal), workflow};
    if (args.preflight === false || saved.status !== 'OK') return saved;
    const savedSpec = saved.specification as Args | undefined;
    const specificationId = String(savedSpec?.specification_id ?? specification.specification_id ?? '');
    if (!specificationId) return saved;
    try {
      const preflight = await this.request(scope, 'test.spec.preflight', { specificationId }, signal);
      return { ...saved, preflight:preflight.preflight ?? preflight };
    } catch (error) {
      return { ...saved, preflightWarning: error instanceof Error ? error.message : String(error) };
    }
  }

  private async previewUpload(scope: NativeModelScope, args: Args, signal: AbortSignal) {
    const { fileName, bytesBase64, ...options } = args;
    const maximumBytes = 16 * 1024 * 1024;
    if (typeof fileName !== 'string' || /[\\/]/.test(fileName) || !/\.xlsx?$/i.test(fileName) ||
        typeof bytesBase64 !== 'string' || bytesBase64.length > 4 * Math.ceil(maximumBytes / 3)) {
      throw new RuntimeFailure('TEST_IMPORT_FILE_INVALID', '请选择 16 MB 以内的 Excel 工作簿，较大的文件可先登记到型号库。');
    }
    const data = Buffer.from(bytesBase64, 'base64');
    if (!data.length || data.length > maximumBytes || data.toString('base64') !== bytesBase64) {
      throw new RuntimeFailure('TEST_IMPORT_FILE_INVALID', '上传的工作簿内容无效。');
    }
    signal.throwIfAborted();
    const cache = path.join(this.runtime.options.stateDirectory, 'test-import-cache');
    await mkdir(cache, { recursive: true });
    const directory = await mkdtemp(path.join(cache, 'workbook-'));
    const filename = path.join(directory, 'workbook' + path.extname(fileName).toLowerCase());
    const id = randomUUID();
    try {
      await writeFile(filename, data, { flag: 'wx', signal });
      const source = { id, modelId: scope.modelId, absolutePath: filename, type: 'file' as const,
        displayName: fileName, category: '测试细则' };
      return await this.request({ ...scope, sources: [...scope.sources, source] }, 'test.import.preview', {
        ...options, name: options.name ?? path.basename(fileName, path.extname(fileName)), resourceId: resourceId(id, ''),
      }, signal);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async confirm(modelId: string, method: TestingOperatorMethod, args: Args, signal: AbortSignal) {
    const scope = await this.access.forModel(modelId, signal);
    await this.ready();
    return this.runtime.confirmOperatorAction(method, await this.nativeArgs(scope, args, signal), signal);
  }

  async forAgent(method: string, args: Args, agentId: string | undefined, signal: AbortSignal) {
    if (!agentMethods.has(method)) throw new RuntimeFailure('TEST_METHOD_DENIED', '此测试操作不对 Agent 开放。');
    const scope = await this.access.forAgent(agentId, args.modelId, signal);
    if (method === 'test.draft.preview') return this.upsertSimpleDraft(scope,{...args,previewOnly:true},signal);
    if (method === 'test.spec.get') {
      const result = await this.request(scope, method, args, signal);
      return result.specification ? {...result, workflow:describeWorkflow(result.specification as Args)} : result;
    }
    if (method === 'test.spec.saveDraft' || method === 'test.draft.upsert') {
      await this.runtime.policy.load();
      this.runtime.policy.checkInferences(args.inferences, true);
    }
    if (method.startsWith('test.phaseTemplate.')) return this.phaseTemplate(scope, method, args, signal);
    if (method === 'test.draft.upsert') return this.upsertSimpleDraft(scope, args, signal);
    return this.request(scope, method, args, signal);
  }
}
