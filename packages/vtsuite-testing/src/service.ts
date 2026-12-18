import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import { COMMAND_CATEGORY } from '../../vtsuite-library/src/resource-kinds.js';
import { LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { ModelCommunicationSettingsService } from '../../vtsuite-library/src/catalog/communication-settings.js';
import { TestingAgentContext } from './agent-context.js';
import { ReportService } from './report-service.js';

type Args = Record<string, unknown>;
export type TestingOperatorMethod = 'test.publish.approve' | 'test.execute.start' | 'test.execute.confirmStep';

const uiMethods = new Set([
  'test.import.preview', 'test.import.recheck', 'test.import.apply', 'test.import.exportConverted',
  'test.spec.list', 'test.spec.get', 'test.spec.saveDraft', 'test.spec.delete',
  'test.spec.submitReview', 'test.spec.preflight', 'test.spec.diff', 'test.spec.validateCriterion', 'test.publish.review',
  'test.publish.list', 'test.publish.get',
  'test.queue.list', 'test.queue.add', 'test.queue.updateSelection', 'test.queue.reorder', 'test.queue.remove',
  'test.execute.reviewGrant', 'test.execute.pause', 'test.execute.resume', 'test.execute.stop',
  'test.judge.start', 'test.judge.stop', 'test.judge.list', 'test.judge.state',
  'test.run.snapshot', 'test.run.ackAbnormal',
  'test.record.list', 'test.record.get', 'test.record.ackAbnormal',
  'test.record.exportCsv', 'test.record.exportXlsx', 'test.record.exportDocx', 'test.record.exportChunk',
  'test.report.locations', 'test.report.begin', 'test.report.chunk', 'test.report.finish', 'test.report.cancel',
]);

const agentMethods = new Set([
  'test.spec.list', 'test.spec.get', 'test.spec.preflight', 'test.spec.diff', 'test.spec.saveDraft',
  'test.publish.list', 'test.publish.get', 'test.run.snapshot', 'test.record.list', 'test.record.get',
]);

export class TestingService {
  readonly agentContext: TestingAgentContext;
  private readonly access: LibraryScopeResolver;
  private readonly communications: ModelCommunicationSettingsService;
  private reports?: ReportService;
  private startup?: Promise<() => Promise<void>>;

  constructor(readonly runtime: RuntimeManager, private readonly library: ReturnType<typeof createServices>) {
    this.agentContext = new TestingAgentContext(async (sessionId, signal) =>
      (await library.project.modelForSession(sessionId, signal))?.id);
    this.access = new LibraryScopeResolver(library);
    this.communications = new ModelCommunicationSettingsService(library.catalog, () => undefined);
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
    const settings = await this.communications.snapshot(scope.modelId, signal);
    const interfaceConfigurations = settings ? {
      standard: { ...settings.standard, revision: settings.revision },
      dynamics: { ...settings.dynamics, revision: settings.revision },
      ...(settings.routes?.length ? { routes: settings.routes } : {}),
    } : undefined;
    return this.access.nativeArguments({ ...scope, interfaceConfigurations }, args);
  }

  private async request(scope: NativeModelScope, method: string, args: Args, signal: AbortSignal) {
    await this.ready();
    const timeout = method.startsWith('test.record.export') ? 130_000 : method.startsWith('test.import.') ? 60_000 : undefined;
    const nativeArgs = method.startsWith('test.record.') ? this.access.nativeArguments(scope, args) : await this.nativeArgs(scope, args, signal);
    let callArgs = nativeArgs;
    let transferFile: string | undefined;
    if ((method === 'test.spec.saveDraft' || method === 'test.import.recheck') && scope.rootPath && args.specification !== undefined) {
      if (Buffer.byteLength(JSON.stringify(nativeArgs), 'utf8') > 700_000) {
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
        (method !== 'test.spec.saveDraft' && method !== 'test.spec.submitReview' && method !== 'test.import.apply')) return result;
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
    if (method.startsWith('test.report.')) {
      this.reports ??= new ReportService(this.runtime.options.executable, path.join(this.runtime.options.stateDirectory, 'test-report-cache'));
      return this.reports.request(scope, method, args, signal,
        async (operation, payload, token) => {
          await this.ready();
          return this.runtime.call(operation, this.access.nativeArguments(scope, payload), token, 30_000);
        });
    }
    if (method === 'test.import.preview' && args.bytesBase64 !== undefined) return this.previewUpload(scope, args, signal);
    return this.request(scope, method, args, signal);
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
    await this.ready();
    const scope = await this.access.forModel(modelId, signal);
    const result = await this.runtime.confirmOperatorAction(method, await this.nativeArgs(scope, args, signal), signal);
    const publication = result.publication as Args | undefined;
    const binDirectory = publication?.bin_directory;
    if (method !== 'test.publish.approve' || result.status !== 'OK' || !scope.rootPath ||
        typeof binDirectory !== 'string' || !binDirectory || path.basename(binDirectory) !== binDirectory) return result;
    try {
      const source = await this.library.catalog.register({
        modelId: scope.modelId, path: path.join(scope.rootPath, COMMAND_CATEGORY, binDirectory),
        displayName: binDirectory, category: COMMAND_CATEGORY, resourceKind: 'command_library',
      }, signal);
      return { ...result, binSourceId: source.id };
    } catch (error) {
      return { ...result, catalogWarning: (error as Error).message };
    }
  }

  async forAgent(method: string, args: Args, agentId: string | undefined, signal: AbortSignal) {
    if (!agentMethods.has(method)) throw new RuntimeFailure('TEST_METHOD_DENIED', '此测试操作不对 Agent 开放。');
    const scope = await this.access.forAgent(agentId, args.modelId, signal);
    if (method === 'test.spec.saveDraft') {
      await this.runtime.policy.load();
      this.runtime.policy.checkInferences(args.inferences, true);
    }
    return this.request(scope, method, args, signal);
  }
}
