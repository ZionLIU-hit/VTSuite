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

interface Settings {
  dsn: string;
  user: string;
  timeZone: string;
}
interface Connection extends Settings {
  password: string;
}
interface Scope {
  id: string;
  model?: NativeModelScope;
}
interface SavedQuery {
  scopeId: string;
  settings: Settings;
  result: HistoryRecord;
  request: HistoryRecord;
}

const defaults: Settings = { dsn: '', user: '', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
const nativeOperations = {
  'sources.list': 'hist.sources',
  'variables.list': 'hist.variables',
  'query.open': 'hist.open',
  'query.page': 'hist.page',
  'query.plot': 'hist.plot',
  'query.sample': 'hist.sample',
  'query.change': 'hist.change',
  'query.packet': 'hist.packet',
  'query.close': 'hist.close',
} as const;
type NativeOperation = keyof typeof nativeOperations;
export const historyAgentOperations = new Set<string>(Object.keys(nativeOperations));

function cleanString(value: unknown, field: string) {
  if (typeof value !== 'string') throw new RuntimeFailure('INVALID_ARGUMENT', field + '必须为文字。');
  return value.trim();
}

function readConnectionInput(args: HistoryRecord, baseline: Settings): Settings {
  const dsn = args.dsn === undefined ? baseline.dsn : cleanString(args.dsn, 'DSN');
  const user = args.user === undefined ? baseline.user : cleanString(args.user, '账号');
  const timeZone = args.timeZone === undefined ? baseline.timeZone : cleanString(args.timeZone, '归档时区');
  if (dsn.length > 32 || /[;={}\u0000-\u001f]/.test(dsn)) {
    throw new RuntimeFailure('INVALID_DSN', '请输入 64 位 ODBC 中已登记的 DSN 名称。');
  }
  try { new Intl.DateTimeFormat('zh-CN', { timeZone }); }
  catch { throw new RuntimeFailure('INVALID_TIME_ZONE', '请输入有效的 IANA 时区，例如 Asia/Shanghai。'); }
  return { dsn, user, timeZone };
}

function sameAccount(left: Settings, right: Settings) {
  return left.dsn === right.dsn && left.user === right.user;
}

export class HistoryService {
  private readonly access: LibraryScopeResolver;
  private readonly passwords = new Map<string, string>();
  private readonly queries = new Map<string, SavedQuery>();
  private release?: () => Promise<void>;
  private starting?: Promise<void>;
  private writeSettings: Promise<unknown> = Promise.resolve();

  constructor(readonly runtime: RuntimeManager, library: ReturnType<typeof createServices>) {
    this.access = new LibraryScopeResolver(library);
  }

  private get settingsPath() { return path.join(this.runtime.options.stateDirectory, 'history-settings.json'); }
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

  private async readSettings(): Promise<Record<string, Settings>> {
    try {
      const value: unknown = JSON.parse(await readFile(this.settingsPath, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid settings format');
      return value as Record<string, Settings>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new RuntimeFailure('SETTINGS_READ_FAILED', '无法读取历史查询设置。请检查当前 DSH Profile 中的 history-settings.json。');
    }
  }

  private async settings(scopeId: string): Promise<Settings> {
    const entry = (await this.readSettings())[scopeId];
    return entry ? readConnectionInput(entry as unknown as HistoryRecord, defaults) : defaults;
  }

  private async save(scopeId: string, args: HistoryRecord) {
    const task = this.writeSettings.catch(() => {}).then(async () => {
      const file = await this.readSettings();
      const previous = file[scopeId] ?? defaults;
      const settings = readConnectionInput(args, previous);
      if (args.password !== undefined && typeof args.password !== 'string') {
        throw new RuntimeFailure('INVALID_ARGUMENT', '密码必须为文字。');
      }
      const destination = this.settingsPath;
      const temporary = destination + '.' + randomUUID() + '.tmp';
      await mkdir(path.dirname(destination), { recursive: true });
      try {
        await writeFile(temporary, JSON.stringify({ ...file, [scopeId]: settings }, null, 2), { flag: 'wx' });
        await rename(temporary, destination);
      } finally { await rm(temporary, { force: true }); }
      if (!sameAccount(settings, previous)) this.passwords.delete(scopeId);
      if (typeof args.password === 'string' && args.password) this.passwords.set(scopeId, args.password);
      return this.publicSettings(scopeId, settings);
    });
    this.writeSettings = task;
    return task;
  }

  private publicSettings(scopeId: string, settings: Settings) {
    return { status: 'OK', ...settings, hasPassword: this.passwords.has(scopeId) };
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
      await Promise.allSettled([...this.queries].map(([queryId, query]) =>
        this.runtime.call('tm.history.close', {
          queryId, scopeId: query.scopeId, connection: { ...query.settings, password: '' },
        }, undefined, 2000)));
    }
    this.passwords.clear();
    this.queries.clear();
    const release = this.release;
    this.release = undefined;
    await release?.();
  }

  async forUi(operation: string, args: HistoryRecord, signal: AbortSignal): Promise<HistoryRecord> {
    const model = args.modelId ? await this.access.forModel(args.modelId, signal) : undefined;
    return this.request(operation, args, { id: model ? 'model:' + model.modelId : 'workstation', model }, signal);
  }

  async forAgent(operation: string, args: HistoryRecord, agentId: string | undefined, signal: AbortSignal) {
    if (!historyAgentOperations.has(operation)) throw new RuntimeFailure('METHOD_DENIED', '此操作只能由工作区界面执行。');
    const model = await this.access.forAgent(agentId, args.modelId, signal);
    return this.request(operation, args, { id: 'model:' + model.modelId, model }, signal);
  }

  private async readNative(method: string, args: HistoryRecord, scopeId: string, connection: Connection, signal: AbortSignal) {
    signal.throwIfAborted();
    await this.initialize();
    const { modelId: _model, connection: _connection, scopeId: _scope, password: _password, ...input } = args;
    const { timeZone, ...credential } = connection;
    try {
      return await this.runtime.call('tm.history.' + method.slice('hist.'.length), {
        ...input, scopeId, connection: { ...credential, timeZone, tdmArchiveZone: timeZone },
      }, signal, 120_000);
    } catch (error) {
      if (connection.password && error instanceof Error && error.message.includes(connection.password)) {
        throw new RuntimeFailure(error instanceof RuntimeFailure ? error.code : 'ORACLE_ERROR',
          error.message.replaceAll(connection.password, '［已隐藏］'));
      }
      throw error;
    }
  }

  private readQuery(queryId: unknown, scopeId: string, settings?: Settings) {
    const query = typeof queryId === 'string' ? this.queries.get(queryId) : undefined;
    if (!query || query.scopeId !== scopeId) throw new RuntimeFailure('QUERY_NOT_FOUND', '查询结果已关闭或不属于当前型号。');
    if (settings && (!sameAccount(query.settings, settings) || query.settings.timeZone !== settings.timeZone)) {
      throw new RuntimeFailure('QUERY_CONNECTION_CHANGED', 'Oracle 数据源或归档时区已变化，请重新执行查询。');
    }
    return query;
  }

  private async exportResult(operation: 'query.export' | 'query.report', args: HistoryRecord, scope: Scope,
    connection: Connection, signal: AbortSignal) {
    const query = this.readQuery(args.queryId, scope.id, connection);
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
          queryId, ...window, ...(ids ? { variableIds: columns.map(column => column.id) } : {}),
          ...(afterCursor === undefined ? {} : { afterCursor }), limit: 500, sampling: 'raw',
        }, scope.id, connection, signal);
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
    if (operation.startsWith('report.templates.')) return this.reportTemplates(operation, args, scope.id);
    if (operation === 'settings.save') return this.save(scope.id, args);
    const settings = await this.settings(scope.id);
    if (operation === 'settings.get') return this.publicSettings(scope.id, settings);
    const password = this.passwords.get(scope.id) ?? '';
    if (operation === 'settings.diagnose') {
      const draft = readConnectionInput(args, settings);
      const entered = typeof args.password === 'string' ? args.password : undefined;
      return this.readNative('hist.diagnose', {}, scope.id, { ...draft, password: entered || (sameAccount(draft, settings) ? password : '') }, signal);
    }
    if (operation === 'query.export' || operation === 'query.report') {
      return this.exportResult(operation, args, scope, { ...settings, password }, signal);
    }
    if (!Object.hasOwn(nativeOperations, operation)) throw new RuntimeFailure('METHOD_NOT_FOUND', '未知的历史查询操作。');
    if (operation === 'query.close') {
      const query = this.readQuery(args.queryId, scope.id);
      const result = await this.readNative('hist.close', args, scope.id, { ...query.settings, password: '' }, signal);
      this.queries.delete(String(args.queryId));
      return result;
    }
    if (!settings.dsn) throw new RuntimeFailure('ORACLE_CONFIGURATION_REQUIRED', '请先在数据源设置中选择 Oracle ODBC 数据源。');
    if (operation !== 'query.open' && operation.startsWith('query.')) this.readQuery(args.queryId, scope.id, settings);
    const result = await this.readNative(nativeOperations[operation as NativeOperation], args, scope.id, { ...settings, password }, signal);
    if (operation === 'query.open' && typeof result.queryId === 'string') {
      this.queries.set(result.queryId, { scopeId: scope.id, settings, result, request: { ...args } });
    }
    return result;
  }
}
