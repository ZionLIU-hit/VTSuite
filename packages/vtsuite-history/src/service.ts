import { frozenCalculations, type CalculationJob } from './report-calculations.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { mkdir, readdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { experimentDataSource, recordingDirectory } from '../../vtsuite-library/src/catalog/recording-directory.js';
import { LibraryScopeResolver, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure, type RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import { parseReportTemplate, type HistoryReportTemplate } from './report-template.js';
import {
  buildAgentHistoryReport, buildHistoryReport, exportHistory, type CapturedHistoryReportFigure,
  HistoryExportFileExistsError, type HistoryExportColumn, type HistoryExportPage,
} from './history-export.js';

export type HistoryRecord = Record<string, unknown>;

function localTimeAtNanosecond(value: string) {
  const ns = BigInt(value);
  const fraction = (ns % 1_000_000_000n + 1_000_000_000n) % 1_000_000_000n;
  const seconds = (ns - fraction) / 1_000_000_000n;
  const instant = new Date(Number(seconds * 1000n));
  const offset = -instant.getTimezoneOffset();
  const clock = new Date(instant.getTime() + offset * 60_000).toISOString().split('.')[0];
  const minutes = Math.abs(offset);
  const zone = (offset >= 0 ? '+' : '-') + String(Math.floor(minutes / 60)).padStart(2, '0')
    + ':' + String(minutes % 60).padStart(2, '0');
  return clock + '.' + String(fraction).padStart(9, '0') + zone;
}

function compactRecordingMetadata(source: HistoryRecord | undefined, sourceId: string): HistoryRecord {
  const summary: HistoryRecord = { sourceId };
  for (const key of ['id', 'recordingId', 'sessionId', 'displayName', 'name', 'minReceiveNs', 'maxReceiveNs',
    'startedNs', 'endedNs', 'upperSequence']) {
    const value = source?.[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') summary[key] = value;
  }
  return summary;
}

interface Scope {
  id: string;
  model?: NativeModelScope;
  agentId?: string;
}
export type TelemetryAgentService = {
  forAgent(method: string, args: Record<string, unknown>, agentId: string | undefined, signal: AbortSignal): Promise<Record<string, unknown>>;
};
export interface HistoryMalformedRecovery {
  watch(input: { agentId: string; modelId: string; sessionId: string; queryId: string }): unknown;
  stopQuery(queryId: string): void;
  dispose(): void;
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
type InvestigationStep =
  | 'query.open' | 'statistics' | 'sample.minimum' | 'packet.minimum' | 'sample.maximum' | 'packet.maximum'
  | 'query.describe' | 'query.page' | 'query.sample' | 'query.packet' | 'query.change' | 'query.plot'
  | 'intervals' | 'open_plot' | 'replay_open' | 'replay_seek' | 'replay_close'
  | 'live_snapshot' | 'report';
interface SavedInvestigation {
  queryId: string;
  scopeId: string;
  modelId: string;
  agentSession?: string;
  agentId?: string;
  sourceId: string;
  sourceMetadata?: HistoryRecord;
  focusVariableId: string;
  variableIds: string[];
  condition?: HistoryRecord;
  minDurationNs: string;
  options: HistoryRecord;
  completed: Set<InvestigationStep>;
  results: Partial<Record<InvestigationStep, HistoryRecord>>;
  failures: Partial<Record<InvestigationStep, { code: string; message: string }>>;
  inFlight: Map<InvestigationStep, Promise<HistoryRecord>>;
  figureRequestId?: string;
  figureVariableIds?: string[];
  figureSignature?: string;
  replayId?: string;
  replayTargetNs?: string;
  reportSignature?: string;
  reportInFlightSignature?: string;
  createdAt: number;
  finished: boolean;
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
  'query.replay.prepare': 'hist.replay.prepare',
  'query.replay.close': 'hist.replay.close',
} as const;
type NativeOperation = keyof typeof nativeOperations;
export const historyAgentOperations = new Set<string>([
  'sources.list', 'variables.list', 'query.open', 'query.page', 'query.packet', 'query.close',
  'query.describe', 'query.sample', 'query.change', 'query.statistics',
  'query.intervals', 'query.plot', 'query.export', 'query.open_plot', 'agent.replay.open',
  'agent.replay.seek', 'agent.replay.close', 'query.report.agent',
  'query.investigate', 'query.finish',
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
  // Only the current UI owns this in-memory snapshot. Query handles never go to disk.
  private readonly windowSessions = new Map<string, { epoch: number; version: number; state?: HistoryRecord }>();
  private readonly replays = new Map<string, SavedReplay>();
  private readonly investigations = new Map<string, SavedInvestigation>();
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

  private telemetry?: TelemetryAgentService;
  private recovery?: HistoryMalformedRecovery;

  constructor(readonly runtime: RuntimeManager, library: ReturnType<typeof createServices>, telemetry?: TelemetryAgentService,
    recovery?: HistoryMalformedRecovery) {
    this.access = new LibraryScopeResolver(library);
    this.telemetry = telemetry;
    this.recovery = recovery;
  }

  setTelemetryAgentService(telemetry: TelemetryAgentService | undefined) { this.telemetry = telemetry; }
  setMalformedRecoveryCoordinator(recovery: HistoryMalformedRecovery | undefined) { this.recovery = recovery; }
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

  private async selectedDirectory(scope: Scope, signal: AbortSignal) {
    const settings = await this.readSourceDirectories();
    const saved = settings[scope.id] ?? '';
    const key = this.agentSession(scope);
    const directory = key && this.agentDirectories.get(key);
    if (directory && (directory === saved || scope.model?.sources.some(source =>
      source.type === 'directory' && isWithinDirectory(directory, source.absolutePath)))) return directory;
    if (key && directory) this.agentDirectories.delete(key);
    // Old clients pinned 数据 explicitly even during automatic discovery. Once
    // its last SQLite file moves to database, don't reopen an empty directory.
    // An explicitly selected folder with remaining recordings stays accessible.
    if (saved && scope.model) {
      const data = experimentDataSource(scope.model.sources, scope.model.rootPath);
      if (data && path.relative(data.absolutePath, saved) === '') {
        if (settings['explicit:' + scope.id] === saved) {
          const root = scope.model.rootPath;
          if (!root || path.relative(path.join(root, '数据'), saved) !== '') return saved;
          const files = await readdir(await sourceRoot(data, signal), { withFileTypes: true });
          if (files.some(file => file.isFile() && /\.sqlite$/i.test(file.name))) return saved;
        }
        return await this.defaultRecordingDirectory(scope, signal) || saved;
      }
    }
    return saved;
  }

  private async defaultRecordingDirectory(scope: Scope, signal: AbortSignal) {
    const source = scope.model && experimentDataSource(scope.model.sources, scope.model.rootPath);
    if (!source) return '';
    try { return await recordingDirectory(source, signal); }
    catch (error) {
      if ((error as { status?: string }).status !== 'SOURCE_MISSING') throw error;
      // Before the first recording, resolve the managed root implicitly. Otherwise the
      // desktop client's fallback request would pin that root as an operator choice.
      const root = scope.model?.rootPath;
      if (root && path.relative(path.join(root, '数据'), source.absolutePath) === '')
        return sourceRoot(source, signal);
      return '';
    }
  }

  private async saveSourceDirectory(scopeId: string, directory: string) {
    const task = this.writeSettings.catch(() => {}).then(async () => {
      const file = await this.readSourceDirectories();
      file[scopeId] = directory;
      file['explicit:' + scopeId] = directory;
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
    this.starting ??= (this.release ? this.runtime.start()
      : this.runtime.acquire('vtsuite-history', ['tm']).then(release => { this.release = release; }))
      .finally(() => { this.starting = undefined; });
    await this.starting;
  }

  async dispose() {
    await this.starting?.catch(() => {});
    this.recovery?.dispose();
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
    this.investigations.clear();
    this.capturedFigures.clear();
    this.pendingReplayCommandWaiters.clear();
    this.replayCommandAcks.clear();
    this.agentDirectories.clear();
    this.queries.clear();
    this.windowSessions.clear();
    const release = this.release;
    this.release = undefined;
    await release?.();
  }

  async forUi(operation: string, args: HistoryRecord, signal: AbortSignal): Promise<HistoryRecord> {
    const model = args.modelId ? await this.access.forModel(args.modelId, signal) : undefined;
    const workstation: NativeModelScope = {
      modelId: 'workstation', sources: [], actor: { kind: 'ui' },
    };
    const id = model ? 'model:' + model.modelId : 'workstation';
    if (operation === 'window.claim' || operation === 'window.publish') {
      const session = this.windowSessions.get(id) ?? { epoch: 0, version: 0 };
      if (operation === 'window.claim') {
        const state = session.state;
        if (state && Array.isArray(state.tabs)) {
          state.tabs = state.tabs.filter(tab => {
            const query = this.queries.get(tab?.queryId);
            return query?.scopeId === id && query.ownerKind === 'ui' && !query.ownerReleased;
          });
        }
        this.windowSessions.set(id, { epoch: ++session.epoch, version: 0 });
        return { status: 'OK', epoch: session.epoch, ...(state ? { state } : {}) };
      }
      if (!session.epoch || args.epoch !== session.epoch || typeof args.version !== 'number'
          || !Number.isSafeInteger(args.version) || args.version <= session.version)
        return { status: 'STALE', message: '历史查询已在其他窗口接管。' };
      const state = args.state as HistoryRecord | undefined;
      if (!state || !Array.isArray(state.tabs) || !Array.isArray(state.templates)
          || JSON.stringify(state).length > 1_048_576)
        return { status: 'INVALID', message: '历史查询会话无效或过大，请减少结果页后重试。' };
      session.state = state;
      session.version = args.version;
      return { status: 'OK' };
    }
    const scope = {id, model:model ?? workstation};
    if (operation === 'query.calculations') {
      const query = this.readQuery(args.queryId, scope);
      const {sourceIds,variableIds,fromNs,toNs} = query.request;
      if (query.ownerKind !== 'ui' || query.ownerReleased || !Array.isArray(sourceIds) || sourceIds.length !== 1 ||
          !Array.isArray(variableIds) || typeof fromNs !== 'string' || typeof toNs !== 'string')
        throw new RuntimeFailure('QUERY_NOT_FOUND','需要本窗口所属型号的单录制冻结查询。');
      const queryId = String(args.queryId), recordingId = String(sourceIds[0]);
      const identity = {status:'OK',queryId,recordingId,fromNs,toNs};
      const columns = new Set(variableIds);
      if (!Array.isArray(args.jobs) || !args.jobs.length || args.jobs.length > 16 ||
          !Array.isArray(args.breaks) || JSON.stringify(args).length > 1_048_576)
        return {...identity,localFallback:true};
      const jobs:CalculationJob[] = args.jobs;
      for (const job of jobs) {
        if (!Array.isArray(job?.columns) || !job.columns.length || job.columns.length > 128 ||
            !Array.isArray(job.criterion?.calculation?.telemetry_ids) || job.criterion.calculation.telemetry_ids.length > 128 ||
            job.columns.some(pair=>!Array.isArray(pair) || typeof pair[0] !== 'string' || !columns.has(pair[1])) ||
            (job.maximumDataAgeMs != null && !Number.isSafeInteger(job.maximumDataAgeMs)))
          return {...identity,localFallback:true};
      }
      const breaks = new Map<string,Set<string>>();
      for (const entry of args.breaks) {
        if (!Array.isArray(entry) || !columns.has(entry[0]) || !Array.isArray(entry[1]))
          throw new RuntimeFailure('INVALID_ARGUMENT','计算曲线断点与冻结查询不符。');
        breaks.set(entry[0],new Set(entry[1]));
      }
      const warnings = new Set<string>();
      const curves = await frozenCalculations(async (op,params)=>{
        const page = await this.request(op,params,scope,signal);
        if (page.status === 'PARTIAL_RESULT') warnings.add('仅返回部分历史数据');
        else if (page.status !== 'OK') throw new RuntimeFailure('HISTORY_PAGE_FAILED',String(page.message || '历史分页失败。'));
        return {...page,status:page.status};
      },queryId,recordingId,{from:BigInt(fromNs),to:BigInt(toNs)},jobs,breaks,warnings,true);
      return curves ? {...identity,curves,warnings:[...warnings]} : {...identity,localFallback:true};
    }
    const result = await this.request(operation, args, scope, signal);
    if (operation === 'query.describe' && this.queries.get(String(args.queryId))?.ownerKind === 'ui')
      return {...result,reportCalculations:true};
    return result;
  }

  async forAgent(operation: string, args: HistoryRecord, agentId: string | undefined, signal: AbortSignal) {
    if (!historyAgentOperations.has(operation)) throw new RuntimeFailure('METHOD_DENIED', '此操作只能由工作区界面执行。');
    const model = await this.access.forAgent(agentId, args.modelId, signal);
    return this.request(operation, args, { id: 'model:' + model.modelId, model, agentId }, signal);
  }

  async getInvestigationRecoveryContext(args: {
    agentId: string;
    modelId: string;
    sessionId: string;
    queryId: string;
    completedSteps: string[];
  }, signal: AbortSignal): Promise<HistoryRecord | undefined> {
    const model = await this.access.forAgent(args.agentId, args.modelId, signal);
    if (model.actor.kind !== 'agent' || model.actor.sessionId !== args.sessionId) return undefined;
    const scopeId = 'model:' + model.modelId;
    const query = this.queries.get(args.queryId);
    if (!query || query.scopeId !== scopeId || query.model.modelId !== model.modelId
        || query.ownerKind !== 'agent' || query.ownerAgentSession !== JSON.stringify([scopeId, args.sessionId])
        || query.ownerReleased) return undefined;

    const stepNames = new Set(args.completedSteps);
    const operationSteps: Record<string, string> = {
      vtsuite_history_open: 'query.open', vtsuite_history_describe: 'query.describe',
      vtsuite_history_page: 'query.page', vtsuite_history_statistics: 'query.statistics',
      vtsuite_history_sample: 'query.sample', vtsuite_history_packet: 'query.packet',
      vtsuite_history_find_change: 'query.change', vtsuite_history_find_intervals: 'query.intervals',
      vtsuite_history_plot: 'query.plot', vtsuite_history_report: 'query.report',
    };
    for (const [tool, step] of Object.entries(operationSteps)) if (stepNames.has(tool)) stepNames.add(step);
    const state = this.investigations.get(args.queryId);
    if (state && state.scopeId !== scopeId) return undefined;
    if (state) for (const step of state.completed) stepNames.add(step);
    const stats = state?.results.statistics?.variables as HistoryRecord[] | undefined;
    const hasExtreme = (kind: 'minimum' | 'maximum') => Boolean(stats?.find(item => item.variableId === state?.focusVariableId)
      && ((stats.find(item => item.variableId === state?.focusVariableId)![kind] as HistoryRecord | null)?.sampleIdentity));
    const needsSample = (kind: 'minimum' | 'maximum') => state?.options.sampleAt === 'both' || state?.options.sampleAt === kind;
    const needsPacket = (kind: 'minimum' | 'maximum') => state?.options.packetAt === 'both' || state?.options.packetAt === kind;
    const extremeStepsComplete = (['minimum', 'maximum'] as const).every(kind => !hasExtreme(kind)
      || (!needsSample(kind) || state?.completed.has(`sample.${kind}` as InvestigationStep))
      && (!needsPacket(kind) || state?.completed.has(`packet.${kind}` as InvestigationStep)));
    const plannedStepsComplete = Boolean(state
      && state.completed.has('query.describe') && state.completed.has('statistics') && extremeStepsComplete
      && (!state.condition || state.completed.has('intervals'))
      && (!state.options.openPlot || state.completed.has('open_plot')
        && (state.options.capturePng === false || Boolean(state.figureRequestId)))
      && (!state.options.startReplay || state.completed.has('replay_open')
        && (!state.replayTargetNs || state.completed.has('replay_seek'))));
    const reportCompleted = Boolean(state?.finished || state?.completed.has('report') || stepNames.has('query.report'));
    const summaryOnly = Boolean(reportCompleted || plannedStepsComplete);
    const readOnly = ['query.describe', 'query.page', 'query.statistics', 'query.sample',
      'query.packet', 'query.change', 'query.intervals', 'query.plot'];
    const remainingSafeSteps = summaryOnly ? [] : readOnly.filter(step => !stepNames.has(step));
    return {
      queryId: args.queryId,
      sourceIds: Array.isArray(query.request.sourceIds) ? query.request.sourceIds : [],
      variableIds: Array.isArray(query.request.variableIds) ? query.request.variableIds : [],
      fromNs: String(query.result.fromNs ?? query.request.fromNs ?? ''),
      toNs: String(query.result.toNs ?? query.request.toNs ?? ''),
      completedSteps: [...stepNames], remainingSafeSteps,
      intervalConditionRequiredFromOriginalRequest: remainingSafeSteps.includes('query.intervals') && !state?.condition,
      readOnlyResumeOperation: !summaryOnly && remainingSafeSteps.length ? 'vtsuite_history_investigate' : null,
      reportCompleted,
      safeToContinue: !summaryOnly && remainingSafeSteps.length > 0, summaryOnly,
    };
  }

  private stepFailure(error: unknown) {
    return error instanceof RuntimeFailure || error instanceof HistoryExportFileExistsError
      ? { code: error.code, message: error.message }
      : { code: 'STEP_FAILED', message: error instanceof Error ? error.message : String(error) };
  }

  private async investigationSource(selector: string, directory: unknown, scope: Scope, signal: AbortSignal) {
    const directories: string[] = [];
    if (directory !== undefined) directories.push(cleanDirectory(directory));
    else {
      const selected = await this.selectedDirectory(scope, signal);
      if (selected) directories.push(selected);
      const database = await this.defaultRecordingDirectory(scope, signal);
      if (database && !directories.some(value => path.relative(value, database) === '')) directories.push(database);
      for (const source of scope.model?.sources ?? []) {
        if (source.type === 'directory' && !directories.some(value => value.toLocaleLowerCase() === source.absolutePath.toLocaleLowerCase()))
          directories.push(source.absolutePath);
      }
    }
    if (!directories.length)
      throw new RuntimeFailure('RECORDING_DIRECTORY_REQUIRED', '请先在当前型号登记一个本地录制目录，或由操作员选择本地目录。');
    const candidates: { source: HistoryRecord; directory: string }[] = [];
    for (const candidateDirectory of directories) {
      signal.throwIfAborted();
      try {
        const result = await this.request('sources.list', {
          directory: candidateDirectory, keyword: selector, limit: 500, offset: 0, cacheDirectory: false,
        }, scope, signal);
        if (result.status !== 'OK')
          throw new RuntimeFailure(String(result.code ?? 'SOURCE_LOOKUP_FAILED'),
            String(result.message ?? '无法列出已授权目录中的录制。'));
        const all = Array.isArray(result.sources) ? result.sources : Array.isArray(result.items) ? result.items : [];
        const rows = all.filter((value): value is HistoryRecord => !!value && typeof value === 'object' && !Array.isArray(value));
        const exact = rows.filter(item => [item.id, item.recordingId, item.sessionId].some(value => value === selector));
        const matchesName = createSearchMatcher(selector);
        const matched = exact.length ? exact : rows.filter(item => matchesName([item.displayName, item.name]));
        for (const source of matched) {
          // A managed database includes pending legacy sessions. The subsequent
          // walk of registered directories may encounter the same file again.
          if (typeof source.databasePath === 'string' && candidates.some(candidate =>
            typeof candidate.source.databasePath === 'string'
            && path.relative(candidate.source.databasePath, source.databasePath as string) === '')) continue;
          candidates.push({ source, directory: result.directory as string ?? candidateDirectory });
        }
        if (exact.length) break;
      } catch (error) {
        if (directory !== undefined || !(error instanceof RuntimeFailure)
            || error.code !== 'RECORDING_DIRECTORY_REQUIRED') throw error;
      }
    }
    if (candidates.length !== 1) {
      throw new RuntimeFailure(candidates.length ? 'SOURCE_AMBIGUOUS' : 'SOURCE_NOT_FOUND',
        candidates.length ? '录制关键词匹配多个已授权目录，请传入唯一 session ID 或明确目录。' : '没有在操作员选择的目录或当前型号登记目录中找到该录制。');
    }
    const { source: selected, directory: resolvedDirectory } = candidates[0]!;
    const sourceId = [selected.recordingId, selected.sessionId, selected.id]
      .find(value => typeof value === 'string' && value.length) as string | undefined;
    if (!sourceId) throw new RuntimeFailure('INVALID_SOURCE', '录制来源缺少稳定的 session ID。');
    return { sourceId, source: selected, directory: resolvedDirectory };
  }

  private intervalCondition(value: unknown) {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new RuntimeFailure('INVALID_CONDITION', 'intervalCondition 必须包含 kind、operator 和 value。');
    const condition = value as HistoryRecord;
    if (!['numeric', 'state'].includes(String(condition.kind))
        || !['lt', 'lte', 'eq', 'gte', 'gt'].includes(String(condition.operator))
        || typeof condition.value !== 'string' || !condition.value.trim())
      throw new RuntimeFailure('INVALID_CONDITION', 'intervalCondition 必须包含有效的 kind、operator 和文字 value。');
    return { kind: condition.kind, operator: condition.operator, value: condition.value.trim() };
  }

  private async runInvestigationStep(state: SavedInvestigation, step: InvestigationStep,
    action: () => Promise<HistoryRecord>): Promise<boolean> {
    if (state.completed.has(step)) return true;
    const pending = state.inFlight.get(step);
    if (pending) {
      try { await pending; } catch { /* The original invocation records its failure below. */ }
      return state.completed.has(step);
    }
    const running = (async () => {
      try {
        const result = await action();
        if (result.status !== undefined && result.status !== 'OK')
          throw new RuntimeFailure(String(result.code ?? result.status), String(result.message ?? `${step} failed.`));
        state.results[step] = result;
        state.completed.add(step);
        delete state.failures[step];
        return result;
      } catch (error) {
        state.failures[step] = this.stepFailure(error);
        return { status: 'ERROR' };
      } finally { state.inFlight.delete(step); }
    })();
    state.inFlight.set(step, running);
    await running;
    return state.completed.has(step);
  }

  private async investigate(args: HistoryRecord, scope: Scope, signal: AbortSignal) {
    if (scope.model?.actor.kind !== 'agent' || !scope.model)
      throw new RuntimeFailure('METHOD_DENIED', '历史调查必须来自已关联型号的 DSH Agent。');
    const validExtremeChoice = (value: unknown): value is 'none' | 'minimum' | 'maximum' | 'both' =>
      value === 'none' || value === 'minimum' || value === 'maximum' || value === 'both';
    if (args.sampleAt !== undefined && !validExtremeChoice(args.sampleAt))
      throw new RuntimeFailure('INVALID_SAMPLE_CHOICE', 'sampleAt 必须为 none、minimum、maximum 或 both。');
    if (args.packetAt !== undefined && !validExtremeChoice(args.packetAt))
      throw new RuntimeFailure('INVALID_PACKET_CHOICE', 'packetAt 必须为 none、minimum、maximum 或 both。');
    if ((args.fromNs === undefined) !== (args.toNs === undefined))
      throw new RuntimeFailure('INVALID_TIME_RANGE', '指定冻结查询子范围时必须同时提供 fromNs 和 toNs。');
    const minDurationNs = args.minDurationNs === undefined ? '0' : cleanString(args.minDurationNs, '区间最短持续时间');
    if (!/^\d+$/.test(minDurationNs) || BigInt(minDurationNs) > 9_223_372_036_854_775_807n)
      throw new RuntimeFailure('INVALID_DURATION', '区间最短持续时间必须为非负 qint64 纳秒。');
    if (args.intervalLimit !== undefined && (!Number.isInteger(args.intervalLimit)
        || Number(args.intervalLimit) < 1 || Number(args.intervalLimit) > 10000))
      throw new RuntimeFailure('INVALID_INTERVAL_LIMIT', 'intervalLimit 必须为 1 到 10000 的整数。');
    let queryId = typeof args.queryId === 'string' && args.queryId.trim() ? args.queryId.trim() : '';
    const sessionKey = this.agentSession(scope);
    let state = queryId ? this.investigations.get(queryId) : undefined;
    let sourceId = '';
    let fromNs = '';
    let toNs = '';
    let variableIds: string[] = [];
    let focusVariableId = '';
    let sourceMetadata: HistoryRecord | undefined;
    if (queryId) {
      const query = this.readQuery(queryId, scope);
      if (query.ownerKind !== 'agent' || query.ownerAgentSession !== sessionKey)
        throw new RuntimeFailure('QUERY_NOT_FOUND', '此冻结查询不属于当前 DSH Agent 会话。');
      if (state && (state.scopeId !== scope.id || state.agentSession !== sessionKey || state.agentId !== scope.agentId))
        throw new RuntimeFailure('QUERY_NOT_FOUND', '调查进度不属于当前 DSH Agent 会话。');
      sourceId = String((query.request.sourceIds as string[] | undefined)?.[0] ?? '');
      sourceMetadata = state?.sourceMetadata ?? compactRecordingMetadata(undefined, sourceId);
      fromNs = String(query.request.fromNs ?? query.result.fromNs ?? '');
      toNs = String(query.request.toNs ?? query.result.toNs ?? '');
      variableIds = Array.isArray(query.request.variableIds) ? (query.request.variableIds as string[]) : [];
      if (typeof args.sourceId === 'string' && args.sourceId !== sourceId)
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '传入的 sourceId 与冻结查询不同。');
      if (typeof args.fromNs === 'string' && args.fromNs !== fromNs || typeof args.toNs === 'string' && args.toNs !== toNs)
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '继续调查不能更改冻结查询时间范围。');
      if (Array.isArray(args.variableIds) && JSON.stringify(args.variableIds) !== JSON.stringify(variableIds))
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '继续调查不能更改冻结查询变量。');
      focusVariableId = state?.focusVariableId ?? String(args.focusVariableId ?? variableIds[0] ?? '');
      if (!variableIds.includes(focusVariableId))
        throw new RuntimeFailure('INVALID_VARIABLES', 'focusVariableId 必须来自此冻结查询。');
      if (!state) {
        const condition = this.intervalCondition(args.intervalCondition);
        state = {
          queryId, scopeId: scope.id, modelId: scope.model.modelId, agentSession: sessionKey, agentId: scope.agentId,
          sourceId, sourceMetadata, focusVariableId, variableIds, ...(condition ? { condition } : {}),
          minDurationNs,
          options: {}, completed: new Set(), results: {}, failures: {}, inFlight: new Map(), createdAt: Date.now(), finished: false,
        };
        this.investigations.set(queryId, state);
      }
      if (!state.sourceMetadata) state.sourceMetadata = sourceMetadata;
      if (typeof args.focusVariableId === 'string' && args.focusVariableId !== state.focusVariableId)
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '继续调查时不能更换 targetVariableId。');
      const continuedCondition = this.intervalCondition(args.intervalCondition);
      if (continuedCondition && state.condition && JSON.stringify(continuedCondition) !== JSON.stringify(state.condition))
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '继续调查时不能更换区间条件。');
      if (continuedCondition && !state.condition) state.condition = continuedCondition;
      if (args.minDurationNs !== undefined && state.minDurationNs !== minDurationNs)
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '继续调查时不能更换区间最短持续时间。');
      const requestedPlot = args.openPlot === true;
      if (requestedPlot && state.figureSignature) {
        const plotVariables = Array.isArray(args.plotVariableIds) ? args.plotVariableIds : [state.focusVariableId];
        const capturePng = args.capturePng === undefined ? state.options.capturePng !== false : args.capturePng !== false;
        const signature = JSON.stringify({ type: args.plotType ?? 'time', variables: plotVariables,
          x: args.xTelemetryId ?? null, y: args.yTelemetryIds ?? null, trajectories: args.trajectories ?? null,
          width: args.pixelWidth ?? 1200, capturePng });
        if (signature !== state.figureSignature)
          throw new RuntimeFailure('INVESTIGATION_MISMATCH', '同一调查的图形设置已冻结；更改图形请显式新建查询。');
      }
      if (args.startReplay === true && state.replayTargetNs && args.replayTargetNs !== undefined
          && String(args.replayTargetNs) !== state.replayTargetNs)
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '同一调查的回放定位点已冻结；请显式新建查询。');
    } else {
      const selector = cleanString(args.sourceId ?? args.recordingKeyword, '录制 session ID 或唯一关键词');
      const resolved = await this.investigationSource(selector, args.directory, scope, signal);
      sourceId = resolved.sourceId;
      sourceMetadata = compactRecordingMetadata(resolved.source, sourceId);
      const minimum = String(resolved.source.minReceiveNs ?? resolved.source.startedNs ?? '');
      const maximum = String(resolved.source.maxReceiveNs ?? resolved.source.endedNs ?? '');
      if (!/^\d+$/.test(minimum) || !/^\d+$/.test(maximum))
        throw new RuntimeFailure('RECORDING_BOUNDS_MISSING', '录制列表缺少可用的纳秒边界。');
      fromNs = args.fromNs === undefined ? minimum : cleanString(args.fromNs, '查询起点');
      toNs = args.toNs === undefined ? (BigInt(maximum) + 1n).toString() : cleanString(args.toNs, '查询排除式终点');
      variableIds = Array.isArray(args.variableIds) ? args.variableIds.map(value => cleanString(value, '查询变量')) : [];
      focusVariableId = typeof args.focusVariableId === 'string' ? args.focusVariableId.trim() : variableIds[0] ?? '';
      if (!variableIds.length && focusVariableId) variableIds = [focusVariableId];
      if (!variableIds.length || !focusVariableId || !variableIds.includes(focusVariableId))
        throw new RuntimeFailure('INVALID_VARIABLES', '请指定 query variables 和其中一个 focusVariableId。');
      const opened = await this.request('query.open', { directory: resolved.directory, sourceIds: [sourceId], variableIds, fromNs, toNs }, scope, signal);
      if (opened.status !== 'OK' || typeof opened.queryId !== 'string')
        throw new RuntimeFailure(String(opened.code ?? 'QUERY_OPEN_FAILED'), String(opened.message ?? '无法冻结 SQLite 查询。'));
      queryId = opened.queryId;
      const condition = this.intervalCondition(args.intervalCondition);
      state = {
        queryId, scopeId: scope.id, modelId: scope.model.modelId, agentSession: sessionKey, agentId: scope.agentId,
        sourceId, sourceMetadata, focusVariableId, variableIds, ...(condition ? { condition } : {}),
        minDurationNs,
        options: {}, completed: new Set(), results: {}, failures: {}, inFlight: new Map(), createdAt: Date.now(), finished: false,
      };
      this.investigations.set(queryId, state);
      state.results['query.open'] = opened;
      state.completed.add('query.open');
    }

    await this.runInvestigationStep(state, 'query.describe', () => this.request('query.describe', { queryId }, scope, signal));
    const rawMode = args.valueMode === 'decoded' ? 'decoded' : 'raw';
    await this.runInvestigationStep(state, 'statistics', () => this.request('query.statistics', {
      queryId, variableIds: [state!.focusVariableId], valueMode: rawMode,
    }, scope, signal));
    const statistics = (state!.results.statistics?.variables as HistoryRecord[] | undefined)
      ?.find(value => value.variableId === state!.focusVariableId);
    const sampleAt = validExtremeChoice(args.sampleAt) ? args.sampleAt
      : validExtremeChoice(state.options.sampleAt) ? state.options.sampleAt : 'none';
    const packetAt = validExtremeChoice(args.packetAt) ? args.packetAt
      : validExtremeChoice(state.options.packetAt) ? state.options.packetAt : 'none';
    state.options.sampleAt = sampleAt;
    state.options.packetAt = packetAt;
    if (statistics) {
      const extrema = ['minimum', 'maximum'] as const;
      for (const kind of extrema) {
        const value = statistics[kind] as HistoryRecord | null | undefined;
        if (!value?.sampleIdentity || typeof value.sampleIdentity !== 'object') continue;
        const identity = value.sampleIdentity as HistoryRecord;
        const suffix = kind === 'minimum' ? 'minimum' : 'maximum';
        const sampleStep = `sample.${suffix}` as InvestigationStep;
        const needsSample = sampleAt === 'both' || sampleAt === kind;
        const needsPacket = packetAt === 'both' || packetAt === kind;
        if (needsSample && !state.completed.has(sampleStep)) {
          const priorKind = kind === 'maximum' ? 'minimum' : 'maximum';
          const priorIdentity = (statistics[priorKind] as HistoryRecord | null | undefined)?.sampleIdentity;
          if (priorIdentity && JSON.stringify(priorIdentity) === JSON.stringify(identity)
              && state.results[`sample.${priorKind}` as InvestigationStep]) {
            state.results[sampleStep] = state.results[`sample.${priorKind}` as InvestigationStep];
            state.completed.add(sampleStep);
          } else {
            await this.runInvestigationStep(state, sampleStep, () => this.request('query.sample', {
              queryId, variableId: state!.focusVariableId, sampleIdentity: identity, valueMode: rawMode,
            }, scope, signal));
          }
        }
        const sampleResult = state.results[sampleStep];
        const packetStep = `packet.${suffix}` as InvestigationStep;
        if (needsPacket && !state.completed.has(packetStep)) {
          const sessionId = String(identity.sessionId ?? identity.recordingId ?? sourceId);
          const sequence = String(identity.sequence ?? '');
          const priorKind = kind === 'maximum' ? 'minimum' : 'maximum';
          const priorIdentity = (statistics[priorKind] as HistoryRecord | null | undefined)?.sampleIdentity;
          if (priorIdentity && JSON.stringify(priorIdentity) === JSON.stringify(identity)
              && state.results[`packet.${priorKind}` as InvestigationStep]) {
            state.results[packetStep] = state.results[`packet.${priorKind}` as InvestigationStep];
            state.completed.add(packetStep);
          } else {
            await this.runInvestigationStep(state, packetStep, () => this.request('query.packet', {
              queryId, sessionId, sequence,
            }, scope, signal));
          }
        }
      }
    }
    if (state.condition) {
      const totalLimit = Number.isInteger(args.intervalLimit) ? Math.max(1, Math.min(10000, Number(args.intervalLimit))) : 2000;
      await this.runInvestigationStep(state, 'intervals', async () => {
        const previous = state!.results.intervals;
        const collected = Array.isArray(previous?.intervals) ? [...previous.intervals as unknown[]] : [];
        let cursor = previous?.hasMore === true ? previous.nextCursor as HistoryRecord | undefined : undefined;
        let hasMore = previous?.hasMore === true;
        while (collected.length < totalLimit && (!previous || hasMore || collected.length === 0)) {
          signal.throwIfAborted();
          const limit = Math.min(200, totalLimit - collected.length);
          const page = await this.request('query.intervals', {
            queryId, variableId: state!.focusVariableId, valueMode: rawMode,
            condition: state!.condition!, minDurationNs: state!.minDurationNs, limit,
            ...(cursor ? { afterCursor: cursor } : {}),
          }, scope, signal);
          if (page.status !== 'OK') throw new RuntimeFailure(String(page.code ?? page.status), String(page.message ?? '区间查询失败。'));
          const rows = Array.isArray(page.intervals) ? page.intervals : [];
          collected.push(...rows);
          hasMore = page.hasMore === true;
          const next = page.nextCursor && typeof page.nextCursor === 'object' ? page.nextCursor as HistoryRecord : undefined;
          if (hasMore && (!next || JSON.stringify(next) === JSON.stringify(cursor)))
            throw new RuntimeFailure('INTERVAL_CURSOR_STALLED', '连续区间分页游标未前进。');
          cursor = next;
          if (!rows.length || !hasMore) break;
        }
        return { status: 'OK', queryId, variableId: state!.focusVariableId, condition: state!.condition,
          intervals: collected, intervalCount: collected.length, hasMore, nextCursor: hasMore ? cursor ?? null : null,
          complete: !hasMore };
      });
      if (state.results.intervals?.hasMore === true) {
        state.completed.delete('intervals');
        state.failures.intervals = { code: 'INTERVAL_MORE_AVAILABLE', message: '仍有更多条件区间；以相同 queryId 重调 vtsuite_history_investigate 可继续分页。' };
      }
    }
    const readOnlyOnly = args.readOnlyOnly === true;
    const openPlot = !readOnlyOnly && (args.openPlot === true || state.options.openPlot === true);
    const startReplay = !readOnlyOnly && (args.startReplay === true || state.options.startReplay === true);
    const capturePng = args.capturePng === undefined ? state.options.capturePng !== false : args.capturePng !== false;
    state.options.openPlot = openPlot;
    state.options.startReplay = startReplay;
    state.options.capturePng = capturePng;
    if (openPlot) {
      const plotVariableIds = Array.isArray(args.plotVariableIds)
        ? args.plotVariableIds.map(value => cleanString(value, '绘图变量'))
        : [state.focusVariableId];
      const plotType = typeof args.plotType === 'string' ? args.plotType : 'time';
      const signature = JSON.stringify({ type: plotType, variables: plotVariableIds,
        x: args.xTelemetryId ?? null, y: args.yTelemetryIds ?? null, trajectories: args.trajectories ?? null,
        width: args.pixelWidth ?? 1200, capturePng });
      if (state.figureSignature && state.figureSignature !== signature)
        throw new RuntimeFailure('INVESTIGATION_MISMATCH', '同一调查图形配置已冻结。请显式新建查询后再更换图形。');
      state.figureSignature = signature;
      state.figureVariableIds = plotVariableIds;
      state.options.plotType = plotType;
      if (!state.completed.has('open_plot')) {
        const plotArgs: HistoryRecord = {
          queryId, plotType, variableIds: plotVariableIds,
          capturePng, pixelWidth: Number.isInteger(args.pixelWidth) ? args.pixelWidth : 1200,
          ...(typeof args.xTelemetryId === 'string' ? { xTelemetryId: args.xTelemetryId } : {}),
          ...(Array.isArray(args.yTelemetryIds) ? { yTelemetryIds: args.yTelemetryIds } : {}),
          ...(Array.isArray(args.trajectories) ? { trajectories: args.trajectories } : {}),
          ...(typeof args.toleranceNs === 'string' ? { toleranceNs: args.toleranceNs } : {}),
        };
        await this.runInvestigationStep(state, 'open_plot', () => this.request('query.open_plot', plotArgs, scope, signal));
        if (state.results.open_plot?.capturedFigure === true && typeof state.results.open_plot.requestId === 'string')
          state.figureRequestId = String(state.results.open_plot.requestId);
      }
    }
    if (startReplay) {
      const intervals = state.results.intervals?.intervals as HistoryRecord[] | undefined;
      const minimum = statistics?.minimum as HistoryRecord | undefined;
      const intervalWasRequested = Boolean(state.condition);
      const intervalsComplete = state.completed.has('intervals');
      const inferredTarget = intervalWasRequested
        ? intervals?.[0]?.startSampleIdentity && (intervals[0]!.startSampleIdentity as HistoryRecord).timeNs
        : minimum?.sampleIdentity && (minimum.sampleIdentity as HistoryRecord).timeNs;
      const targetNs = args.replayTargetNs === undefined ? String(inferredTarget ?? '') : cleanString(args.replayTargetNs, '回放定位时间');
      if (!targetNs && args.replayTargetNs === undefined) {
        const code = intervalWasRequested && intervalsComplete ? 'NO_MATCHING_INTERVAL' : 'REPLAY_TARGET_UNAVAILABLE';
        const message = code === 'NO_MATCHING_INTERVAL'
          ? '没有匹配的条件区间；查询已保留，可传 replayTargetNs 指定其他样本。'
          : '尚无可定位的区间边界或已查样本；查询已保留，可在同一 queryId 重试。';
        state.failures.replay_seek = { code, message };
      } else {
        if (targetNs) state.replayTargetNs = targetNs;
        if (!state.completed.has('replay_open')) {
          await this.runInvestigationStep(state, 'replay_open', () => this.request('agent.replay.open', { queryId }, scope, signal));
          if (typeof state.results.replay_open?.replayId === 'string')
            state.replayId = String(state.results.replay_open.replayId);
        }
        if (state.replayId && targetNs && !state.completed.has('replay_seek')) {
          const seekArgs: HistoryRecord = { queryId, replayId: state.replayId, targetNs, mode: 'jump' };
          await this.runInvestigationStep(state, 'replay_seek', () => this.request('agent.replay.seek', seekArgs, scope, signal));
        }
      }
    }

    const errors = Object.entries(state.failures).map(([step, failure]) => ({ step, ...failure }));
    const extremes = (['minimum', 'maximum'] as const).map(kind => {
      const raw = statistics?.[kind] as HistoryRecord | null | undefined;
      if (!raw || typeof raw !== 'object') return { kind, value: null, sampleIdentity: null,
        ...(sampleAt === 'both' || sampleAt === kind ? { sample: null } : {}),
        ...(packetAt === 'both' || packetAt === kind ? { packetHex: null, packetByteCount: null } : {}) };
      const sampleStep = `sample.${kind}` as InvestigationStep;
      const packetStep = `packet.${kind}` as InvestigationStep;
      const sample = state!.results[sampleStep]?.sample as HistoryRecord | undefined;
      const packet = state!.results[packetStep]?.packet as HistoryRecord | undefined;
      return { kind, value: raw.value ?? null, sampleIdentity: raw.sampleIdentity ?? null,
        ...(sampleAt === 'both' || sampleAt === kind ? { sample: sample ?? null } : {}),
        ...(packetAt === 'both' || packetAt === kind ? { packetHex: packet?.datagram_hex ?? null, packetByteCount: packet?.byteCount ?? null } : {}) };
    });
    const compactStatistics = statistics ? {
      variableId: state.focusVariableId,
      sampleCount: statistics.sampleCount, validCount: statistics.validCount, invalidCount: statistics.invalidCount,
      numericCount: statistics.numericCount, mean: statistics.mean,
      minimum: (statistics.minimum as HistoryRecord | null)?.value ?? null,
      maximum: (statistics.maximum as HistoryRecord | null)?.value ?? null,
    } : null;
    const labelTimes = new Set([fromNs, toNs]);
    for (const end of ['minimum', 'maximum']) {
      const identity = (statistics?.[end] as HistoryRecord | undefined)?.sampleIdentity as HistoryRecord | undefined;
      if (typeof identity?.timeNs === 'string') labelTimes.add(identity.timeNs);
    }
    const firstInterval = (state.results.intervals?.intervals as HistoryRecord[] | undefined)?.[0];
    for (const value of [firstInterval?.startNs, firstInterval?.endNs, state.results.replay_seek?.currentNs])
      if (typeof value === 'string') labelTimes.add(value);
    return {
      status: errors.length ? 'PARTIAL' : 'OK', queryId, sourceId, fromNs, toNs, variableIds,
      recording: state.sourceMetadata ?? compactRecordingMetadata(undefined, sourceId),
      frozenQuery: state.results['query.describe'] ?? null,
      localTimesByNs: Object.fromEntries([...labelTimes].map(ns => [ns, localTimeAtNanosecond(ns)])),
      focusVariableId: state.focusVariableId,
      statistics: compactStatistics, extremes,
      intervals: state.results.intervals?.intervals ?? [],
      intervalCount: Array.isArray(state.results.intervals?.intervals)
        ? (state.results.intervals!.intervals as unknown[]).length : 0,
      intervalsHaveMore: state.results.intervals?.hasMore === true,
      nextIntervalCursor: state.results.intervals?.hasMore === true ? state.results.intervals.nextCursor ?? null : null,
      plot: state.results.open_plot ? { status: 'OK', requestId: state.figureRequestId,
        plotType: state.options.plotType, variableIds: state.figureVariableIds } : state.failures.open_plot ? { status: 'ERROR', ...state.failures.open_plot } : null,
      replay: state.replayId ? { replayId: state.replayId,
        open: state.completed.has('replay_open'), positioned: state.completed.has('replay_seek'),
        currentNs: state.results.replay_seek?.currentNs ?? state.results.replay_seek?.timeNs ?? state.results.replay_open?.currentNs ?? state.results.replay_open?.timeNs ?? null } : null,
      completedSteps: [...state.completed], errors,
    };
  }

  private async finishInvestigation(args: HistoryRecord, scope: Scope, signal: AbortSignal) {
    const queryId = cleanString(args.queryId, '查询 ID');
    const query = this.readQuery(queryId, scope);
    const state = this.investigations.get(queryId);
    const sessionKey = this.agentSession(scope);
    if (scope.model?.actor.kind !== 'agent' || query.ownerKind !== 'agent' || query.ownerAgentSession !== sessionKey)
      throw new RuntimeFailure('QUERY_NOT_FOUND', '此冻结查询不属于当前 DSH Agent 会话。');
    if (state && (state.scopeId !== scope.id || state.agentSession !== sessionKey || state.agentId !== scope.agentId))
      throw new RuntimeFailure('QUERY_NOT_FOUND', '调查进度不属于当前 DSH Agent 会话。');
    let replay = state?.replayId ? this.replays.get(state.replayId) : undefined;
    if (!replay) {
      const found = [...this.replays.values()].filter(value => value.queryId === queryId && value.scopeId === scope.id);
      if (found.length === 1) replay = found[0];
    }
    const requiresLiveRestoration = Boolean(replay || state?.replayId || state?.completed.has('replay_open'));
    let replayClosed: HistoryRecord = { status: 'OK', queryId, replayClosed: false };
    if (replay && !state?.completed.has('replay_close')) {
      if (state) {
        await this.runInvestigationStep(state, 'replay_close', () => this.request('agent.replay.close', { queryId, replayId: replay!.replayId }, scope, signal));
        replayClosed = state.results.replay_close ?? { status: 'ERROR', ...(state.failures.replay_close ?? {}) };
      } else replayClosed = await this.request('agent.replay.close', { queryId, replayId: replay.replayId }, scope, signal);
    } else if (state?.results.replay_close) replayClosed = state.results.replay_close;
    else if (requiresLiveRestoration) replayClosed = { status: 'ERROR', code: 'REPLAY_NOT_FOUND', message: '调查记录的回放未在当前型号中找到，无法确认退出状态。' };

    const columns = Array.isArray(query.result.columns) ? query.result.columns as HistoryRecord[] : [];
    const variableIds = Array.isArray(args.liveVariableIds)
      ? args.liveVariableIds.map(value => cleanString(value, '实时验证变量'))
      : state ? [state.focusVariableId] : Array.isArray(args.variableIds)
        ? args.variableIds.map(value => cleanString(value, '实时验证变量')) : [];
    let live: HistoryRecord | null = null;
    let liveError: { code: string; message: string } | null = null;
    if (this.telemetry && scope.agentId && state) {
      try {
        const snapshot = await this.telemetry.forAgent('tm.live.snapshot', { modelId: query.model.modelId, variableIds }, state.agentId, signal);
        if (snapshot.status !== 'OK') throw new RuntimeFailure(String(snapshot.code ?? snapshot.status), String(snapshot.message ?? '无法确认退出后的实时值。'));
        live = snapshot;
        state.results.live_snapshot = snapshot;
        state.completed.add('live_snapshot');
        delete state.failures.live_snapshot;
      } catch (error) {
        liveError = this.stepFailure(error);
        state.failures.live_snapshot = liveError;
      }
    } else if (this.telemetry && scope.agentId) {
      try {
        const snapshot = await this.telemetry.forAgent('tm.live.snapshot', { modelId: query.model.modelId, variableIds }, scope.agentId, signal);
        if (snapshot.status === 'OK') live = snapshot;
        else liveError = this.stepFailure(new RuntimeFailure(String(snapshot.code ?? snapshot.status), String(snapshot.message ?? '无法确认退出后的实时值。')));
      } catch (error) { liveError = this.stepFailure(error); }
    } else {
      liveError = { code: 'TELEMETRY_UNAVAILABLE', message: '实时遥测快照服务当前不可用。' };
    }

    if (state?.options.openPlot && state.options.capturePng !== false && !state.figureRequestId
        && !state.completed.has('report')) {
      const failure = { code: 'REPORT_FIGURE_NOT_CAPTURED',
        message: '图窗未返回成功捕获的 PNG，因此未生成用户要求的带图报告。可在同一 queryId 重试图窗后 finish。' };
      state.failures.report = failure;
      const liveRestored = replayClosed.status === 'OK' && replayClosed.liveRestored === true && live?.status === 'OK';
      return { status: 'PARTIAL', queryId, replay: replayClosed, live: live ?? null, liveRestored,
        ...(liveError ? { liveError } : {}), report: null, errors: [failure] };
    }

    const figureRequestId = typeof args.figureRequestId === 'string' ? cleanString(args.figureRequestId, '图形 requestId')
      : state?.figureRequestId;
    if (state?.figureRequestId && figureRequestId && state.figureRequestId !== figureRequestId)
      throw new RuntimeFailure('INVESTIGATION_MISMATCH', 'DOCX 图形必须引用本次同一 queryId 已成功显示并捕获的图。');
    const reportVariables = Array.isArray(args.variableIds) ? args.variableIds.map(value => cleanString(value, '报告变量'))
      : state?.figureVariableIds ?? (state ? [state.focusVariableId] : columns.map(column => String(column.id)));
    const reportArgs: HistoryRecord = {
      queryId,
      filename: typeof args.filename === 'string' ? args.filename : `历史查询-${queryId.slice(0, 8)}.docx`,
      title: typeof args.title === 'string' ? args.title : '遥测历史查询报告',
      variableIds: reportVariables,
      valueMode: args.valueMode === 'raw' || args.valueMode === 'engineering' ? args.valueMode : 'both',
      ...(figureRequestId ? { figureRequestIds: [figureRequestId] } : {}),
      ...(typeof args.fromNs === 'string' ? { fromNs: args.fromNs } : {}),
      ...(typeof args.toNs === 'string' ? { toNs: args.toNs } : {}),
      ...(typeof args.templateId === 'string' ? { templateId: args.templateId } : {}),
    };
    const reportSignature = JSON.stringify(reportArgs);
    if (state?.reportSignature && state.reportSignature !== reportSignature)
      throw new RuntimeFailure('REPORT_ALREADY_CREATED', '同一冻结查询的报告已按其他设置生成；请继续使用原报告回执或调用报告工具创建不同名称。');

    let report: HistoryRecord;
    let reportReused = false;
    if (state?.completed.has('report') && state.results.report) { report = state.results.report; reportReused = true; }
    else {
      if (state?.reportInFlightSignature && state.reportInFlightSignature !== reportSignature)
        throw new RuntimeFailure('REPORT_IN_PROGRESS', '同一冻结查询的另一个报告请求正在处理；请等待其结果后再选择文件名。');
      if (state) state.reportInFlightSignature = reportSignature;
      try {
        if (state) {
          await this.runInvestigationStep(state, 'report', () => this.request('query.report.agent', reportArgs, scope, signal));
          report = state.results.report ?? { status: 'ERROR', ...(state.failures.report ?? {}) };
        } else report = await this.request('query.report.agent', reportArgs, scope, signal);
      } finally {
        if (state?.reportInFlightSignature === reportSignature) delete state.reportInFlightSignature;
      }
      if (state && report.status === 'OK') state.reportSignature = reportSignature;
    }
    const replayCloseOk = replayClosed.status === 'OK';
    const liveRestored = replayClosed.status === 'OK' && replayClosed.liveRestored === true && live?.status === 'OK';
    const liveRequirementSatisfied = (!requiresLiveRestoration || liveRestored) && (!args.liveVariableIds || live?.status === 'OK');
    if (state) state.finished = report.status === 'OK' && replayCloseOk && liveRequirementSatisfied;
    return { status: report.status === 'OK' && replayCloseOk && liveRequirementSatisfied ? 'OK' : 'PARTIAL', queryId,
      replay: replayClosed, live: live ?? null, liveRestored, ...(liveError ? { liveError } : {}),
      report, reportReused };
  }

  // Only a report of the active recording needs a barrier. Never wait on the receive thread.
  private async waitForReport(args: HistoryRecord, directory: string, model: NativeModelScope, signal: AbortSignal) {
    if (!Array.isArray(args.sourceIds) || args.sourceIds.length !== 1) return;
    const expected = path.resolve(directory, String(args.sourceIds[0]) + '.sqlite');
    const read = async () => {
      const response = await this.runtime.call('tm.recording.status', {modelId:model.modelId,scope:model},signal,5000);
      const recording = response.recording as HistoryRecord | undefined;
      return recording?.active && typeof recording.path === 'string' && !path.relative(expected,recording.path)
        ? recording as {raw:Record<string,string>;typed:Record<string,string>} : undefined;
    };
    try {
      await this.initialize();
      let status = await read();
      if (!status) return;
      // Give the requested post-roll time to arrive. Larger offsets are clipped and labelled by the plot.
      const waitMs = Math.min(15000,Number(BigInt(String(args.toNs)) / 1000000n) - Date.now() + 100);
      if (waitMs > 0) {
        await delay(waitMs,undefined,{signal});
        status = await read();
        if (!status) return;
      }
      const cutoff = BigInt(status.raw.accepted);
      const deadline = Date.now() + 4000;
      while (BigInt(status.raw.committed) < cutoff || BigInt(status.typed.finalized_upper) < cutoff) {
        if (Date.now() >= deadline) return '记录仍在写入，本图可能缺少末尾数据，请稍后重新导出。';
        await delay(150,undefined,{signal});
        status = await read();
        if (!status) return;
      }
      if (BigInt(status.typed.coverage_upper) < cutoff || Number(status.raw.rejected) || Number(status.typed.rejected_packets))
        return '本次录制存在未覆盖或拒收的报文，请核对图中数据。';
    } catch {
      signal.throwIfAborted();
      return '无法确认记录已写完，请核对图中末尾数据。';
    }
  }

  private async readNative(method: string, args: HistoryRecord, scope: Scope, signal: AbortSignal) {
    signal.throwIfAborted();
    await this.initialize();
    const model = scope.model;
    if (!model) throw new RuntimeFailure('MODEL_REQUIRED', '请先选择型号工作区。');
    return this.runtime.call('tm.history.' + method.slice('hist.'.length), {
      ...args, modelId: model.modelId, scope: model,
    }, signal, method === 'hist.replay.prepare' ? 600_000 : 120_000);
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
      const modes = new Map(Object.entries((request.valueModes as HistoryRecord | undefined) ?? {}));
      request.xValueMode = args.xValueMode === 'raw' || args.xValueMode === 'decoded'
        ? args.xValueMode : modes.get(xTelemetryId) ?? valueMode;
      request.yValueMode = args.yValueMode === 'raw' || args.yValueMode === 'decoded' ? args.yValueMode : valueMode;
      // X has a dedicated mode. The shared Y mode only fills gaps in the per-series map.
      for (const id of yTelemetryIds) if (!modes.has(id)) modes.set(id, request.yValueMode);
      if (!yTelemetryIds.includes(xTelemetryId)) modes.set(xTelemetryId, request.xValueMode);
      request.valueModes = Object.fromEntries(modes);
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
      const message = typeof args.message === 'string' ? args.message : '型号 UI 未完成回放操作。';
      const closed = pending.command === 'close' && pending.nativeResult?.status === 'OK';
      pending.reject(new RuntimeFailure('REPLAY_UI_FAILED',
        closed ? `${message} 当前回放已关闭，请核对实时表；无需再次关闭回放。` : message,
        { queryId: pending.queryId, nativeClosed: closed, uiConfirmed: false }));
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
      this.investigations.delete(queryId);
      this.recovery?.stopQuery(queryId);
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
    this.investigations.delete(queryId);
    this.recovery?.stopQuery(queryId);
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
      let result: Awaited<ReturnType<typeof exportHistory>>;
      try {
        result = await exportHistory({
          format, mode, columns, pages: pages(), destination, signal, replaceExisting: args.replaceExisting === true,
        });
      } catch (error) {
        if (error instanceof HistoryExportFileExistsError && scope.model?.actor.kind === 'agent')
          throw new HistoryExportFileExistsError(destination, 'agent');
        throw error;
      }
      return { status: 'OK', ...result, queryId, sourceIds: query.request.sourceIds ?? [],
        fromNs: window.fromNs ?? query.result.fromNs ?? query.request.fromNs,
        toNs: window.toNs ?? query.result.toNs ?? query.request.toNs,
        variableIds: columns.map(column => column.id), sampling, valueMode: mode, format,
        columnCount: format==='xlsx' ? 1 + columns.length * (mode==='both' ? 2 : 1)
          : 6 + columns.length * (mode==='both' ? 3 : 2) };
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
      let result: Awaited<ReturnType<typeof buildAgentHistoryReport>>;
      try { result = await buildAgentHistoryReport({ ...reportArgs, figureRequestIds, capturedFigures }); }
      catch (error) {
        if (error instanceof HistoryExportFileExistsError)
          throw new HistoryExportFileExistsError(destination, 'agent');
        throw error;
      }
      return { status: 'OK', ...result, queryId, fromNs: window.fromNs, toNs: window.toNs,
        variableIds: columns.map(column => column.id), sampling, valueMode: mode, format: 'docx',
        figureRequestIds: figureRequestIds ?? [] };
    }
    return { status: 'OK', ...await buildHistoryReport({ ...reportArgs, plotImages, template }) };
  }

  private async request(operation: string, args: HistoryRecord, scope: Scope, signal: AbortSignal): Promise<HistoryRecord> {
    signal.throwIfAborted();
    if (operation === 'query.investigate') return this.investigate(args, scope, signal);
    if (operation === 'query.finish') return this.finishInvestigation(args, scope, signal);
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
      let directory = args.directory === undefined ? await this.selectedDirectory(scope, signal) : cleanDirectory(args.directory);
      if (!directory && scope.model?.actor.kind === 'agent' && typeof args.keyword === 'string' && args.keyword.trim()) {
        // Each inner lookup has an explicit, model-authorized directory.
        directory = (await this.investigationSource(args.keyword.trim(), undefined, scope, signal)).directory;
        const session = this.agentSession(scope);
        if (session) this.agentDirectories.set(session, directory);
      }
      if (!directory && args.directory === undefined) directory = await this.defaultRecordingDirectory(scope, signal);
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
      const nativeArgs: HistoryRecord = { ...args, directory };
      delete nativeArgs.cacheDirectory;
      const result = await this.readNative('hist.sources', nativeArgs, scope, signal);
      const session = this.agentSession(scope);
      if (session && args.directory !== undefined && args.cacheDirectory !== false) this.agentDirectories.set(session, directory);
      if (args.directory !== undefined && args.cacheDirectory !== false && scope.model?.actor.kind !== 'agent' && result.status === 'OK')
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
        this.recovery?.stopQuery(String(args.queryId));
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

    if (operation === 'query.replay.seek' || operation === 'query.replay.prepare' || operation === 'query.replay.close') {
      if (scope.model?.actor.kind !== 'ui') throw new RuntimeFailure('METHOD_DENIED', 'Agent 回放必须通过型号历史工作区 UI 定位或退出。');
      const replayId = cleanString(args.replayId, '回放 ID');
      const replay = this.replays.get(replayId);
      if (!replay || replay.scopeId !== scope.id) throw new RuntimeFailure('REPLAY_NOT_FOUND', '回放已关闭或不属于当前型号。');
      if (args.queryId !== undefined && cleanString(args.queryId, '查询 ID') !== replay.queryId)
        throw new RuntimeFailure('REPLAY_QUERY_MISMATCH', '调用中的查询 ID 与回放所属冻结查询不一致。');
      const pending = operation === 'query.replay.prepare' ? undefined
        : this.pendingReplayCommandForNative(args, scope, operation === 'query.replay.seek' ? 'seek' : 'close');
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
    if ((operation === 'query.open' || (operation === 'variables.list' && scope.model?.actor.kind === 'ui'))
        && args.directory !== undefined) {
      directory = cleanDirectory(args.directory);
      if (scope.model?.actor.kind === 'agent') {
        const savedDirectory = await this.sourceDirectory(scope.id);
        const sameAsOperatorChoice = savedDirectory
          && path.resolve(savedDirectory).toLowerCase() === path.resolve(directory).toLowerCase();
        const registered = scope.model.sources.some(source => source.type === 'directory'
          && isWithinDirectory(directory, source.absolutePath));
        if (!sameAsOperatorChoice && !registered)
          throw new RuntimeFailure('MODEL_SCOPE_DENIED', 'Agent 只能读取操作员已选择的目录或当前型号登记目录。');
      }
    } else if (operation === 'query.open' || operation === 'variables.list') {
      directory = await this.selectedDirectory(scope, signal);
      const requestedRecordingId = typeof (args.recordingId ?? args.sourceId) === 'string'
        ? String(args.recordingId ?? args.sourceId).trim() : '';
      if (!directory && operation === 'variables.list' && requestedRecordingId && scope.model?.actor.kind === 'agent') {
        const sourceId = cleanString(requestedRecordingId, '录制来源 ID');
        directory = (await this.investigationSource(sourceId, undefined, scope, signal)).directory;
      }
      if (!directory) directory = await this.defaultRecordingDirectory(scope, signal);
      if (!directory && (operation === 'query.open' || requestedRecordingId))
        throw new RuntimeFailure('RECORDING_DIRECTORY_REQUIRED', '请先选择本地 SQLite 录制目录。');
    } else {
      const query = this.readQuery(args.queryId, scope);
      directory = query.directory;
      modelScope = { id: scope.id, model: query.model };
    }

    const nativeArgs: HistoryRecord = { ...args, directory };
    if (operation === 'variables.list') {
      const recordingId = args.recordingId ?? args.sourceId;
      nativeArgs.recordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
      delete nativeArgs.sourceId;
    }
    const reportWarning = operation === 'query.open' && args.useRecordingProtocol === true && scope.model?.actor.kind === 'ui'
      ? await this.waitForReport(args,directory,scope.model,signal) : undefined;
    const result = await this.readNative(nativeOperations[operation as NativeOperation], nativeArgs, modelScope, signal);
    if (reportWarning) result.reportWarning = reportWarning;
    if (operation === 'query.open' && typeof result.queryId === 'string') {
      if (!scope.model) throw new RuntimeFailure('MODEL_REQUIRED', '请先选择型号工作区或本地录制目录。');
      this.queries.set(result.queryId, {
        scopeId: scope.id, directory, model: scope.model, result, request: { ...args, directory },
        ownerKind: scope.model.actor.kind,
        ...(scope.model.actor.kind === 'agent' ? { ownerAgentSession: this.agentSession(scope) } : {}),
        ownerReleased: false, figureReferences: new Set(),
      });
      if (scope.model.actor.kind === 'agent' && scope.model.actor.sessionId && scope.agentId && this.recovery) {
        try {
          this.recovery.watch({ agentId: scope.agentId, modelId: scope.model.modelId,
            sessionId: scope.model.actor.sessionId, queryId: result.queryId });
        } catch { /* Recovery is best-effort; opening the read-only query still succeeds. */ }
      }
    }
    return result;
  }
}
