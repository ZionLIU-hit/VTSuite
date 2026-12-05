import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import { parseReportTemplate, type HistoryReportTemplate } from './report-template.js';
import {
  buildAgentHistoryReport, buildHistoryReport, exportHistory, type CapturedHistoryReportFigure,
  type HistoryExportColumn, type HistoryExportPage,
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
  ownerKind: 'ui' | 'agent' | 'api';
  ownerAgentSession?: string;
  ownerReleased: boolean;
  figureReferences: Set<string>;
}
interface SavedReplay {
  scopeId: string;
  queryId: string;
  replayId: string;
  directory: string;
  model: NativeModelScope;
  consumerId?: string;
}
interface PendingReplayCommand {
  requestId: string;
  scopeId: string;
  modelId: string;
  queryId: string;
  command: 'open' | 'seek' | 'close';
  args: HistoryRecord;
  resolve(value: HistoryRecord): void;
  reject(reason: unknown): void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal;
  onAbort(): void;
  claimedBy?: string;
  targetConsumerId?: string;
  nativeResult?: HistoryRecord;
}
interface CapturedHistoryFigure {
  requestId: string;
  scopeId: string;
  queryId: string;
  fromNs: string;
  toNs: string;
  variableIds: string[];
  plotType: string;
  png: Uint8Array;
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
  'query.intervals': 'hist.intervals',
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
  'query.intervals', 'query.plot', 'query.export', 'query.open_plot', 'agent.replay.open',
  'agent.replay.seek', 'agent.replay.close', 'query.report.agent',
]);

interface PendingFigure {
  requestId: string;
  queryId: string;
  scopeId: string;
  modelId: string;
  args: HistoryRecord;
  columns: unknown[];
  resolve(value: HistoryRecord): void;
  reject(reason: unknown): void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal;
  onAbort(): void;
  claimedBy?: string;
  externalRelease?: boolean;
}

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
  private readonly pendingReplayCommands = new Map<string, PendingReplayCommand>();
  private readonly pendingReplayCommandWaiters = new Map<string, Set<() => void>>();
  private readonly replayCommandAcks = new Map<string, { requestId: string; response: HistoryRecord }>();
  private readonly capturedFigures = new Map<string, CapturedHistoryFigure>();
  private readonly agentDirectories = new Map<string, string>();
  private readonly pendingFigures = new Map<string, PendingFigure>();
  private readonly pendingFigureWaiters = new Map<string, Set<() => void>>();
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
    for (const pending of this.pendingReplayCommands.values()) {
      clearTimeout(pending.timer);
      pending.signal.removeEventListener('abort', pending.onAbort);
      pending.reject(new RuntimeFailure('HISTORY_SERVICE_CLOSED', '历史查询服务已关闭，未完成的回放请求已取消。'));
    }
    this.pendingReplayCommands.clear();
    for (const pending of this.pendingFigures.values()) {
      clearTimeout(pending.timer);
      pending.signal.removeEventListener('abort', pending.onAbort);
      pending.reject(new RuntimeFailure('HISTORY_SERVICE_CLOSED', '历史查询服务已关闭，未完成的开图请求已取消。'));
    }
    this.pendingFigures.clear();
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
    this.capturedFigures.clear();
    this.pendingReplayCommandWaiters.clear();
    this.replayCommandAcks.clear();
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

  private readQuery(queryId: unknown, scope: Scope) {
    const query = typeof queryId === 'string' ? this.queries.get(queryId) : undefined;
    if (!query || query.scopeId !== scope.id
        || (query.ownerKind === 'agent' && query.ownerReleased && scope.model?.actor.kind === 'agent')) {
      throw new RuntimeFailure('QUERY_NOT_FOUND', '查询结果已关闭或不属于当前型号。');
    }
    return query;
  }

  private ensureRange(query: SavedQuery, fromNs: unknown, toNs: unknown, label: string) {
    const from = cleanString(fromNs, label + ' 起点');
    const to = cleanString(toNs, label + ' 终点');
    if (!/^\d+$/.test(from) || !/^\d+$/.test(to))
      throw new RuntimeFailure('INVALID_TIME_RANGE', label + '范围必须是十进制纳秒字符串。');
    const start = BigInt(from), end = BigInt(to);
    const frozenStart = BigInt(String(query.result.fromNs ?? query.request.fromNs));
    const frozenEnd = BigInt(String(query.result.toNs ?? query.request.toNs));
    if (start >= end || start < frozenStart || end > frozenEnd)
      throw new RuntimeFailure('INVALID_TIME_RANGE', label + '范围必须位于当前冻结查询的半开时间范围内。');
    return { fromNs: from, toNs: to };
  }

  private figureRequest(args: HistoryRecord, query: SavedQuery) {
    const queryId = cleanString(args.queryId, '查询 ID');
    const plotType = cleanString(args.plotType, '图形类型');
    if (!['time', 'step', 'xy', 'xyz'].includes(plotType))
      throw new RuntimeFailure('INVALID_PLOT_TYPE', '图形类型须为 time、step、xy 或 xyz。');
    const variableIds = Array.isArray(args.variableIds)
      ? args.variableIds.map(id => cleanString(id, '绘图变量'))
      : [...query.request.variableIds as string[]];
    if (!variableIds.length || variableIds.length > 100 || new Set(variableIds).size !== variableIds.length
        || variableIds.some(id => !(query.request.variableIds as string[]).includes(id)))
      throw new RuntimeFailure('INVALID_VARIABLES', '绘图变量必须来自当前冻结查询。');
    const range = this.ensureRange(query, args.fromNs ?? query.result.fromNs ?? query.request.fromNs,
      args.toNs ?? query.result.toNs ?? query.request.toNs, '绘图');
    const pixelWidth = args.pixelWidth === undefined ? 1200 : Number(args.pixelWidth);
    if (!Number.isInteger(pixelWidth) || pixelWidth < 120 || pixelWidth > 10000)
      throw new RuntimeFailure('INVALID_PIXEL_WIDTH', '绘图宽度须为 120 至 10000 像素。');
    const valueMode = args.valueMode === 'raw' ? 'raw' : 'decoded';
    const tolerance = (raw: unknown, field: string) => {
      const text = cleanString(raw ?? '0', field);
      if (!/^\d+$/.test(text) || BigInt(text) > 9_223_372_036_854_775_807n)
        throw new RuntimeFailure('INVALID_TOLERANCE', '配对容差必须是非负 qint64 纳秒。');
      return text;
    };
    const request: HistoryRecord = { queryId, ...range, variableIds, plotType, pixelWidth, valueMode,
      representation: 'viewport' };
    if (args.valueModes && typeof args.valueModes === 'object' && !Array.isArray(args.valueModes)) {
      const modes: Record<string, string> = {};
      for (const [id, mode] of Object.entries(args.valueModes as HistoryRecord)) {
        if (!variableIds.includes(id)) throw new RuntimeFailure('INVALID_VALUE_MODE', '绘图值模式变量必须属于当前查询。');
        if (mode !== 'raw' && mode !== 'decoded') throw new RuntimeFailure('INVALID_VALUE_MODE', '绘图值模式须为 raw 或 decoded。');
        modes[id] = mode;
      }
      request.valueModes = modes;
    }
    if (plotType === 'xy') {
      const xTelemetryId = typeof args.xTelemetryId === 'string' ? args.xTelemetryId : variableIds[0]!;
      const yTelemetryIds = Array.isArray(args.yTelemetryIds) ? args.yTelemetryIds.map(id => cleanString(id, 'Y 轴变量'))
        : variableIds.filter(id => id !== xTelemetryId);
      if (!variableIds.includes(xTelemetryId) || !yTelemetryIds.length || new Set(yTelemetryIds).size !== yTelemetryIds.length
          || yTelemetryIds.some(id => !variableIds.includes(id)))
        throw new RuntimeFailure('INVALID_XY_AXES', 'XY 图须指定查询内的一个 X 轴和至少一个 Y 轴变量。');
      request.xTelemetryId = xTelemetryId;
      request.yTelemetryIds = yTelemetryIds;
      request.xValueMode = args.xValueMode === 'raw' || args.xValueMode === 'decoded' ? args.xValueMode : valueMode;
      request.yValueMode = args.yValueMode === 'raw' || args.yValueMode === 'decoded' ? args.yValueMode : valueMode;
      request.valueModes = { ...(request.valueModes as HistoryRecord | undefined),
        [xTelemetryId]: request.xValueMode, ...Object.fromEntries(yTelemetryIds.map(id => [id, request.yValueMode])) };
      request.toleranceNs = tolerance(args.toleranceNs, 'XY 容差');
    }
    if (plotType === 'xyz') {
      const trajectories: unknown[] = Array.isArray(args.trajectories) ? args.trajectories : [];
      if (!trajectories.length) {
        if (variableIds.length < 3) throw new RuntimeFailure('INVALID_XYZ_AXES', 'XYZ 轨迹至少需要三个查询变量。');
        trajectories.push({ id: 'trajectory-1', xTelemetryId: variableIds[0], yTelemetryId: variableIds[1], zTelemetryId: variableIds[2] });
      }
      if (trajectories.length > 200) throw new RuntimeFailure('INVALID_XYZ_AXES', 'XYZ 轨迹最多为 200 条。');
      const normalized = trajectories.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item))
          throw new RuntimeFailure('INVALID_XYZ_AXES', '每条 XYZ 轨迹必须指定 X、Y、Z 轴变量。');
        const track = item as HistoryRecord;
        const xTelemetryId = cleanString(track.xTelemetryId, 'XYZ X 轴');
        const yTelemetryId = cleanString(track.yTelemetryId, 'XYZ Y 轴');
        const zTelemetryId = cleanString(track.zTelemetryId, 'XYZ Z 轴');
        if ([xTelemetryId, yTelemetryId, zTelemetryId].some(id => !variableIds.includes(id)))
          throw new RuntimeFailure('INVALID_XYZ_AXES', 'XYZ 轨迹变量必须来自当前冻结查询。');
        const axisMode = (key: string) => {
          const idKey = key === 'xValueMode' ? xTelemetryId : key === 'yValueMode' ? yTelemetryId : zTelemetryId;
          const override = track[key] ?? (request.valueModes as HistoryRecord | undefined)?.[idKey];
          return override === 'raw' || override === 'decoded' ? override : valueMode;
        };
        return { id: typeof track.id === 'string' && track.id ? track.id : 'trajectory-' + (index + 1),
          xTelemetryId, yTelemetryId, zTelemetryId, xValueMode: axisMode('xValueMode'),
          yValueMode: axisMode('yValueMode'), zValueMode: axisMode('zValueMode'),
          toleranceNs: tolerance(track.toleranceNs ?? args.toleranceNs, 'XYZ 容差') };
      });
      request.trajectories = normalized;
      request.toleranceNs = tolerance(args.toleranceNs, 'XYZ 容差');
    }
    const sourceIds = Array.isArray(query.request.sourceIds) ? query.request.sourceIds.map(String) : [];
    const columns = Array.isArray(query.result.columns) ? query.result.columns : [];
    if (args.capturePng !== undefined && typeof args.capturePng !== 'boolean')
      throw new RuntimeFailure('INVALID_CAPTURE_PNG', 'capturePng 必须为布尔值。');
    return { request, payload: { requestId: randomUUID(), queryId, modelId: query.model.modelId, plotType, ...range, variableIds,
      pixelWidth, valueMode, capturePng: args.capturePng === true, sourceIds, columns } };
  }

  private waitForFigure(args: HistoryRecord, scope: Scope, signal: AbortSignal): Promise<HistoryRecord> {
    const query = this.readQuery(args.queryId, scope);
    const { request, payload } = this.figureRequest(args, query);
    return new Promise((resolve, reject) => {
      const requestId = String(payload.requestId);
      query.figureReferences.add(requestId);
      const finish = (done: (value: HistoryRecord) => void, value: unknown) => {
        const pending = this.pendingFigures.get(requestId);
        if (!pending) return;
        this.pendingFigures.delete(requestId);
        clearTimeout(pending.timer);
        pending.signal.removeEventListener('abort', pending.onAbort);
        if (!pending.externalRelease && !(value && typeof value === 'object' && (value as HistoryRecord).opened === true))
          void this.releaseFigureReference(pending.queryId, pending.scopeId, requestId, pending.signal);
        done(value as HistoryRecord);
      };
      const onAbort = () => finish(reject, signal.reason ?? new RuntimeFailure('CANCELLED', '等待图形窗口确认时已取消。'));
      const timer = setTimeout(() => finish(reject,
        new RuntimeFailure('PLOT_UI_TIMEOUT', '等待历史工作区打开图形超时。请保持该型号的历史页面打开后重试。')), 45_000);
      this.pendingFigures.set(requestId, {
        requestId, queryId: String(args.queryId), scopeId: scope.id, modelId: query.model.modelId,
        args: { ...request, ...payload }, columns: payload.columns as unknown[],
        resolve: value => finish(resolve, value), reject: error => finish(reject, error),
        timer, signal, onAbort,
      });
      signal.addEventListener('abort', onAbort, { once: true });
      for (const wake of this.pendingFigureWaiters.get(scope.id) ?? []) wake();
    });
  }

  private takePendingFigure(scopeId: string, consumerId: string) {
    for (const pending of this.pendingFigures.values()) {
      if (pending.scopeId !== scopeId || (pending.claimedBy && pending.claimedBy !== consumerId)) continue;
      pending.claimedBy = consumerId;
      return { ...pending.args, requestId: pending.requestId, consumerId };
    }
    return undefined;
  }

  private async pendingFigureRequest(args: HistoryRecord, scope: Scope, signal: AbortSignal) {
    if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', '只有历史工作区界面可以领取图形显示请求。');
    const consumerId = cleanString(args.consumerId, '历史工作区窗口 ID');
    const available = this.takePendingFigure(scope.id, consumerId);
    if (available) return { status: 'OK', request: available };
    signal.throwIfAborted();
    return new Promise<HistoryRecord>((resolve, reject) => {
      const deadline = Date.now() + 20_000;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const waiters = this.pendingFigureWaiters.get(scope.id) ?? new Set<() => void>();
      this.pendingFigureWaiters.set(scope.id, waiters);
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        waiters.delete(wake);
        if (!waiters.size) this.pendingFigureWaiters.delete(scope.id);
      };
      const finish = (result: HistoryRecord) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(result);
      };
      const abort = () => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(signal.reason ?? new RuntimeFailure('CANCELLED', '等待历史图形请求时已取消。'));
      };
      const poll = () => {
        const request = this.takePendingFigure(scope.id, consumerId);
        if (request) { finish({ status: 'OK', request }); return; }
        const remaining = deadline - Date.now();
        if (remaining <= 0) { finish({ status: 'OK', request: null, timedOut: true }); return; }
        waiters.add(wake);
        timeout = setTimeout(wake, remaining);
      };
      const wake = () => {
        if (finished) return;
        if (timeout) clearTimeout(timeout);
        waiters.delete(wake);
        queueMicrotask(poll);
      };
      signal.addEventListener('abort', abort, { once: true });
      poll();
    });
  }

  private async acknowledgeFigure(args: HistoryRecord, scope: Scope, signal: AbortSignal) {
    if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', '只有历史工作区界面可以确认图形显示请求。');
    const requestId = cleanString(args.requestId, '图形显示请求 ID');
    const pending = this.pendingFigures.get(requestId);
    if (!pending || pending.scopeId !== scope.id) throw new RuntimeFailure('PLOT_REQUEST_NOT_FOUND', '图形显示请求已结束或不属于当前型号。');
    const consumerId = cleanString(args.consumerId, '历史工作区窗口 ID');
    if (pending.claimedBy !== consumerId) throw new RuntimeFailure('PLOT_REQUEST_NOT_CLAIMED', '此显示请求由另一个历史工作区窗口领取。');
    const status = args.status === 'rendered' ? 'rendered' : args.status === 'failed' ? 'failed' : '';
    if (!status) throw new RuntimeFailure('INVALID_PLOT_ACK', '图形显示确认状态无效。');
    if (status === 'failed') {
      pending.externalRelease = true;
      pending.reject(new RuntimeFailure('PLOT_RENDER_FAILED', typeof args.message === 'string' ? args.message : '历史工作区无法显示此图。'));
      await this.releaseFigureReference(pending.queryId, pending.scopeId, requestId, signal);
      return { status: 'OK', requestId, accepted: true };
    }
    const pendingVariableIds = pending.args.variableIds as string[];
    const sameIds = Array.isArray(args.variableIds) && args.variableIds.length === pendingVariableIds.length
      && args.variableIds.every((id, index) => id === pendingVariableIds[index]);
    const axes = args.axes && typeof args.axes === 'object' && !Array.isArray(args.axes)
      ? args.axes as HistoryRecord : undefined;
    const sameArray = (left: unknown, right: unknown) => Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((value, index) => value === right[index]);
    let axesMatch = axes?.plotType === pending.args.plotType && sameArray(axes?.variableIds, pendingVariableIds);
    if (pending.args.plotType === 'xy') axesMatch = axesMatch
      && axes?.xId === pending.args.xTelemetryId && sameArray(axes?.yIds, pending.args.yTelemetryIds);
    if (pending.args.plotType === 'xyz') {
      const expected = pending.args.trajectories as HistoryRecord[];
      const actual = axes?.trajectories;
      axesMatch = axesMatch && Array.isArray(actual) && actual.length === expected.length
        && actual.every((value, index) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
          const track = value as HistoryRecord, target = expected[index]!;
          return track.id === target.id && track.xId === target.xTelemetryId
            && track.yId === target.yTelemetryId && track.zId === target.zTelemetryId;
        });
    }
    if (args.queryId !== pending.queryId || args.plotType !== pending.args.plotType
        || args.fromNs !== pending.args.fromNs || args.toNs !== pending.args.toNs
        || !sameIds || !axesMatch || !Number.isSafeInteger(args.pointCount) || Number(args.pointCount) < 0) {
      throw new RuntimeFailure('INVALID_PLOT_ACK', '显示确认与原冻结查询或图形设置不匹配。');
    }
    let capturedFigure: CapturedHistoryFigure | undefined;
    if (pending.args.capturePng === true) {
      const encoded = cleanString(args.pngBase64, '图形 PNG');
      if (encoded.length > 8_000_000) throw new RuntimeFailure('PLOT_IMAGE_TOO_LARGE', '图形图片过大。');
      const png = Buffer.from(encoded.replace(/^data:image\/png;base64,/, ''), 'base64');
      if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
          || png.subarray(12, 16).toString('ascii') !== 'IHDR' || png.length < 24
          || png.readUInt32BE(16) === 0 || png.readUInt32BE(20) === 0)
        throw new RuntimeFailure('INVALID_PLOT_IMAGE', '图形捕获必须为 PNG。');
      capturedFigure = {
        requestId, scopeId: pending.scopeId, queryId: pending.queryId,
        fromNs: String(pending.args.fromNs), toNs: String(pending.args.toNs),
        variableIds: pendingVariableIds.slice(), plotType: String(pending.args.plotType), png,
      };
      this.capturedFigures.set(requestId, capturedFigure);
    }
    pending.resolve({ status: 'OK', requestId, queryId: pending.queryId, plotType: pending.args.plotType,
      fromNs: pending.args.fromNs, toNs: pending.args.toNs, variableIds: pendingVariableIds,
      axes, ...(typeof args.axisKey === 'string' ? { axisKey: args.axisKey } : {}),
      ...(capturedFigure ? { capturedFigure: true } : {}),
      pointCount: String(args.pointCount), empty: Number(args.pointCount) === 0, opened: true });
    return { status: 'OK', requestId, accepted: true };
  }

  private waitForReplayCommand(command: PendingReplayCommand['command'], args: HistoryRecord, scope: Scope,
    signal: AbortSignal): Promise<HistoryRecord> {
    if (!scope.model || scope.model.actor.kind !== 'agent')
      throw new RuntimeFailure('METHOD_DENIED', '只有 Agent 可以请求历史回放 UI 操作。');
    const queryId = cleanString(args.queryId, '查询 ID');
    const query = this.readQuery(queryId, scope);
    if ([...this.pendingReplayCommands.values()].some(pending => pending.scopeId === scope.id))
      throw new RuntimeFailure('REPLAY_BUSY', '当前型号仍有待确认的回放操作。');
    if (command === 'open' && [...this.replays.values()].some(replay => replay.scopeId === scope.id))
      throw new RuntimeFailure('REPLAY_ALREADY_OPEN', '当前型号已有打开的回放，请先退出后重试。');
    const replayId = command === 'open' ? undefined : cleanString(args.replayId, '回放 ID');
    const replay = replayId ? this.replays.get(replayId) : undefined;
    if (command !== 'open' && (!replay || replay.scopeId !== scope.id || replay.queryId !== queryId))
      throw new RuntimeFailure('REPLAY_NOT_FOUND', '回放已关闭或不属于此冻结查询。');
    const commandArgs: HistoryRecord = { queryId, ...(replayId ? { replayId } : {}) };
    if (command === 'seek') {
      const targetNs = cleanString(args.targetNs, '定位时间');
      if (!/^-?\d+$/.test(targetNs)) throw new RuntimeFailure('INVALID_TIME', '定位时间必须是十进制纳秒字符串。');
      const mode = args.mode === undefined ? 'jump' : args.mode;
      if (mode !== 'jump' && mode !== 'forward' && mode !== 'backward')
        throw new RuntimeFailure('INVALID_REPLAY_MODE', '回放定位模式须为 jump、forward 或 backward。');
      commandArgs.targetNs = targetNs;
      commandArgs.mode = mode;
      if (args.timelineId !== undefined) commandArgs.timelineId = cleanString(args.timelineId, '时间线 ID');
    }
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const finish = (done: (value: HistoryRecord) => void, value: unknown) => {
        const pending = this.pendingReplayCommands.get(requestId);
        if (!pending) return;
        this.pendingReplayCommands.delete(requestId);
        clearTimeout(pending.timer);
        pending.signal.removeEventListener('abort', pending.onAbort);
        if (done === reject && pending.command === 'open' && typeof pending.nativeResult?.replayId === 'string') {
          const id = pending.nativeResult.replayId;
          const orphan = this.replays.get(id);
          if (orphan) {
            this.replays.delete(id);
            void this.readNative('hist.replay.close', { queryId, replayId: id, directory: orphan.directory },
              { id: scope.id, model: orphan.model }, new AbortController().signal).catch(() => {});
          }
        }
        for (const wake of this.pendingReplayCommandWaiters.get(scope.id) ?? []) wake();
        done(value as HistoryRecord);
      };
      const onAbort = () => finish(reject,
        signal.reason ?? new RuntimeFailure('CANCELLED', '等待历史回放 UI 确认时已取消。'));
      const timer = setTimeout(() => finish(reject,
        new RuntimeFailure('REPLAY_UI_TIMEOUT', '等待型号历史回放 UI 确认超时。请保持该型号界面打开后重试。')), 45_000);
      this.pendingReplayCommands.set(requestId, {
        requestId, scopeId: scope.id, modelId: query.model.modelId, queryId,
        command, args: commandArgs, targetConsumerId: replay?.consumerId,
        resolve: value => finish(resolve, value), reject: error => finish(reject, error),
        timer, signal, onAbort,
      });
      signal.addEventListener('abort', onAbort, { once: true });
      for (const wake of this.pendingReplayCommandWaiters.get(scope.id) ?? []) wake();
    });
  }

  private takePendingReplayCommand(scopeId: string, consumerId: string) {
    for (const pending of this.pendingReplayCommands.values()) {
      if (pending.scopeId !== scopeId || (pending.claimedBy && pending.claimedBy !== consumerId)) continue;
      if (pending.targetConsumerId && pending.targetConsumerId !== consumerId) continue;
      pending.claimedBy = consumerId;
      return { ...pending.args, requestId: pending.requestId, modelId: pending.modelId,
        command: pending.command, consumerId };
    }
    return undefined;
  }

  private async pendingReplayCommandRequest(args: HistoryRecord, scope: Scope, signal: AbortSignal) {
    if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', '只有当前型号 UI 可以领取回放命令。');
    const consumerId = cleanString(args.consumerId, '历史工作区窗口 ID');
    const available = this.takePendingReplayCommand(scope.id, consumerId);
    if (available) return { status: 'OK', command: available };
    signal.throwIfAborted();
    return new Promise<HistoryRecord>((resolve, reject) => {
      const deadline = Date.now() + 20_000;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const waiters = this.pendingReplayCommandWaiters.get(scope.id) ?? new Set<() => void>();
      this.pendingReplayCommandWaiters.set(scope.id, waiters);
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        waiters.delete(wake);
        if (!waiters.size) this.pendingReplayCommandWaiters.delete(scope.id);
      };
      const finish = (result: HistoryRecord) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(result);
      };
      const abort = () => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(signal.reason ?? new RuntimeFailure('CANCELLED', '等待回放命令时已取消。'));
      };
      const poll = () => {
        const request = this.takePendingReplayCommand(scope.id, consumerId);
        if (request) { finish({ status: 'OK', command: request }); return; }
        const remaining = deadline - Date.now();
        if (remaining <= 0) { finish({ status: 'OK', command: null }); return; }
        waiters.add(wake);
        timeout = setTimeout(wake, remaining);
      };
      const wake = () => {
        if (finished) return;
        if (timeout) clearTimeout(timeout);
        waiters.delete(wake);
        queueMicrotask(poll);
      };
      signal.addEventListener('abort', abort, { once: true });
      poll();
    });
  }

  private async acknowledgeReplayCommand(args: HistoryRecord, scope: Scope) {
    if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', '只有当前型号 UI 可以确认回放命令。');
    const requestId = cleanString(args.requestId, '回放 UI 请求 ID');
    const pending = this.pendingReplayCommands.get(requestId);
    const consumerId = cleanString(args.consumerId, '历史工作区窗口 ID');
    if (!pending) {
      const prior = this.replayCommandAcks.get(JSON.stringify([scope.id, consumerId]));
      if (prior?.requestId === requestId) return prior.response;
      throw new RuntimeFailure('REPLAY_REQUEST_NOT_FOUND', '回放 UI 请求已结束或不属于当前型号。');
    }
    if (pending.scopeId !== scope.id)
      throw new RuntimeFailure('REPLAY_REQUEST_NOT_FOUND', '回放 UI 请求已结束或不属于当前型号。');
    if (pending.claimedBy !== consumerId)
      throw new RuntimeFailure('REPLAY_REQUEST_NOT_CLAIMED', '回放 UI 请求由另一个工作区窗口领取。');
    if (args.queryId !== pending.queryId || args.command !== pending.command)
      throw new RuntimeFailure('INVALID_REPLAY_ACK', '回放确认与原冻结查询或命令不匹配。');
    if (args.status === 'failed') {
      pending.reject(new RuntimeFailure('REPLAY_UI_FAILED', typeof args.message === 'string' ? args.message : '型号 UI 未完成回放操作。'));
      const response = { status: 'OK', requestId, accepted: true };
      this.replayCommandAcks.set(JSON.stringify([scope.id, consumerId]), { requestId, response });
      return response;
    }
    if (args.status !== 'completed') throw new RuntimeFailure('INVALID_REPLAY_ACK', '回放确认状态无效。');
    const receipt = args.result && typeof args.result === 'object' && !Array.isArray(args.result)
      ? args.result as HistoryRecord : {};
    if (receipt.queryId !== pending.queryId)
      throw new RuntimeFailure('INVALID_REPLAY_ACK', '回放 UI 确认未保留原查询 ID。');
    if (pending.command === 'open') {
      const replayId = typeof pending.nativeResult?.replayId === 'string' ? pending.nativeResult.replayId : '';
      const replay = replayId ? this.replays.get(replayId) : undefined;
      if (!replay || replay.queryId !== pending.queryId || receipt.replayId !== replayId
          || receipt.uiReady !== true || receipt.displayLinked !== true
          || typeof receipt.currentNs !== 'string' || !/^-?\d+$/.test(receipt.currentNs)
          || receipt.currentNs !== String(pending.nativeResult?.timeNs ?? pending.nativeResult?.currentNs))
        throw new RuntimeFailure('INVALID_REPLAY_ACK', '型号 UI 尚未显示此回放查询的有效起点。');
    } else {
      const replayId = String(pending.args.replayId);
      if (receipt.replayId !== replayId)
        throw new RuntimeFailure('INVALID_REPLAY_ACK', '回放 UI 确认未保留原回放 ID。');
      if (pending.command === 'seek') {
        const nativeTime = String(pending.nativeResult?.timeNs ?? pending.nativeResult?.currentNs ?? '');
        if (!pending.nativeResult || !/^-?\d+$/.test(nativeTime) || receipt.currentNs !== nativeTime
            || receipt.uiReady !== true || typeof receipt.displayLinked !== 'boolean')
          throw new RuntimeFailure('INVALID_REPLAY_ACK', '型号 UI 尚未显示 Native 返回的定位结果。');
      } else if (!pending.nativeResult || pending.nativeResult.status !== 'OK'
          || receipt.liveRestored !== true || typeof receipt.displayLinked !== 'boolean'
          || this.replays.has(replayId)) {
        throw new RuntimeFailure('INVALID_REPLAY_ACK', '退出回放后尚未确认实时遥测恢复。');
      }
    }
    const response = { status: 'OK', requestId, command: pending.command, queryId: pending.queryId,
      ...(pending.nativeResult ?? {}), ...receipt };
    const accepted = { status: 'OK', requestId, accepted: true };
    this.replayCommandAcks.set(JSON.stringify([scope.id, consumerId]), { requestId, response: accepted });
    pending.resolve(response);
    return accepted;
  }

  private pendingReplayCommandForNative(args: HistoryRecord, scope: Scope, command: PendingReplayCommand['command']) {
    if (args.agentRequestId === undefined) return undefined;
    const requestId = cleanString(args.agentRequestId, 'Agent 回放请求 ID');
    const pending = this.pendingReplayCommands.get(requestId);
    if (!pending || pending.scopeId !== scope.id || pending.command !== command
        || !pending.claimedBy || args.queryId !== pending.queryId)
      throw new RuntimeFailure('REPLAY_REQUEST_NOT_FOUND', 'Agent 回放命令已取消或不匹配当前型号。');
    if (command !== 'open' && args.replayId !== pending.args.replayId)
      throw new RuntimeFailure('REPLAY_REQUEST_NOT_FOUND', 'Agent 回放命令的回放 ID 不匹配。');
    return pending;
  }

  private async releaseFigureReference(queryId: string, scopeId: string, requestId: string, signal: AbortSignal) {
    const query = this.queries.get(queryId);
    if (!query || query.scopeId !== scopeId) return { released: false };
    const released = query.figureReferences.delete(requestId);
    if (released && query.ownerReleased && query.figureReferences.size === 0) {
      const related = [...this.replays.values()].filter(replay => replay.queryId === queryId);
      await Promise.allSettled(related.map(replay => this.readNative('hist.replay.close', {
        replayId: replay.replayId, queryId, directory: replay.directory,
      }, { id: scopeId, model: query.model }, signal)));
      related.forEach(replay => this.replays.delete(replay.replayId));
      this.rejectReplayCommands(queryId, scopeId,
        new RuntimeFailure('QUERY_CLOSED', '历史查询已关闭，未完成的回放请求已取消。'));
      await this.readNative('hist.close', { queryId, directory: query.directory },
        { id: scopeId, model: query.model }, signal);
      this.queries.delete(queryId);
      this.deleteCapturedFigures(queryId, scopeId);
    }
    return { released, retainedByAgent: !query.ownerReleased, figureReferences: query.figureReferences.size };
  }

  private async closeNativeQuery(queryId: string, query: SavedQuery, scope: Scope, signal: AbortSignal) {
    this.rejectReplayCommands(queryId, scope.id,
      new RuntimeFailure('QUERY_CLOSED', '历史查询已关闭，未完成的回放请求已取消。'));
    const related = [...this.replays.values()].filter(replay => replay.queryId === queryId);
    await Promise.allSettled(related.map(replay => this.readNative('hist.replay.close', {
      replayId: replay.replayId, queryId, directory: replay.directory,
    }, { id: scope.id, model: query.model }, signal)));
    related.forEach(replay => this.replays.delete(replay.replayId));
    const result = await this.readNative('hist.close', { queryId, directory: query.directory },
      { id: scope.id, model: query.model }, signal);
    this.queries.delete(queryId);
    this.deleteCapturedFigures(queryId, scope.id);
    return result;
  }

  private deleteCapturedFigures(queryId: string, scopeId: string) {
    for (const [requestId, figure] of this.capturedFigures)
      if (figure.queryId === queryId && figure.scopeId === scopeId) this.capturedFigures.delete(requestId);
  }

  private rejectReplayCommands(queryId: string, scopeId: string, error: Error) {
    for (const pending of [...this.pendingReplayCommands.values()])
      if (pending.queryId === queryId && pending.scopeId === scopeId) pending.reject(error);
  }

  private async exportResult(operation: 'query.export' | 'query.report' | 'query.report.agent', args: HistoryRecord, scope: Scope,
    signal: AbortSignal) {
    const query = this.readQuery(args.queryId, scope);
    const queryId = String(args.queryId);
    const format: 'csv' | 'xlsx' | 'docx' = operation === 'query.report' || operation === 'query.report.agent' ? 'docx'
      : args.format === 'csv' || args.format === 'xlsx' ? args.format : 'docx';
    if (operation === 'query.export' && format === 'docx') {
      throw new RuntimeFailure('INVALID_FORMAT', 'Agent 历史导出仅支持 CSV 或 XLSX。');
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
    const sampling = args.sampling === undefined ? 'raw' : args.sampling;
    if (sampling !== 'raw' && sampling !== 'second')
      throw new RuntimeFailure('INVALID_SAMPLING', '导出采样方式须为 raw 或 second。');
    const queryColumns = (query.result.columns ?? []) as HistoryExportColumn[];
    const ids = Array.isArray(args.variableIds) ? args.variableIds.map(id => cleanString(id, '导出变量')) : undefined;
    if (ids && (!ids.length || new Set(ids).size !== ids.length
        || ids.some(id => !queryColumns.some(column => column.id === id))))
      throw new RuntimeFailure('INVALID_VARIABLES', '导出变量须来自当前结果。');
    const columns = ids ? ids.map(id => queryColumns.find(column => column.id === id)!) : queryColumns;
    const service = this;
    if ((args.fromNs === undefined) !== (args.toNs === undefined))
      throw new RuntimeFailure('INVALID_TIME_RANGE', '指定导出子范围时必须同时提供 fromNs 和 toNs。');
    const window = args.fromNs !== undefined
      ? this.ensureRange(query, args.fromNs, args.toNs, '导出')
      : { fromNs: String(query.result.fromNs ?? query.request.fromNs), toNs: String(query.result.toNs ?? query.request.toNs) };
    async function* pages() {
      let afterCursor: string | undefined;
      for (;;) {
        const raw = await service.readNative('hist.page', {
          queryId, directory: query.directory, ...window, ...(ids ? { variableIds: columns.map(column => column.id) } : {}),
          ...(afterCursor === undefined ? {} : { afterCursor }), limit: 500, sampling,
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
      const result = await exportHistory({
        format, mode, columns, pages: pages(), destination, signal, replaceExisting: args.replaceExisting === true,
      });
      return { status: 'OK', ...result, queryId, sourceIds: query.request.sourceIds ?? [],
        fromNs: window.fromNs ?? query.result.fromNs ?? query.request.fromNs,
        toNs: window.toNs ?? query.result.toNs ?? query.request.toNs,
        variableIds: columns.map(column => column.id), sampling, valueMode: mode, format,
        columnCount: 6 + columns.length * (mode === 'both' ? 3 : 2) };
    }
    const agentReport = operation === 'query.report.agent';
    if (agentReport && (scope.model?.actor.kind !== 'agent' || args.plotImages !== undefined
        || args.plotPng !== undefined || args.plotFigures !== undefined))
      throw new RuntimeFailure('INVALID_REPORT_IMAGES', 'Agent 报告只能引用 Host 已捕获的历史图窗，不能直接提交图片。');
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
    const title = template?.title ?? (typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '遥测历史查询报告');
    const sourceLabel = Array.isArray(query.request.sourceIds) ? query.request.sourceIds.map(String).join('、') : '';
    const reportArgs = {
      destination, replaceExisting: args.replaceExisting === true, columns, pages: pages(), queryId, title, sourceLabel,
      fromNs: window.fromNs, toNs: window.toNs, valueMode: mode as 'raw' | 'engineering' | 'both',
      sampling, template, signal,
    };
    if (agentReport) {
      if (args.figureRequestIds !== undefined && !Array.isArray(args.figureRequestIds))
        throw new RuntimeFailure('INVALID_REPORT_FIGURES', 'figureRequestIds 必须是图形 requestId 列表。');
      const figureRequestIds = (args.figureRequestIds as unknown[] | undefined)?.map(id => cleanString(id, '报告图形 requestId'));
      const capturedFigures: CapturedHistoryReportFigure[] = (figureRequestIds ?? []).map(requestId => {
        const figure = this.capturedFigures.get(requestId);
        if (!figure || figure.scopeId !== scope.id || figure.queryId !== queryId)
          throw new RuntimeFailure('REPORT_FIGURE_NOT_FOUND', `图形引用 ${requestId} 不存在，或不属于当前型号和冻结查询。`);
        if (figure.fromNs !== window.fromNs || figure.toNs !== window.toNs)
          throw new RuntimeFailure('REPORT_FIGURE_RANGE_MISMATCH', `图形引用 ${requestId} 的时间范围与报告不一致。`);
        if (figure.variableIds.some(id => !columns.some(column => column.id === id)))
          throw new RuntimeFailure('REPORT_FIGURE_VARIABLE_MISMATCH', `图形引用 ${requestId} 包含未列入报告的数据变量。`);
        return { requestId: figure.requestId, queryId: figure.queryId, fromNs: figure.fromNs, toNs: figure.toNs,
          variableIds: figure.variableIds.slice(), plotType: figure.plotType as CapturedHistoryReportFigure['plotType'],
          png: figure.png };
      });
      if (capturedFigures.length && template && !template.sections.includes('figures'))
        throw new RuntimeFailure('REPORT_TEMPLATE_EXCLUDES_FIGURES', '所选报告模板未包含绘图章节。');
      const result = await buildAgentHistoryReport({
        ...reportArgs, figureRequestIds, capturedFigures,
      });
      return { status: 'OK', ...result, queryId, fromNs: window.fromNs, toNs: window.toNs,
        variableIds: columns.map(column => column.id), sampling, valueMode: mode, format: 'docx',
        figureRequestIds: figureRequestIds ?? [] };
    }
    return { status: 'OK', ...await buildHistoryReport({ ...reportArgs, plotImages, template }) };
  }

  private async request(operation: string, args: HistoryRecord, scope: Scope, signal: AbortSignal): Promise<HistoryRecord> {
    signal.throwIfAborted();
    if (operation === 'agent.replay.open') return this.waitForReplayCommand('open', args, scope, signal);
    if (operation === 'agent.replay.seek') return this.waitForReplayCommand('seek', args, scope, signal);
    if (operation === 'agent.replay.close') return this.waitForReplayCommand('close', args, scope, signal);
    if (operation === 'query.replay.command.pending') return this.pendingReplayCommandRequest(args, scope, signal);
    if (operation === 'query.replay.command.ack') return this.acknowledgeReplayCommand(args, scope);
    if (operation === 'query.sample') {
      const exactIdentity = args.sampleIdentity !== undefined;
      const targetTime = args.targetNs !== undefined;
      if (exactIdentity === targetTime || (exactIdentity && (!args.sampleIdentity
          || typeof args.sampleIdentity !== 'object' || Array.isArray(args.sampleIdentity)))) {
        throw new RuntimeFailure('INVALID_SAMPLE_SELECTOR', '精确取样需提供 sampleIdentity；邻近取样需提供 targetNs，且两者只能选一个。');
      }
    }
    if (operation.startsWith('report.templates.')) return this.reportTemplates(operation, args, scope.id);
    if (operation === 'query.open_plot') return this.waitForFigure(args, scope, signal);
    if (operation === 'query.figure.pending') return this.pendingFigureRequest(args, scope, signal);
    if (operation === 'query.figure.ack') return this.acknowledgeFigure(args, scope, signal);
    if (operation === 'query.figure.release') {
      if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', '只有历史工作区界面可以释放图形引用。');
      const queryId = cleanString(args.queryId, '查询 ID');
      const requestId = cleanString(args.requestId, '图形显示请求 ID');
      const consumerId = cleanString(args.consumerId, '历史工作区窗口 ID');
      const query = this.readQuery(queryId, scope);
      if (!query.figureReferences.has(requestId)) return { status: 'OK', queryId, requestId, released: false };
      const pending = this.pendingFigures.get(requestId);
      if (pending && pending.claimedBy !== consumerId)
        throw new RuntimeFailure('PLOT_REQUEST_NOT_CLAIMED', '此显示请求由另一个历史工作区窗口领取。');
      if (pending) {
        pending.externalRelease = true;
        pending.reject(new RuntimeFailure('PLOT_REQUEST_RELEASED', '历史工作区已关闭此图形。'));
      }
      return { status: 'OK', queryId, requestId,
        ...await this.releaseFigureReference(queryId, scope.id, requestId, signal) };
    }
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
    if (operation === 'query.export' || operation === 'query.report' || operation === 'query.report.agent') {
      return this.exportResult(operation, args, scope, signal);
    }
    if (!Object.hasOwn(nativeOperations, operation)) throw new RuntimeFailure('METHOD_NOT_FOUND', '未知的历史查询操作。');

    if (operation === 'query.close') {
      const query = this.readQuery(args.queryId, scope);
      if (query.ownerKind === 'agent' && scope.model?.actor.kind === 'ui') {
        return { status: 'OK', queryId: args.queryId, retainedByAgent: !query.ownerReleased,
          retainedByUi: query.figureReferences.size > 0 };
      }
      for (const pending of [...this.pendingFigures.values()])
        if (pending.scopeId === scope.id && pending.queryId === String(args.queryId))
          pending.reject(new RuntimeFailure('QUERY_CLOSED', '等待显示的历史查询已关闭。'));
      if (query.ownerKind === 'agent' && scope.model?.actor.kind === 'agent') {
        const displayedReplay = [...this.replays.values()].find(replay =>
          replay.queryId === args.queryId && replay.scopeId === scope.id && replay.consumerId);
        if (displayedReplay)
          await this.waitForReplayCommand('close', { queryId: args.queryId, replayId: displayedReplay.replayId }, scope, signal);
        this.rejectReplayCommands(String(args.queryId), scope.id,
          new RuntimeFailure('QUERY_CLOSED', 'Agent 已关闭历史查询，未完成的回放请求已取消。'));
        query.ownerReleased = true;
        if (query.figureReferences.size > 0) return { status: 'OK', queryId: args.queryId,
          retainedByUi: true, figureReferences: query.figureReferences.size };
      }
      return this.closeNativeQuery(String(args.queryId), query, scope, signal);
    }

    if (operation === 'query.plot' && scope.model?.actor.kind === 'agent') {
      const query = this.readQuery(args.queryId, scope);
      const { request } = this.figureRequest(args, query);
      return this.readNative(nativeOperations[operation], {
        ...request, summaryOnly: true, directory: query.directory,
      }, { id: scope.id, model: query.model }, signal);
    }

    if (operation === 'query.replay.open') {
      if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', 'Agent 回放必须通过型号历史工作区 UI 启动。');
      const query = this.readQuery(args.queryId, scope);
      const pending = this.pendingReplayCommandForNative(args, scope, 'open');
      const nativeArgs: HistoryRecord = { ...args, queryId: String(args.queryId), directory: query.directory };
      delete nativeArgs.agentRequestId;
      const result = await this.readNative(nativeOperations[operation], {
        ...nativeArgs,
      }, { id: scope.id, model: query.model }, signal);
      if (typeof result.replayId === 'string') {
        if (pending && this.pendingReplayCommands.get(pending.requestId) !== pending) {
          await this.readNative('hist.replay.close', { queryId: query.result.queryId, replayId: result.replayId,
            directory: query.directory }, { id: scope.id, model: query.model }, new AbortController().signal);
          throw new RuntimeFailure('CANCELLED', '回放打开请求已取消。');
        }
        this.replays.set(result.replayId, {
          scopeId: scope.id, queryId: String(args.queryId), replayId: result.replayId,
          directory: query.directory, model: query.model, consumerId: pending?.claimedBy,
        });
      }
      if (pending) pending.nativeResult = result;
      return result;
    }

    if (operation === 'query.replay.seek' || operation === 'query.replay.close') {
      if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', 'Agent 回放必须通过型号历史工作区 UI 定位或退出。');
      const replayId = cleanString(args.replayId, '回放 ID');
      const replay = this.replays.get(replayId);
      if (!replay || replay.scopeId !== scope.id) throw new RuntimeFailure('REPLAY_NOT_FOUND', '回放已关闭或不属于当前型号。');
      if (args.queryId !== undefined && cleanString(args.queryId, '查询 ID') !== replay.queryId)
        throw new RuntimeFailure('REPLAY_QUERY_MISMATCH', '调用中的查询 ID 与回放所属冻结查询不一致。');
      const pending = this.pendingReplayCommandForNative(args, scope, operation === 'query.replay.seek' ? 'seek' : 'close');
      const nativeArgs: HistoryRecord = { ...args, queryId: replay.queryId, replayId, directory: replay.directory };
      delete nativeArgs.agentRequestId;
      const result = await this.readNative(nativeOperations[operation], {
        ...nativeArgs,
      }, { id: scope.id, model: replay.model }, signal);
      if (pending && operation === 'query.replay.seek' && this.pendingReplayCommands.get(pending.requestId) !== pending)
        throw new RuntimeFailure('CANCELLED', '回放定位请求已取消。');
      if (pending) pending.nativeResult = result;
      if (operation === 'query.replay.close' && result.status === 'OK') this.replays.delete(replayId);
      return result;
    }

    let directory: string;
    let modelScope = scope;
    if (operation === 'query.open' || operation === 'variables.list') {
      directory = await this.selectedDirectory(scope);
      if (!directory) throw new RuntimeFailure('RECORDING_DIRECTORY_REQUIRED', '请先选择本地 SQLite 录制目录。');
    } else {
      const query = this.readQuery(args.queryId, scope);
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
        ownerKind: scope.model.actor.kind,
        ...(scope.model.actor.kind === 'agent' ? { ownerAgentSession: this.agentSession(scope) } : {}),
        ownerReleased: false, figureReferences: new Set(),
      });
    }
    return result;
  }
}
