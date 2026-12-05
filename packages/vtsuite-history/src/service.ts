import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import { parseReportTemplate, type HistoryReportTemplate } from './report-template.js';
import {
  buildHistoryReport, exportHistory, type HistoryExportColumn, type HistoryExportPage,
} from './history-export.js';

export type HistoryRecord = Record<string, unknown>;

interface Scope {
  id: string;
  model?: NativeModelScope;
}
interface SavedQuery {
  scopeId: string;
  directory: string;
  model: NativeModelScope;
  result: HistoryRecord;
  request: HistoryRecord;
}
interface SavedReplay {
  scopeId: string;
  queryId: string;
  replayId: string;
  directory: string;
  model: NativeModelScope;
}

const nativeOperations = {
  'sources.list': 'hist.sources',
  'variables.list': 'hist.variables',
  'query.describe': 'hist.describe',
  'query.open': 'hist.open',
  'query.page': 'hist.page',
  'query.plot': 'hist.plot',
  'query.plotScript': 'hist.plotScript',
  'query.sample': 'hist.sample',
  'query.change': 'hist.change',
  'query.statistics': 'hist.statistics',
  'query.packet': 'hist.packet',
  'query.close': 'hist.close',
  'query.replay.open': 'hist.replay.open',
  'query.replay.seek': 'hist.replay.seek',
  'query.replay.close': 'hist.replay.close',
} as const;
type NativeOperation = keyof typeof nativeOperations;
export const historyAgentOperations = new Set<string>([
  'sources.list', 'variables.list', 'query.open', 'query.page', 'query.packet', 'query.close',
  'query.describe', 'query.sample', 'query.change', 'query.statistics',
]);

function cleanString(value: unknown, field: string) {
  if (typeof value !== 'string') throw new RuntimeFailure('INVALID_ARGUMENT', field + '必须为文字。');
  return value.trim();
}

function cleanDirectory(value: unknown) {
  const directory = cleanString(value, '录制目录');
  if (!path.isAbsolute(directory)) {
    throw new RuntimeFailure('INVALID_DIRECTORY', '请选择本地绝对录制目录。');
  }
  return path.normalize(directory);
}

function isWithinDirectory(directory: string, root: string) {
  const relative = path.relative(path.resolve(root), path.resolve(directory));
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export class HistoryService {
  private readonly access: LibraryScopeResolver;
  private readonly queries = new Map<string, SavedQuery>();
  private readonly replays = new Map<string, SavedReplay>();
  private readonly agentDirectories = new Map<string, string>();
  private release?: () => Promise<void>;
  private starting?: Promise<void>;
  private writeSettings: Promise<unknown> = Promise.resolve();

  constructor(readonly runtime: RuntimeManager, library: ReturnType<typeof createServices>) {
    this.access = new LibraryScopeResolver(library);
  }

  private get sourceDirectoriesPath() { return path.join(this.runtime.options.stateDirectory, 'history-source-directories.json'); }
  private get templatePath() { return path.join(this.runtime.options.stateDirectory, 'history-report-templates.json'); }

  private async readTemplates(): Promise<Record<string, HistoryReportTemplate[]>> {
    try {
      const stored = JSON.parse(await readFile(this.templatePath, 'utf8'));
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('Invalid report templates');
      return stored;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new RuntimeFailure('REPORT_TEMPLATES_READ_FAILED', '无法读取报告模板文件。');
    }
  }

  private async reportTemplates(operation: string, args: HistoryRecord, scopeId: string) {
    if (operation === 'report.templates.list') return { status: 'OK', templates: (await this.readTemplates())[scopeId] ?? [] };
    const task = this.writeSettings.catch(() => {}).then(async () => {
      const stored = await this.readTemplates();
      const templates = [...(stored[scopeId] ?? [])];
      if (operation === 'report.templates.save') {
        const template = parseReportTemplate(args.template);
        const index = templates.findIndex(item => item.id === template.id);
        if (index >= 0) templates[index] = template;
        else templates.push({ ...template, id: randomUUID() });
      } else if (operation === 'report.templates.remove') {
        const index = templates.findIndex(item => item.id === args.templateId);
        if (index < 0) throw new RuntimeFailure('REPORT_TEMPLATE_NOT_FOUND', '报告模板已删除。');
        templates.splice(index, 1);
      } else throw new RuntimeFailure('METHOD_NOT_FOUND', '未知的报告模板操作。');
      stored[scopeId] = templates;
      const temporary = this.templatePath + '.' + randomUUID() + '.tmp';
      await mkdir(path.dirname(this.templatePath), { recursive: true });
      try {
        await writeFile(temporary, JSON.stringify(stored, null, 2), { flag: 'wx' });
        await rename(temporary, this.templatePath);
      } finally { await rm(temporary, { force: true }); }
      return { status: 'OK', templates };
    });
    this.writeSettings = task;
    return task;
  }

  private async readSourceDirectories(): Promise<Record<string, string>> {
    try {
      const value: unknown = JSON.parse(await readFile(this.sourceDirectoriesPath, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid source directories');
      return value as Record<string, string>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new RuntimeFailure('DIRECTORY_SETTINGS_READ_FAILED', '无法读取当前 DSH Profile 中保存的录制目录。');
    }
  }

  private async sourceDirectory(scopeId: string) {
    return (await this.readSourceDirectories())[scopeId] ?? '';
  }

  private agentSession(scope: Scope) {
    const actor = scope.model?.actor;
    return actor?.kind === 'agent' && actor.sessionId ? JSON.stringify([scope.id, actor.sessionId]) : undefined;
  }

  private async selectedDirectory(scope: Scope) {
    const saved = await this.sourceDirectory(scope.id);
    const key = this.agentSession(scope);
    const directory = key && this.agentDirectories.get(key);
    if (directory && (directory === saved || scope.model?.sources.some(source =>
      source.type === 'directory' && isWithinDirectory(directory, source.absolutePath)))) return directory;
    if (key && directory) this.agentDirectories.delete(key);
    return saved;
  }

  private async saveSourceDirectory(scopeId: string, directory: string) {
    const task = this.writeSettings.catch(() => {}).then(async () => {
      const file = await this.readSourceDirectories();
      file[scopeId] = directory;
      const destination = this.sourceDirectoriesPath;
      const temporary = destination + '.' + randomUUID() + '.tmp';
      await mkdir(path.dirname(destination), { recursive: true });
      try {
        await writeFile(temporary, JSON.stringify(file, null, 2), { flag: 'wx' });
        await rename(temporary, destination);
      } finally { await rm(temporary, { force: true }); }
      return directory;
    });
    this.writeSettings = task;
    return task;
  }

  private async initialize() {
    if (this.release && this.runtime.status().state === 'READY') return;
    this.starting ??= this.runtime.acquire('vtsuite-history', ['tm']).then(release => { this.release = release; })
      .finally(() => { this.starting = undefined; });
    await this.starting;
  }

  async dispose() {
    await this.starting?.catch(() => {});
    if (this.release && this.runtime.status().state === 'READY') {
      await Promise.allSettled([
        ...[...this.replays.values()].map(replay => this.runtime.call('tm.history.replay.close', {
          replayId: replay.replayId, queryId: replay.queryId,
          directory: replay.directory, modelId: replay.model.modelId, scope: replay.model,
        }, undefined, 2000)),
        ...[...this.queries].map(([queryId, query]) => this.runtime.call('tm.history.close', {
          queryId, directory: query.directory, modelId: query.model.modelId, scope: query.model,
        }, undefined, 2000)),
      ]);
    }
    this.replays.clear();
    this.agentDirectories.clear();
    this.queries.clear();
    const release = this.release;
    this.release = undefined;
    await release?.();
  }

  async forUi(operation: string, args: HistoryRecord, signal: AbortSignal): Promise<HistoryRecord> {
    const model = args.modelId ? await this.access.forModel(args.modelId, signal) : undefined;
    const workstation: NativeModelScope = {
      modelId: 'workstation', sources: [], actor: { kind: 'ui' },
    };
    return this.request(operation, args, {
      id: model ? 'model:' + model.modelId : 'workstation', model: model ?? workstation,
    }, signal);
  }

  async forAgent(operation: string, args: HistoryRecord, agentId: string | undefined, signal: AbortSignal) {
    if (!historyAgentOperations.has(operation)) throw new RuntimeFailure('METHOD_DENIED', '此操作只能由工作区界面执行。');
    const model = await this.access.forAgent(agentId, args.modelId, signal);
    return this.request(operation, args, { id: 'model:' + model.modelId, model }, signal);
  }

  private async readNative(method: string, args: HistoryRecord, scope: Scope, signal: AbortSignal) {
    signal.throwIfAborted();
    await this.initialize();
    const model = scope.model;
    if (!model) throw new RuntimeFailure('MODEL_REQUIRED', '请先选择型号工作区。');
    return this.runtime.call('tm.history.' + method.slice('hist.'.length), {
      ...args, modelId: model.modelId, scope: model,
    }, signal, 120_000);
  }

  private readQuery(queryId: unknown, scopeId: string) {
    const query = typeof queryId === 'string' ? this.queries.get(queryId) : undefined;
    if (!query || query.scopeId !== scopeId) throw new RuntimeFailure('QUERY_NOT_FOUND', '查询结果已关闭或不属于当前型号。');
    return query;
  }

  private async exportResult(operation: 'query.export' | 'query.report', args: HistoryRecord, scope: Scope,
    signal: AbortSignal) {
    const query = this.readQuery(args.queryId, scope.id);
    const queryId = String(args.queryId);
    const format = operation === 'query.report' ? 'docx' : args.format;
    if (format !== 'csv' && format !== 'xlsx' && format !== 'docx') {
      throw new RuntimeFailure('INVALID_FORMAT', '请选择 CSV 或 XLSX 导出格式。');
    }
    const root = scope.model?.rootPath;
    const directory = root ? path.join(root, '历史查询') : path.join(this.runtime.options.stateDirectory, 'history-exports');
    const defaultName = '历史查询-' + new Date().toISOString().replace(/[:.]/g, '-');
    const filename = args.filename === undefined ? defaultName : cleanString(args.filename, '文件名');
    if (!filename || filename.length > 122 || /[<>:"/\\|?*\u0000-\u001f]/.test(filename)
        || /[. ]$/.test(filename) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)) {
      throw new RuntimeFailure('INVALID_FILENAME', '请输入合法的 Windows 文件名。');
    }
    const destination = path.join(directory, filename.toLowerCase().endsWith('.' + format) ? filename : filename + '.' + format);
    const mode = args.valueMode === 'raw' || args.valueMode === 'both' ? args.valueMode : 'engineering';
    const queryColumns = (query.result.columns ?? []) as HistoryExportColumn[];
    const ids = Array.isArray(args.variableIds) ? args.variableIds : undefined;
    if (ids && (!ids.length || ids.some(id => !queryColumns.some(column => column.id === id))))
      throw new RuntimeFailure('INVALID_VARIABLES', '导出变量须来自当前结果。');
    const columns = ids ? queryColumns.filter(column => ids.includes(column.id)) : queryColumns;
    const service = this;
    const window = args.fromNs !== undefined || args.toNs !== undefined ? { fromNs: args.fromNs, toNs: args.toNs } : {};
    async function* pages() {
      let afterCursor: string | undefined;
      for (;;) {
        const raw = await service.readNative('hist.page', {
          queryId, directory: query.directory, ...window, ...(ids ? { variableIds: columns.map(column => column.id) } : {}),
          ...(afterCursor === undefined ? {} : { afterCursor }), limit: 500, sampling: 'raw',
        }, scope, signal);
        if (raw.status !== 'OK' || !Array.isArray(raw.rows)) throw new RuntimeFailure('HISTORY_READ_FAILED', '无法读取完整历史查询结果。');
        const page = raw as unknown as HistoryExportPage;
        yield page;
        if (!page.hasMore) return;
        if (typeof page.nextCursor !== 'string' || page.nextCursor === afterCursor) {
          throw new RuntimeFailure('INVALID_CURSOR', '历史数据分页未前进，导出已中止。');
        }
        afterCursor = page.nextCursor;
      }
    }
    if (format !== 'docx') {
      return { status: 'OK', ...await exportHistory({ format, mode, columns, pages: pages(), destination, signal }) };
    }
    const images = Array.isArray(args.plotImages) ? args.plotImages : typeof args.plotPng === 'string' ? [args.plotPng] : [];
    if (images.length > 6 || images.reduce((size, item) => size + (typeof item === 'string' ? item.length : 0), 0) > 8_000_000)
      throw new RuntimeFailure('PLOT_IMAGE_TOO_LARGE', '报告绘图图片过大。');
    const plotImages = images.map(item => {
      const png = Buffer.from(cleanString(item, '报告图片').replace(/^data:image\/png;base64,/, ''), 'base64');
      if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
        throw new RuntimeFailure('INVALID_PLOT_IMAGE', '报告绘图图片必须为 PNG。');
      }
      return png;
    });
    const template = args.templateId
      ? (await this.readTemplates())[scope.id]?.find(item => item.id === args.templateId) : undefined;
    if (args.templateId && !template) throw new RuntimeFailure('REPORT_TEMPLATE_NOT_FOUND', '报告模板已删除。');
    return { status: 'OK', ...await buildHistoryReport({
      destination, columns, pages: pages(), queryId,
      title: template?.title ?? (typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '遥测历史查询报告'),
      sourceLabel: Array.isArray(query.request.sourceIds) ? query.request.sourceIds.map(String).join('、') : '',
      fromNs: String(args.fromNs ?? query.request.fromNs ?? ''), toNs: String(args.toNs ?? query.request.toNs ?? ''),
      valueMode: mode, plotImages, template, signal,
    }) };
  }

  private async request(operation: string, args: HistoryRecord, scope: Scope, signal: AbortSignal): Promise<HistoryRecord> {
    signal.throwIfAborted();
    if (operation === 'query.sample') {
      const exactIdentity = args.sampleIdentity !== undefined;
      const targetTime = args.targetNs !== undefined;
      if (exactIdentity === targetTime || (exactIdentity && (!args.sampleIdentity
          || typeof args.sampleIdentity !== 'object' || Array.isArray(args.sampleIdentity)))) {
        throw new RuntimeFailure('INVALID_SAMPLE_SELECTOR', '精确取样需提供 sampleIdentity；邻近取样需提供 targetNs，且两者只能选一个。');
      }
    }
    if (operation.startsWith('report.templates.')) return this.reportTemplates(operation, args, scope.id);
    if (operation === 'sources.list') {
      const directory = args.directory === undefined
        ? await this.selectedDirectory(scope) : cleanDirectory(args.directory);
      if (!directory) throw new RuntimeFailure('RECORDING_DIRECTORY_REQUIRED', '请选择本地 SQLite 录制目录。');
      if (args.directory !== undefined && scope.model?.actor.kind === 'agent') {
        const savedDirectory = await this.sourceDirectory(scope.id);
        const sameAsOperatorChoice = savedDirectory
          && path.resolve(savedDirectory).toLowerCase() === path.resolve(directory).toLowerCase();
        const registered = scope.model.sources.some(source => source.type === 'directory'
          && isWithinDirectory(directory, source.absolutePath));
        if (!sameAsOperatorChoice && !registered)
          throw new RuntimeFailure('MODEL_SCOPE_DENIED', 'Agent 只能读取操作员已选择的目录或当前型号登记目录。');
      }
      const result = await this.readNative('hist.sources', { ...args, directory }, scope, signal);
      const session = this.agentSession(scope);
      if (session && args.directory !== undefined) this.agentDirectories.set(session, directory);
      if (args.directory !== undefined && scope.model?.actor.kind !== 'agent' && result.status === 'OK')
        await this.saveSourceDirectory(scope.id, directory);
      return { ...result, directory };
    }
    if (operation === 'query.export' || operation === 'query.report') {
      return this.exportResult(operation, args, scope, signal);
    }
    if (!Object.hasOwn(nativeOperations, operation)) throw new RuntimeFailure('METHOD_NOT_FOUND', '未知的历史查询操作。');

    if (operation === 'query.close') {
      const query = this.readQuery(args.queryId, scope.id);
      const related = [...this.replays.values()].filter(replay => replay.queryId === args.queryId);
      await Promise.allSettled(related.map(replay => this.readNative('hist.replay.close', {
        replayId: replay.replayId, queryId: replay.queryId, directory: replay.directory,
      }, { id: scope.id, model: query.model }, signal)));
      related.forEach(replay => this.replays.delete(replay.replayId));
      const result = await this.readNative('hist.close', { queryId: args.queryId, directory: query.directory },
        { id: scope.id, model: query.model }, signal);
      this.queries.delete(String(args.queryId));
      return result;
    }

    if (operation === 'query.replay.open') {
      const query = this.readQuery(args.queryId, scope.id);
      const result = await this.readNative(nativeOperations[operation], {
        ...args, directory: query.directory,
      }, { id: scope.id, model: query.model }, signal);
      if (typeof result.replayId === 'string') {
        this.replays.set(result.replayId, {
          scopeId: scope.id, queryId: String(args.queryId), replayId: result.replayId,
          directory: query.directory, model: query.model,
        });
      }
      return result;
    }

    if (operation === 'query.replay.seek' || operation === 'query.replay.close') {
      const replayId = cleanString(args.replayId, '回放 ID');
      const replay = this.replays.get(replayId);
      if (!replay || replay.scopeId !== scope.id) throw new RuntimeFailure('REPLAY_NOT_FOUND', '回放已关闭或不属于当前型号。');
      const result = await this.readNative(nativeOperations[operation], {
        ...args, replayId, queryId: replay.queryId, directory: replay.directory,
      }, { id: scope.id, model: replay.model }, signal);
      if (operation === 'query.replay.close') this.replays.delete(replayId);
      return result;
    }

    let directory: string;
    let modelScope = scope;
    if (operation === 'query.open' || operation === 'variables.list') {
      directory = await this.selectedDirectory(scope);
      if (!directory) throw new RuntimeFailure('RECORDING_DIRECTORY_REQUIRED', '请先选择本地 SQLite 录制目录。');
    } else {
      const query = this.readQuery(args.queryId, scope.id);
      directory = query.directory;
      modelScope = { id: scope.id, model: query.model };
    }

    const nativeArgs: HistoryRecord = { ...args, directory };
    if (operation === 'variables.list') {
      const recordingId = args.recordingId ?? args.sourceId;
      nativeArgs.recordingId = cleanString(recordingId, '录制来源 ID');
      delete nativeArgs.sourceId;
    }
    const result = await this.readNative(nativeOperations[operation as NativeOperation], nativeArgs, modelScope, signal);
    if (operation === 'query.open' && typeof result.queryId === 'string') {
      if (!scope.model) throw new RuntimeFailure('MODEL_REQUIRED', '请先选择型号工作区或本地录制目录。');
      this.queries.set(result.queryId, {
        scopeId: scope.id, directory, model: scope.model, result, request: { ...args, directory },
      });
    }
    return result;
  }
}
