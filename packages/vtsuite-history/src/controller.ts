import type { HistoryCommandMarker } from './history-command-markers.js';
import { findEventRecording, historySelection, type EventSelection } from './event-selection.js';
import { resolveColumn, type Request, type Column } from './recorded-column.js';
import { nsToLocalInput } from '../../vtsuite-telemetry-ui/src/plot-clock.js';
export { nsToLocalInput, formatReceiveTime } from '../../vtsuite-telemetry-ui/src/plot-clock.js';
import type { HistoryCall, HistoryResult } from './remote.js';
import type { RawColumn } from './history-raw.js';
import type { HistoryFigure } from './history-figures.js';

export type Json = Record<string, any>;
export type HistoryValueMode = 'raw' | 'engineering' | 'both';
export type HistorySampling = 'raw' | 'second';
export const MAX_HISTORY_VARIABLES = 100;
function pendingLimitMessage(count: number) {
  return count > MAX_HISTORY_VARIABLES
    ? `待加入变量共 ${count} 项，查询上限为 ${MAX_HISTORY_VARIABLES} 项。未处理项会保留在待确认列表。` : '';
}
export interface HistoryTemplateReference { id: string; name?: string; unit?: string }
export function queryTemplateDocument(variables: HistoryVariable[], valueMode: HistoryValueMode, sampling: HistorySampling): Json {
  return {
    type: 'history_query',
    telemetry_ids: [...new Set(variables.map(variable => variable.telemetryId ?? variable.id))],
    value_mode: valueMode === 'engineering' ? 'decoded' : valueMode,
    time_basis: 'receive',
    sampling,
    // VTM ignores this optional extension. It preserves VTSuite's full
    // identities when equal telemetry IDs come from different sources.
    vtsuite_variables: variables.map(({ id, telemetryId, recordingId, name, unit, group, sourceId, referenceSourceId, packetId, packetName, sourceName }) =>
      ({ id, telemetryId, recordingId, name, unit, group, sourceId, referenceSourceId, packetId, packetName, sourceName })),
  };
}
export function monitoringTemplateReferences(template: Json): HistoryTemplateReference[] {
  const references = new Map<string, HistoryTemplateReference>();
  const addCriterion = (criterion: Json) => {
    const ids: string[] = criterion.calculation?.telemetry_ids
      ?? (criterion.telemetry_id ? [String(criterion.telemetry_id)] : []);
    for (const id of ids) {
      if (!id || references.has(id)) continue;
      references.set(id, { id,
        name: ids.length === 1 ? String(criterion.telemetry_name ?? '') : '',
        unit: ids.length === 1 && criterion.telemetry_unit ? String(criterion.telemetry_unit) : undefined });
    }
  };
  for (const group of template.profile?.groups ?? []) for (const rule of group.rules ?? []) {
    const interval = rule.judgement_interval ?? {};
    for (const criterion of [
      ...(interval.start?.criteria ?? []), ...(interval.end?.criteria ?? []), ...(rule.assertion?.criteria ?? []),
    ]) addCriterion(criterion);
  }
  return [...references.values()];
}

export interface HistoryVariable {
  id: string;
  telemetryId?: string;
  recordingId?: string;
  name: string;
  unit?: string;
  group?: string;
  sourceId: string;
  referenceSourceId?: string;
  packetId?: string;
  packetName?: string;
  sourceName?: string;
  [key: string]: any;
}

export interface HistoryColumn extends RawColumn {
  id: string;
  name: string;
  unit?: string;
  [key: string]: any;
}

export interface HistoryRow {
  rowId?: string;
  timeNs: string;
  source?: string;
  channel?: string;
  session?: string;
  recordingId?: string;
  sessionId?: string;
  sequence?: string;
  frame?: number;
  frameId?: string;
  timeSegment?: string;
  values: Record<string, Json | undefined>;
}

export interface HistoryQueryTab {
  eventVariables?: HistoryVariable[];
  queryVariables?: HistoryVariable[];
  querySourceIds?: string[];
  eventMarkers?: string[];
  commandMarkers?: HistoryCommandMarker[];
  historyPane?: 'left' | 'right' | 'float-left' | 'float-right';
  /** Local UI identity. Several figures may borrow the same frozen native query. */
  localTabId?: string;
  borrowedFigure?: { requestId: string; consumerId: string };
  useRequestedPlotWindow?: boolean;
  figure?: HistoryFigure;
  queryId: string;
  title: string;
  sourceIds: string[];
  fromNs: string;
  toNs: string;
  columns: HistoryColumn[];
  rows: HistoryRow[];
  pages: HistoryRow[][];
  pageIndex: number;
  pageSize: number;
  nextCursor?: string;
  hasMore: boolean;
  totalRows?: string;
  warnings: string[];
  diagnostics: Json[];
  valueMode: HistoryValueMode;
  sampling: HistorySampling;
  plotType: 'time' | 'step' | 'xy' | 'xyz';
  view: 'table' | 'plot' | 'diagnostics';
  plotSeries?: Json[];
  plotFromNs?: string;
  plotToNs?: string;
  activePlotPanel?: number;
  referenceLinked?: boolean;
  /** When omitted, all time panels use the tab's plot window. */
  panelWindows?: Array<{ fromNs: string; toNs: string }>;
  loading: boolean;
  loadingPlot: boolean;
  error: string;
  selectedCells: { row: number; variableId: string }[];
  rawPacket?: Json;
}

export function historyTabKey(tab: HistoryQueryTab) { return tab.localTabId ?? tab.queryId; }

export interface HistoryState {
  modelId: string;
  sourceDirectory: string;
  sources: Json[];
  selectedSourceIds: string[];
  variables: HistoryVariable[];
  variableResolutionIssues: string[];
  variableQuery: string;
  selectedVariables: HistoryVariable[];
  queryFrom: string;
  queryTo: string;
  exactFromNs?: string;
  exactToNs?: string;
  draftValueMode: HistoryValueMode;
  sampling: HistorySampling;
  loading: string;
  error: string;
  notice: string;
  tabs: HistoryQueryTab[];
  activeTabId: string;
  replayQueryId?: string;
  replayTemporary?: boolean;
  replayStartNs?: string;
  replayAgentCommand?: HistoryReplayAgentCommand;
  commandDraft?: {sourceId: string; fromNs: string; toNs: string; markers: HistoryCommandMarker[]};
  eventLink?: { selection: EventSelection; busy?: boolean; issue?: string };
  pendingVariables: HistoryVariable[];
  pendingError: string;
  pendingContext?: { fromNs?: string; toNs?: string; label?: string; sourceIds?: string[]; selectedSourceId?: string };
  templates: { name: string; variables: HistoryVariable[]; sampling: HistorySampling; valueMode?: HistoryValueMode }[];
}

export interface HistoryReplayAgentCommand {
  requestId: string;
  command: 'open' | 'seek' | 'close';
  queryId: string;
  replayId?: string;
  targetNs?: string;
  timelineId?: string;
  mode?: 'forward' | 'backward' | 'jump';
  consumerId?: string;
}

const now = () => new Date();
export function localInputToNs(value: string, inclusiveEnd = false) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('请输入有效的起止时间。');
  const ns = BigInt(date.getTime()) * 1_000_000n;
  return (ns + (inclusiveEnd ? 1_000_000_000n : 0n)).toString();
}

function defaultState(modelId = ''): HistoryState {
  const end = now();
  const start = new Date(end.getTime() - 10 * 60_000);
  return {
    modelId,
    sourceDirectory: '', sources: [], selectedSourceIds: [], variables: [],
    variableQuery: '', selectedVariables: [], variableResolutionIssues: [], queryFrom: nsToLocalInput(String(start.getTime() * 1_000_000), start),
    queryTo: nsToLocalInput(String(end.getTime() * 1_000_000), end), draftValueMode: 'engineering',
    sampling: 'raw', loading: '', error: '', notice: '', tabs: [], activeTabId: '',
    pendingVariables: [], pendingError: '', templates: [],
  };
}

function queryTab(result: HistoryResult, request: Json, view: HistoryQueryTab['view'] = 'table'): HistoryQueryTab {
  const fromNs = String(result.fromNs ?? request.fromNs ?? '');
  const toNs = String(result.toNs ?? request.toNs ?? '');
  const sourceIds = Array.isArray(result.sourceIds) ? result.sourceIds.map(String) : request.sourceIds.map(String);
  const columns: HistoryColumn[] = result.columns ?? request.columns ?? [];
  const firstName = columns[0]?.name || columns[0]?.id || '历史查询';
  const compactDate = (ns: string) => nsToLocalInput(ns).slice(5, 16).replace('T', ' ');
  const inclusiveEnd = (BigInt(toNs) - 1n).toString();
  const title = firstName + (columns.length > 1 ? `等${columns.length}项` : '') +
    ` · ${compactDate(fromNs)}～${compactDate(inclusiveEnd)}`;
  return {
    queryId: String(result.queryId), title,
    sourceIds, fromNs, toNs, columns, rows: result.rows ?? [], pages: result.rows?.length ? [result.rows] : [], pageIndex: 0, pageSize: 100,
    nextCursor: result.nextCursor == null ? undefined : String(result.nextCursor),
    hasMore: result.hasMore !== false,
    totalRows: result.totalRows != null ? String(result.totalRows)
      : result.hasMore === false ? String(result.rows?.length ?? 0) : undefined,
    warnings: result.warnings ?? [], diagnostics: result.diagnostics ?? [], valueMode: request.valueMode ?? 'engineering',
    sampling: request.sampling ?? 'raw', plotType: 'time', loading: false, loadingPlot: false, error: '',
    selectedCells: [], view,
  };
}

function configuredFigure(request: Json, plotType: HistoryQueryTab['plotType'], variableIds: string[]): HistoryFigure {
  const valueMode = request.valueMode === 'raw' ? 'raw' : 'decoded';
  if (plotType === 'xy') {
    const xId = String(request.xTelemetryId ?? variableIds[0] ?? '');
    const yIds = Array.isArray(request.yTelemetryIds) ? request.yTelemetryIds.map(String) : variableIds.filter(id => id !== xId);
    const requestedModes = request.valueModes && typeof request.valueModes === 'object' ? request.valueModes : {};
    const mode = (primary: unknown, fallback: unknown) =>
      primary === 'raw' || primary === 'decoded' ? primary :
      fallback === 'raw' || fallback === 'decoded' ? fallback : valueMode;
    const valueModes = Object.fromEntries([
      [xId, mode(request.xValueMode, requestedModes[xId])],
      ...yIds.map(id => [id, mode(requestedModes[id], request.yValueMode)]),
    ]);
    return { layout: '1×1', panels: [{ id: 'agent-xy', type: 'xy', ids: [xId, ...yIds], xId,
      yId: yIds[0] ?? '', toleranceNs: String(request.toleranceNs ?? '0'), seriesValueModes: true, valueModes }] };
  }
  if (plotType === 'xyz') {
    const rawTrajectories = Array.isArray(request.trajectories) ? request.trajectories : [];
    const trajectories = rawTrajectories.map((item: Json, index: number) => ({
      id: String(item.id ?? `trajectory-${index + 1}`),
      xId: String(item.xTelemetryId ?? ''), yId: String(item.yTelemetryId ?? ''), zId: String(item.zTelemetryId ?? ''),
      xValueMode: item.xValueMode === 'raw' || item.xValueMode === 'decoded' ? item.xValueMode : valueMode,
      yValueMode: item.yValueMode === 'raw' || item.yValueMode === 'decoded' ? item.yValueMode : valueMode,
      zValueMode: item.zValueMode === 'raw' || item.zValueMode === 'decoded' ? item.zValueMode : valueMode,
      toleranceNs: String(item.toleranceNs ?? request.toleranceNs ?? '0'),
    }));
    const ids = [...new Set(trajectories.flatMap(item => [item.xId, item.yId, item.zId]).filter(Boolean))];
    return { layout: '1×1', panels: [{ id: 'agent-xyz', type: 'xyz', ids,
      xId: trajectories[0]?.xId, yId: trajectories[0]?.yId, zId: trajectories[0]?.zId,
      toleranceNs: String(request.toleranceNs ?? '0'), trajectories }] };
  }
  const requestedModes = request.valueModes && typeof request.valueModes === 'object' ? request.valueModes : {};
  const valueModes = Object.fromEntries(variableIds.flatMap(id => requestedModes[id] === 'raw' || requestedModes[id] === 'decoded'
    ? [[id, requestedModes[id]]] : []));
  return { layout: '1×1', panels: [{ id: 'agent-time', type: plotType, ids: variableIds,
    ...(Object.keys(valueModes).length ? { valueModes, seriesValueModes: true } : {}) }] };
}

export function borrowedFigureVariableIds(request: Json) {
  const type = request.plotType;
  if (type === 'xy') {
    const xId = String(request.xTelemetryId ?? '');
    const yIds = Array.isArray(request.yTelemetryIds) ? request.yTelemetryIds.map(String) : [];
    return [...new Set([xId, ...yIds].filter(Boolean))];
  }
  if (type === 'xyz' && Array.isArray(request.trajectories)) {
    return [...new Set(request.trajectories.flatMap((item: Json) => [item.xTelemetryId, item.yTelemetryId, item.zTelemetryId]
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)))];
  }
  return Array.isArray(request.variableIds) ? [...new Set(request.variableIds.map(String))] : [];
}

export function historyVariableKey(variable: HistoryVariable) {
  return JSON.stringify([variable.recordingId ?? '', variable.sourceId, variable.id,
    variable.referenceSourceId ?? '', variable.packetId ?? '']);
}

export function liveHistoryVariable(definition: Json): HistoryVariable {
  const reference = definition.identity ?? definition;
  const telemetryId = String(reference.telemetryId ?? reference.id ?? '');
  return { id: telemetryId, telemetryId, recordingId: '', sourceId: '',
    name: String(definition.name || definition.variableName || telemetryId), unit: definition.unit || undefined,
    referenceSourceId: String(reference.sourceId ?? reference.source_id ?? ''),
    packetId: String(reference.packetId ?? reference.packet_id ?? ''),
    packetName: definition.packetName, sourceName: definition.sourceName, group: definition.subsystem };
}

export function historyGroupName(variable: HistoryVariable) {
  const packet = variable.packetName?.trim();
  if (packet && packet !== variable.packetId) return packet;
  return variable.group && variable.group !== variable.packetId ? variable.group : variable.packetId ? '未命名分包' : '未分类';
}

const variableKey = historyVariableKey;

function resolveVariable(variable: HistoryVariable, available: HistoryVariable[]) {
  const exact = available.filter(candidate => variableKey(candidate) === variableKey(variable));
  if (exact.length === 1) return { value: exact[0], issue: '' };

  const matches = available.filter(candidate => {
    if (variable.recordingId && candidate.recordingId && candidate.recordingId !== variable.recordingId) return false;
    const candidateSourceId = candidate.referenceSourceId ?? candidate.protocolSourceId ?? candidate.definitionSourceId;
    const candidatePacketId = candidate.packetId ?? candidate.packet_id;
    if (variable.referenceSourceId && candidateSourceId && String(candidateSourceId) !== variable.referenceSourceId) return false;
    if (variable.packetId && candidatePacketId && String(candidatePacketId) !== variable.packetId) return false;
    const telemetryId = variable.telemetryId || variable.id;
    return candidate.telemetryId === telemetryId || candidate.id === variable.id;
  });
  if (matches.length === 1) return { value: matches[0], issue: '' };
  if (matches.length > 1) return { value: undefined, issue: `${variable.name || variable.id} 在当前来源中有多个匹配项，请缩小来源范围后重新选择。` };
  return { value: undefined, issue: `${variable.name || variable.id} 未在当前来源中找到，请重新选择来源或移除此项。` };
}

function resolveVariables(variables: HistoryVariable[], available: HistoryVariable[]) {
  const results = variables.map(variable => ({ variable, ...resolveVariable(variable, available) }));
  const byArchiveIdentity = new Map<string, typeof results>();
  for (const result of results) {
    const identity = result.value && (result.variable.referenceSourceId || result.variable.packetId)
      ? variableKey(result.value) : '';
    if (!identity) continue;
    byArchiveIdentity.set(identity, [...(byArchiveIdentity.get(identity) ?? []), result]);
  }
  for (const collisions of byArchiveIdentity.values()) {
    const references = new Set(collisions.map(({ variable }) => JSON.stringify([
      variable.referenceSourceId ?? '', variable.packetId ?? '', variable.telemetryId ?? variable.id,
    ])));
    if (references.size < 2) continue;
    const id = collisions[0]?.variable.telemetryId ?? collisions[0]?.variable.id ?? '';
    const message = `遥测 ${id} 来自多个记录来源或分包，当前身份无法唯一映射。请缩小记录来源范围后再确认。`;
    for (const collision of collisions) {
      collision.value = undefined;
      collision.issue = message;
    }
  }
  return results;
}

export class HistoryController {
  private state: HistoryState;
  private listeners = new Set<() => void>();
  private requestEpoch = 0;
  private resultSequence = 0;
  private active = new Map<string, AbortController>();
  constructor(private readonly call: HistoryCall, modelId = '') { this.state = defaultState(modelId); }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  patch(patch: Partial<HistoryState>) {
    this.state = { ...this.state, ...patch };
    // A manually changed time or recording cannot inherit an earlier command interval.
    const draft = this.state.commandDraft;
    if (draft && (draft.fromNs !== this.state.exactFromNs || draft.toNs !== this.state.exactToNs ||
        this.state.selectedSourceIds.length !== 1 || draft.sourceId !== this.state.selectedSourceIds[0])) {
      this.state.commandDraft = undefined;
      if (this.state.eventLink?.selection.multiRecord && !this.state.eventLink.issue && !this.state.eventLink.busy)
        this.state.eventLink = undefined;
    }
    this.emit();
  }
  private emit() { for (const listener of this.listeners) listener(); }
  private findTab(tabRef: string) {
    return this.state.tabs.find(tab => historyTabKey(tab) === tabRef)
      ?? this.state.tabs.find(tab => tab.queryId === tabRef);
  }
  private borrowedRelease(tab: HistoryQueryTab, modelId = this.state.modelId) {
    if (!tab.borrowedFigure) return Promise.resolve();
    return this.call('query.figure.release', { modelId, queryId: tab.queryId,
      requestId: tab.borrowedFigure.requestId, consumerId: tab.borrowedFigure.consumerId }).catch(() => {});
  }
  selectModel(modelId: string) {
    if (modelId === this.state.modelId) return;
    const previousModelId = this.state.modelId;
    const borrowedQueryIds = new Set(this.state.tabs.filter(tab => tab.borrowedFigure).map(tab => tab.queryId));
    for (const tab of this.state.tabs) {
      if (tab.borrowedFigure) void this.borrowedRelease(tab, previousModelId);
      else if (!borrowedQueryIds.has(tab.queryId)) void this.call('query.close', {
        ...(previousModelId ? { modelId: previousModelId } : {}), queryId: tab.queryId }).catch(() => {});
    }
    if (this.state.replayTemporary && this.state.replayQueryId) {
      void this.call('query.close', { ...(previousModelId ? { modelId: previousModelId } : {}), queryId: this.state.replayQueryId })
        .catch(() => {});
    }
    this.cancelAll();
    this.state = defaultState(modelId);
    this.resultSequence = 0;
    this.emit();
  }
  private scope() { return this.state.modelId ? { modelId: this.state.modelId } : {}; }
  async request(operation: string, args: Json = {}, signal?: AbortSignal) {
    const response = await this.call(operation, JSON.parse(JSON.stringify({ ...this.scope(), ...args })), signal);
    if (!['OK', 'PARTIAL_RESULT', 'REVIEW_REQUIRED'].includes(response.status))
      throw new Error(response.message ?? response.error?.message ?? response.status);
    return response;
  }
  async run(label: string, action: () => Promise<void>) {
    const modelId = this.state.modelId;
    this.patch({ loading: label, error: '', notice: '' });
    try { await action(); }
    catch (error) { if (this.state.modelId === modelId) this.patch({ error: error instanceof Error ? error.message : String(error) }); }
    finally { if (this.state.modelId === modelId && this.state.loading === label) this.patch({ loading: '' }); }
  }
  async loadSources(directory?: string, fallbackDirectory?: string, options: { preserve?: boolean } = {}) {
    const requestId = ++this.requestEpoch;
    this.active.get('sources')?.abort();
    if (!options.preserve) this.active.get('variables')?.abort();
    const controller = new AbortController();
    this.active.set('sources', controller);
    if (!options.preserve) {
      this.patch({
        loading: '本地录制',
        error: '',
        ...(directory?.trim() ? { sources: [], selectedSourceIds: [], variables: [], variableResolutionIssues: [] } : {}),
        pendingError: '',
      });
    }
    let loadedDirectory = directory?.trim() || '';
    try {
      const fetchSources = async (targetDirectory?: string) => {
        const requestArgs = { ...(targetDirectory?.trim() ? { directory: targetDirectory.trim() } : {}), limit: 500 };
        const first = await this.request('sources.list', requestArgs, controller.signal);
        if (requestId !== this.requestEpoch) return undefined;
        const collected: Json[] = [...(first.sources ?? first.items ?? [])];
        let offset = first.nextOffset;
        while (offset !== undefined && offset !== null) {
          const page = await this.request('sources.list', { ...requestArgs, offset }, controller.signal);
          if (requestId !== this.requestEpoch) return undefined;
          collected.push(...(page.sources ?? page.items ?? []));
          if (page.nextOffset === offset) throw new Error('历史来源目录分页没有前进。');
          offset = page.nextOffset;
        }
        return { sources: collected, directory: String(first.directory ?? targetDirectory ?? this.state.sourceDirectory) };
      };
      let result: { sources: Json[]; directory: string } | undefined;
      try {
        result = await fetchSources(loadedDirectory || undefined);
      } catch (error) {
        if (!controller.signal.aborted && !loadedDirectory && fallbackDirectory?.trim()) {
          loadedDirectory = fallbackDirectory.trim();
          result = await fetchSources(loadedDirectory);
        } else {
          throw error;
        }
      }
      if (!result || requestId !== this.requestEpoch) return;
      this.patch({ sources: result.sources, sourceDirectory: result.directory });
    } catch (error) {
      if (!controller.signal.aborted && !options.preserve) this.patch({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (this.active.get('sources') === controller) this.active.delete('sources');
      if (this.state.loading === '本地录制') this.patch({ loading: '' });
    }
    if (requestId === this.requestEpoch && !controller.signal.aborted) {
      if (!options.preserve || !this.state.variables.length) {
        await this.loadVariables(this.state.selectedSourceIds, { silent: true });
      }
    }
  }
  setSelectedSources(ids: string[]) {
    const distinctIds = [...new Set(ids)];
    if (distinctIds.length > MAX_HISTORY_VARIABLES) {
      this.patch({ error: `一次最多选择 ${MAX_HISTORY_VARIABLES} 个录制。` });
      return;
    }
    const selectedSourceIds = distinctIds;
    this.patch({ selectedSourceIds, variables: [], variableResolutionIssues: [], variableQuery: '', exactFromNs: undefined, exactToNs: undefined, pendingError: '' });
    return this.loadVariables(selectedSourceIds, { silent: selectedSourceIds.length === 0 });
  }
  private async fetchVariablesPage(recordingId: string, signal: AbortSignal) {
    const collected: HistoryVariable[] = [];
    let offset: number | undefined | null = 0;
    while (offset !== null) {
      const page = await this.request('variables.list', { recordingId, offset, limit: 500 }, signal);
      collected.push(...(page.variables ?? page.items ?? []));
      const next = page.nextOffset;
      if (next === undefined || next === null) break;
      if (next === offset) throw new Error('历史参数目录分页没有前进。');
      offset = Number(next);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('历史参数目录分页位置无效。');
    }
    return collected;
  }
  private latestSourceId() {
    if (!this.state.sources.length) return '';
    const score = (source: Json) => {
      const raw = String(source.maxReceiveNs ?? source.endedNs ?? source.toExclusiveNs ?? source.minReceiveNs ?? source.startedNs ?? '0');
      return /^-?\d+$/.test(raw) ? BigInt(raw) : 0n;
    };
    const best = this.state.sources.reduce((current, candidate) => score(candidate) > score(current) ? candidate : current);
    return String(best.id ?? best.recordingId ?? '');
  }
  async loadVariables(sourceIds = this.state.selectedSourceIds, options: { silent?: boolean } = {}) {
    const requestId = ++this.requestEpoch;
    this.active.get('variables')?.abort();
    const controller = new AbortController();
    this.active.set('variables', controller);
    if (!options.silent) this.patch({ loading: '参数目录', error: '' });
    try {
      let variables: HistoryVariable[] = [];
      if (sourceIds.length > 0) {
        const pages = await Promise.all(sourceIds.map(sourceId => this.fetchVariablesPage(sourceId, controller.signal)));
        if (requestId !== this.requestEpoch) return;
        variables = pages.flatMap((page, pageIndex) => {
          const fallbackRecordingId = sourceIds[pageIndex] ?? '';
          return page.map(variable => ({ ...variable, recordingId: String(variable.recordingId ?? fallbackRecordingId) }));
        }) as HistoryVariable[];
      } else {
        try {
          const activeProtocolVariables = await this.fetchVariablesPage('', controller.signal);
          if (requestId !== this.requestEpoch) return;
          variables = activeProtocolVariables.map(variable => ({
            ...variable,
            recordingId: String(variable.recordingId ?? ''),
            sourceId: String(variable.sourceId ?? ''),
          })) as HistoryVariable[];
        } catch (error) {
          if (controller.signal.aborted) return;
          const fallbackId = this.latestSourceId();
          if (fallbackId) {
            const latestVariables = await this.fetchVariablesPage(fallbackId, controller.signal);
            if (requestId !== this.requestEpoch) return;
            variables = latestVariables.map(variable => ({
              ...variable,
              recordingId: '',
              sourceId: '',
            })) as HistoryVariable[];
          } else if (!options.silent) {
            throw error;
          }
        }
      }
      const selectedVariables: HistoryVariable[] = [];
      const resolutions = resolveVariables(this.state.selectedVariables, variables);
      const issues: string[] = [];
      for (const result of resolutions) {
        const { variable: selected } = result;
        const resolved = result.value ?? selected;
        if (!selectedVariables.some(item => variableKey(item) === variableKey(resolved))) selectedVariables.push(resolved);
        if (result.issue) issues.push(result.issue);
      }
      this.patch({ variables, selectedVariables, variableResolutionIssues: issues });
    } catch (error) {
      if (!controller.signal.aborted && !options.silent) this.patch({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (this.active.get('variables') === controller) this.active.delete('variables');
      if (this.state.loading === '参数目录') this.patch({ loading: '' });
    }
  }
  // Live browsing adds to the draft without touching a pending event or its time range.
  appendBrowsed(definitions: Json[]) {
    const rows = definitions.map(liveHistoryVariable).filter(item => item.id);
    const { selectedVariables, selectedSourceIds, variables } = this.state;
    const selected = new Map(selectedVariables.map(item => [variableKey(item), item]));
    const candidates = [...selectedVariables, ...rows];
    const scoped = selectedSourceIds.length > 0;
    const resolved = scoped || variables.length ? resolveVariables(candidates, variables) : [];
    for (const [i, row] of rows.entries()) {
      const target = resolved[selectedVariables.length + i];
      if (scoped && !target?.value) {
        this.patch({ error: target?.issue || '请等待录制参数目录加载后再选取。' });
        return;
      }
      const variable = target?.value ?? row;
      const key = variableKey(variable);
      if (!selected.has(key)) selected.set(key, { ...variable, packetName: variable.packetName || row.packetName,
        sourceName: variable.sourceName || row.sourceName });
    }
    if (selected.size > MAX_HISTORY_VARIABLES) {
      this.patch({ error: `一次查询最多选择 ${MAX_HISTORY_VARIABLES} 个参数。` });
      return;
    }
    this.patch({ selectedVariables: [...selected.values()], variableQuery: '', error: '' });
  }
  toggleVariable(variable: HistoryVariable) {
    const key = variableKey(variable);
    const selected = this.state.selectedVariables;
    if (selected.some(item => variableKey(item) === key)) {
      const selectedVariables = selected.filter(item => variableKey(item) !== key);
      const hasLoadedScope = this.state.selectedSourceIds.length > 0 && this.state.loading !== '参数目录';
      const resolutions = hasLoadedScope ? resolveVariables(selectedVariables, this.state.variables) : [];
      const issues = resolutions.map(result => result.issue).filter(Boolean);
      this.patch({ selectedVariables, variableResolutionIssues: hasLoadedScope ? issues : this.state.variableResolutionIssues });
      return;
    }
    if (selected.length >= MAX_HISTORY_VARIABLES) { this.patch({ error: `一次查询最多选择 ${MAX_HISTORY_VARIABLES} 个参数。` }); return; }
    this.patch({ selectedVariables: [...selected, variable], variableResolutionIssues: this.state.variableResolutionIssues
      .filter(issue => issue !== `${variable.name || variable.id} 未在当前来源中找到，请重新选择来源或移除此项。`), error: '' });
  }
  removeVariable(variable: HistoryVariable) { this.removeVariables([variable]); }
  removeVariables(variables: HistoryVariable[]) {
    const keys = new Set(variables.map(variableKey));
    const selectedVariables = this.state.selectedVariables.filter(variable => !keys.has(variableKey(variable)));
    const hasLoadedScope = this.state.selectedSourceIds.length > 0 && this.state.loading !== '参数目录';
    this.patch({ selectedVariables, variableResolutionIssues: hasLoadedScope
      ? resolveVariables(selectedVariables, this.state.variables).map(result => result.issue).filter(Boolean)
      : this.state.variableResolutionIssues });
  }
  clearVariables() { this.patch({ selectedVariables: [], variableResolutionIssues: [] }); }
  async openQuery(view: 'table' | 'plot' | 'replay' = 'table', pixelWidth = 1200,
    initialPlotType: HistoryQueryTab['plotType'] = 'time') {
    const state = this.state;
    if (state.eventLink?.selection.multiRecord && (state.eventLink.busy || state.eventLink.issue)) {
      this.patch({error:'请先确认记录关联的录制，或关闭记录定位。'});
      return;
    }
    if (!state.selectedVariables.length) { this.patch({ error: '请至少选择一个查询参数。' }); return; }
    if (state.variableResolutionIssues.length) {
      this.patch({ error: state.variableResolutionIssues[0] });
      return;
    }
    const fromNs = state.exactFromNs ?? localInputToNs(state.queryFrom);
    const toNs = state.exactToNs ?? localInputToNs(state.queryTo, true);
    const controller = new AbortController();
    const id = 'open:' + Math.random().toString(36).slice(2);
    this.active.set(id, controller);
    let queryId = '';
    await this.run('建立只读查询', async () => {
      let sourceIds = state.selectedSourceIds;
      if (!sourceIds.length) {
        const matched = await this.request('sources.list', {
          ...(state.sourceDirectory ? { directory: state.sourceDirectory } : {}),
          fromNs, toNs, limit: MAX_HISTORY_VARIABLES,
        }, controller.signal);
        if (controller.signal.aborted) return;
        const items: Json[] = matched.sources ?? matched.items ?? [];
        sourceIds = [...new Set(items.map(item => String(item.id ?? item.recordingId ?? '')).filter(Boolean))];
        if (!sourceIds.length) {
          throw new Error('所选时间范围内没有本地 SQLite 录制数据。');
        }
      }
      const request: Json = {
        sourceIds,
        ...(state.commandDraft ? {useRecordingProtocol:true} : {}),
        variableIds: [...new Set(state.selectedVariables.map(item => item.id))],
        fromNs,
        toNs,
        valueMode: state.draftValueMode, sampling: state.sampling,
        ...(view === 'plot' ? { pixelWidth: Math.max(240, Math.min(2000, Math.round(pixelWidth))) } : {}),
        columns: state.selectedVariables.map(item => ({ id: item.id, telemetryId: item.telemetryId, name: item.name, unit: item.unit })),
      };
      let result: HistoryResult;
      try { result = await this.request('query.open', request, controller.signal); }
      catch (error) {
        if (!controller.signal.aborted) throw error;
        return;
      }
      const tab = queryTab(result, request, view === 'replay' ? 'table' : view);
      tab.queryVariables = state.selectedVariables.map(item => ({ ...item }));
      tab.querySourceIds = [...state.selectedSourceIds];
      if (controller.signal.aborted) {
        await this.request('query.close', { queryId: tab.queryId }).catch(() => {});
        return;
      }
      if (view === 'plot') tab.plotType = initialPlotType;
      queryId = tab.queryId;
      if (view === 'replay') {
        this.patch({ notice: `已冻结 ${tab.sourceIds.length} 个录制的回放范围。` });
        return;
      }
      if (state.commandDraft) {
        tab.title = '发令区间 · ' + nsToLocalInput(fromNs).slice(11,19);
        tab.commandMarkers = state.commandDraft.markers;
        tab.eventVariables = state.selectedVariables;
        if (this.state.commandDraft === state.commandDraft) this.patch({eventLink:undefined});
      }
      const sequence = ++this.resultSequence;
      if (this.state.tabs.some(other => other.title === tab.title || other.title.startsWith(tab.title + ' #'))) {
        tab.title += ' #' + sequence;
      }
      this.patch({ tabs: [...this.state.tabs, tab], activeTabId: tab.queryId, notice: `已冻结 ${tab.sourceIds.length} 个来源的查询范围。` });
      if (view === 'table') await this.loadMore(tab.queryId, controller.signal);
    });
    this.active.delete(id);
    return queryId || undefined;
  }
  cancelOpeningQuery() {
    for (const [key, request] of this.active) if (key.startsWith('open:')) request.abort();
  }
  attachBorrowedFigure(request: Json) {
    const requestId = String(request.requestId ?? '');
    const consumerId = String(request.consumerId ?? '');
    const queryId = String(request.queryId ?? '');
    const plotType = request.plotType as HistoryQueryTab['plotType'];
    const fromNs = String(request.fromNs ?? '');
    const toNs = String(request.toNs ?? '');
    if (!requestId || !consumerId || !queryId || !['time', 'step', 'xy', 'xyz'].includes(plotType))
      throw new Error('Agent 图形请求缺少 requestId、consumerId、queryId 或有效图形类型。');
    if (request.modelId && String(request.modelId) !== this.state.modelId)
      throw new Error('Agent 图形请求属于另一个型号工作区。');
    if (!/^\d+$/.test(fromNs) || !/^\d+$/.test(toNs) || BigInt(fromNs) >= BigInt(toNs))
      throw new Error('Agent 图形请求的半开时间范围无效。');
    const localTabId = `agent-figure:${requestId}`;
    const existing = this.findTab(localTabId);
    if (existing) {
      this.patch({ activeTabId: localTabId, notice: '已恢复 Agent 请求的历史图窗。' });
      return localTabId;
    }
    const sourceIds = Array.isArray(request.sourceIds) ? request.sourceIds.map(String) : [];
    const columns: HistoryColumn[] = Array.isArray(request.columns) ? request.columns : [];
    const variableIds = borrowedFigureVariableIds(request);
    if (!variableIds.length || variableIds.some(id => !columns.some(column => String(column.id) === id)))
      throw new Error('Agent 图形轴变量未包含在冻结查询列中。');
    const rangeRequest = { ...request, sourceIds, variableIds, fromNs, toNs, columns,
      valueMode: request.valueMode === 'raw' ? 'raw' : request.valueMode === 'both' ? 'both' : 'engineering', sampling: 'raw' };
    const tab = queryTab({ status: 'OK', queryId, fromNs, toNs, sourceIds, columns }, rangeRequest, 'plot');
    tab.localTabId = localTabId;
    tab.borrowedFigure = { requestId, consumerId };
    tab.useRequestedPlotWindow = true;
    tab.plotFromNs = fromNs;
    tab.plotToNs = toNs;
    tab.plotType = plotType;
    tab.figure = configuredFigure(request, plotType, variableIds);
    tab.title = `${tab.title} · Agent ${plotType.toUpperCase()}`;
    this.patch({ tabs: [...this.state.tabs, tab], activeTabId: localTabId,
      notice: `已在原冻结查询 ${queryId} 上显示 Agent ${plotType.toUpperCase()} 图窗。`, error: '' });
    return localTabId;
  }
  async loadMore(tabRef = this.state.activeTabId, openSignal?: AbortSignal) {
    const tab = this.findTab(tabRef);
    if (!tab || tab.loading) return;
    if (tab.pageIndex + 1 < tab.pages.length) {
      const pageIndex = tab.pageIndex + 1;
      this.updateTab(historyTabKey(tab), { pageIndex, rows: tab.pages[pageIndex]!, loading: false, error: '' });
      return;
    }
    if (!tab.hasMore) return;
    const tabKey = historyTabKey(tab);
    this.updateTab(tabKey, { loading: true, error: '' });
    const key = tab.queryId + ':page:' + tabKey, controller = new AbortController();
    const signal = openSignal ? AbortSignal.any([openSignal, controller.signal]) : controller.signal;
    this.active.set(key, controller);
    try {
      const result = await this.request('query.page', { queryId: tab.queryId, afterCursor: tab.nextCursor,
        limit: tab.pageSize, valueMode: tab.valueMode, sampling: tab.sampling, deferTotal: true }, signal);
      if (signal.aborted || this.active.get(key) !== controller) return;
      const rows = result.rows ?? [];
      const pages = [...tab.pages, rows];
      this.updateTab(tabKey, { rows, pages, pageIndex: pages.length - 1,
        nextCursor: result.nextCursor == null ? undefined : String(result.nextCursor),
        hasMore: result.hasMore === true,
        totalRows: result.totalRows != null ? String(result.totalRows)
          : result.hasMore === false ? String(pages.reduce((count, page) => count + page.length, 0)) : tab.totalRows,
        loading: false, warnings: result.warnings ?? tab.warnings });
    } catch (error) {
      if (!signal.aborted) this.updateTab(tabKey, { loading: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (this.active.get(key) === controller) {
        this.active.delete(key);
        if (signal.aborted) this.updateTab(tabKey, { loading: false });
      }
    }
  }
  loadPrevious(tabRef = this.state.activeTabId) {
    const tab = this.findTab(tabRef);
    if (!tab || tab.loading || tab.pageIndex <= 0) return;
    const pageIndex = tab.pageIndex - 1;
    this.updateTab(historyTabKey(tab), { pageIndex, rows: tab.pages[pageIndex]!, error: '' });
  }
  async setPageSize(queryId: string, pageSize: number) {
    if (![100, 250, 500, 1000].includes(pageSize)) return;
    const tab = this.findTab(queryId); if (!tab) return;
    const tabKey = historyTabKey(tab);
    this.active.get(tab.queryId + ':page:' + tabKey)?.abort();
    this.updateTab(tabKey, { pageSize, rows: [], pages: [], pageIndex: 0, nextCursor: undefined,
      hasMore: true, loading: false, totalRows: undefined, error: '' });
    await this.loadMore(tabKey);
  }
  async loadPlot(tabRef = this.state.activeTabId, mode?: HistoryQueryTab['plotType'], pixelWidth?: number) {
    const tab = this.findTab(tabRef); if (!tab) return;
    const queryId = tab.queryId;
    const tabKey = historyTabKey(tab);
    const width = Math.max(240, Math.min(2000, Math.round(pixelWidth ?? (typeof window === 'undefined' ? 1200 : window.innerWidth))));
    this.updateTab(tabKey, { loadingPlot: true, error: '', ...(mode ? { plotType: mode } : {}) });
    const key = queryId + ':plot:' + tabKey;
    this.active.get(key)?.abort();
    const signal = new AbortController();
    this.active.set(key, signal);
    try {
      const result = await this.request('query.plot', { queryId, variableIds: tab.columns.map(column => column.id),
        fromNs: tab.plotFromNs ?? tab.fromNs, toNs: tab.plotToNs ?? tab.toNs, pixelWidth: width,
        plotType: mode ?? tab.plotType, valueMode: tab.valueMode === 'raw' ? 'raw' : 'decoded' }, signal.signal);
      if (signal.signal.aborted || this.active.get(key) !== signal) return;
      const series = (result.series ?? []).map((item: Json) => ({ ...item, points: (item.points ?? []).map((point: Json) => ({
        ...point, receiveNs: String(point.receiveNs ?? point.receive_ns ?? point.time_ns ?? ''),
        raw: point.raw ?? point.raw_value, engineering: point.engineering ?? point.engineering_value,
        sequence: String(point.sequence ?? ''), frame: point.frame ?? point.logical_frame,
        quality: point.quality_text ?? point.quality,
      })) }));
      this.updateTab(tabKey, { loadingPlot: false, plotSeries: series });
    } catch (error) {
      if (!signal.signal.aborted) this.updateTab(tabKey, { loadingPlot: false, error: error instanceof Error ? error.message : String(error) });
    } finally { if (this.active.get(key) === signal) this.active.delete(key); }
  }
  async inspectSample(queryId: string, variableId: string, point: { receiveNs: string; sampleIdentity?: Record<string, unknown> | null }, signal?: AbortSignal) {
    const tab = this.findTab(queryId); if (!tab) return;
    // A trajectory has a display ID of its own. The sample is anchored to an
    // actual Y (XY) or Z (XYZ) telemetry variable in the frozen query.
    const identityId = point.sampleIdentity?.telemetryId;
    const sampleVariable = typeof identityId === 'string' && identityId ? identityId : variableId;
    return this.request('query.sample', { queryId, variableId: sampleVariable,
      ...(point.sampleIdentity ? { sampleIdentity: point.sampleIdentity } : { targetNs: point.receiveNs }) }, signal);
  }
  async loadPacket(tabRef: string, row: HistoryRow) {
    const tab = this.findTab(tabRef);
    if (!tab) return;
    const queryId = tab.queryId;
    const tabKey = historyTabKey(tab);
    const sessionId = row.recordingId ?? row.sessionId ?? row.session;
    if (!sessionId || !row.sequence) { this.patch({ error: '该样本没有可追溯的物理包身份。' }); return; }
    try {
      const result = await this.request('query.packet', { queryId, recordingId: sessionId, sessionId, sequence: row.sequence });
      this.updateTab(tabKey, { rawPacket: result });
    } catch (error) { this.updateTab(tabKey, { error: error instanceof Error ? error.message : String(error) }); }
  }
  async setValueMode(queryId: string, valueMode: HistoryValueMode) {
    const tab = this.findTab(queryId); if (!tab) return;
    const tabKey = historyTabKey(tab);
    this.updateTab(tabKey, { valueMode });
    if (tab.plotSeries) await this.loadPlot(tabKey);
  }
  async setSampling(queryId: string, sampling: HistorySampling) {
    const tab = this.findTab(queryId); if (!tab) return;
    const tabKey = historyTabKey(tab);
    this.active.get(tab.queryId + ':page:' + tabKey)?.abort();
    this.updateTab(tabKey, { sampling, rows: [], pages: [], pageIndex: 0, nextCursor: undefined, hasMore: true, loading: false, totalRows: undefined });
    await this.loadMore(tabKey);
  }
  updateTab(tabRef: string, update: Partial<HistoryQueryTab>) {
    const target = this.findTab(tabRef);
    if (!target) return;
    const key = historyTabKey(target);
    this.patch({ tabs: this.state.tabs.map(tab => historyTabKey(tab) === key ? { ...tab, ...update } : tab) });
  }
  activateTab(tabRef: string) {
    const tab = this.findTab(tabRef);
    if (!tab) return;
    this.patch({ activeTabId: historyTabKey(tab) });
    this.applyTabConditions(tab);
  }
  startReplay(queryId: string, temporary = false, allowUnlisted = false, agentCommand?: HistoryReplayAgentCommand, startNs?: string) {
    if (!temporary && !allowUnlisted && !this.state.tabs.some(tab => tab.queryId === queryId)) return false;
    if (this.state.replayQueryId && this.state.replayQueryId !== queryId) return false;
    this.patch({ replayQueryId: queryId, replayTemporary: temporary, replayAgentCommand: agentCommand, replayStartNs: startNs });
    return true;
  }
  setReplayAgentCommand(command?: HistoryReplayAgentCommand) { this.patch({ replayAgentCommand: command }); }
  clearReplayAgentCommand(requestId: string) {
    if (this.state.replayAgentCommand?.requestId === requestId) this.patch({ replayAgentCommand: undefined });
  }
  async closeReplay(queryId = this.state.replayQueryId) {
    if (this.state.replayQueryId !== queryId) return;
    const temporary = this.state.replayTemporary;
    this.patch({ replayQueryId: undefined, replayTemporary: false, replayStartNs: undefined });
    if (temporary && queryId) await this.request('query.close', { queryId }).catch(() => {});
  }
  setTabView(queryId: string, view: HistoryQueryTab['view']) {
    const tab = this.findTab(queryId); if (!tab) return;
    const tabKey = historyTabKey(tab);
    this.updateTab(tabKey, { view });
    if (view === 'table' && !tab.rows.length && tab.hasMore) void this.loadMore(tabKey);
  }
  setPlotType(queryId: string, plotType: HistoryQueryTab['plotType']) { this.updateTab(queryId, { plotType }); }
  async closeTab(tabRef: string) {
    const tab = this.findTab(tabRef); if (!tab) return;
    const tabKey = historyTabKey(tab);
    this.active.get(tab.queryId + ':page:' + tabKey)?.abort(); this.active.get(tab.queryId + ':plot:' + tabKey)?.abort();
    const sharesHandle = this.state.tabs.some(other => historyTabKey(other) !== tabKey && other.queryId === tab.queryId);
    if (tab.borrowedFigure) await this.borrowedRelease(tab);
    else if (!sharesHandle) await this.request('query.close', { queryId: tab.queryId }).catch(() => {});
    const tabs = this.state.tabs.filter(item => historyTabKey(item) !== tabKey);
    const nextActiveTabId = tabs.at(-1) ? historyTabKey(tabs.at(-1)!) : '';
    this.patch({ tabs, activeTabId: this.state.activeTabId === tabKey ? nextActiveTabId : this.state.activeTabId,
      ...(this.state.replayQueryId === tab.queryId ? { replayQueryId: undefined, replayTemporary:false, replayStartNs: undefined } : {}) });
  }
  dismissEvent() {
    this.active.get('event')?.abort();
    this.active.delete('event');
    this.patch({eventLink: undefined, commandDraft:undefined});
  }
  async fromEvent(payload: Json) {
    if (!this.state.modelId || (payload.modelId && payload.modelId !== this.state.modelId)) {
      this.patch({error: '记录与当前型号不一致，未打开历史查询。'});
      return;
    }
    this.dismissEvent();
    try { await this.openEvent(historySelection(payload)); }
    catch (error) { this.patch({error: error instanceof Error ? error.message : String(error)}); }
  }
  private columnsToSelectedVariables(tab: HistoryQueryTab): HistoryVariable[] {
    return tab.columns.map(col => ({
      id: String(col.id),
      telemetryId: String(col.telemetryId ?? col.id),
      recordingId: tab.sourceIds.length === 1 ? tab.sourceIds[0] : '',
      name: String(col.name || col.telemetryId || col.id),
      unit: col.unit,
      sourceId: tab.sourceIds.length === 1 ? tab.sourceIds[0] : '',
    }));
  }
  applyTabConditions(tabRef: HistoryQueryTab | string) {
    const tab = typeof tabRef === 'string' ? this.findTab(tabRef) : this.findTab(historyTabKey(tabRef));
    if (!tab) return;
    const variables = (tab.queryVariables ?? tab.eventVariables ?? this.columnsToSelectedVariables(tab)).map(item => ({ ...item }));
    const nextSourceIds = tab.querySourceIds ? [...tab.querySourceIds] : [...tab.sourceIds];
    const prevSourceIds = this.state.selectedSourceIds;
    const sourceChanged = nextSourceIds.length !== prevSourceIds.length
      || nextSourceIds.some((id, index) => id !== prevSourceIds[index]);
    const validRange = /^-?\d+$/.test(tab.fromNs) && /^-?\d+$/.test(tab.toNs);
    const displayToNs = validRange && BigInt(tab.toNs) > BigInt(tab.fromNs) ? (BigInt(tab.toNs) - 1n).toString() : tab.toNs;
    this.patch({
      selectedVariables: variables,
      variableResolutionIssues: [],
      variableQuery: '',
      draftValueMode: tab.valueMode,
      sampling: tab.sampling,
      error: '',
      ...(sourceChanged ? { selectedSourceIds: nextSourceIds, variables: [] } : {}),
      ...(validRange ? {
        queryFrom: nsToLocalInput(tab.fromNs),
        queryTo: nsToLocalInput(displayToNs),
        exactFromNs: tab.fromNs,
        exactToNs: tab.toNs,
      } : {}),
      commandDraft: tab.commandMarkers?.length && nextSourceIds.length === 1
        ? { fromNs: tab.fromNs, toNs: tab.toNs, sourceId: nextSourceIds[0]!, markers: tab.commandMarkers }
        : undefined,
    });
    if (sourceChanged) void this.loadVariables(nextSourceIds, { silent: nextSourceIds.length === 0 });
  }
  applyEventTab(tab: HistoryQueryTab) {
    if (!tab.eventVariables || this.findTab(tab.queryId) !== tab) return;
    this.applyTabConditions(tab);
  }
  applyEventTime(selection: Pick<EventSelection,'fromNs'|'toNs'>, markers?: HistoryCommandMarker[]) {
    const {fromNs, toNs} = selection;
    this.patch({queryFrom: nsToLocalInput(fromNs), exactFromNs: fromNs,
      queryTo: nsToLocalInput(markers?.length ? String(BigInt(toNs)-1n) : toNs), exactToNs: toNs,
      commandDraft: markers?.length && this.state.selectedSourceIds.length === 1
        ? {fromNs, toNs, sourceId:this.state.selectedSourceIds[0]!, markers} : undefined});
  }
  async openEvent(selection: EventSelection, explicitId = '', pickVariables = false) {
    this.active.get('event')?.abort();
    const controller = new AbortController();
    this.active.set('event', controller);
    const {signal} = controller;
    const {modelId, sourceDirectory} = this.state;
    const {fromNs, toNs, variables, label} = selection;
    this.patch({eventLink: {selection, busy:true}, error:'', notice:''});
    const request: Request = async (operation, args) => {
      signal.throwIfAborted();
      const result = await this.request(operation, args, signal);
      signal.throwIfAborted();
      if (result.status !== 'OK') throw new Error(result.message || '录制目录不完整，请刷新后重试。');
      return result;
    };
    try {
      if (variables.length > MAX_HISTORY_VARIABLES)
        throw new Error('此记录超过 ' + MAX_HISTORY_VARIABLES + ' 项查询上限，请从判读明细选择单项。');
      if (!selection.multiRecord) {
        this.applyEventTime(selection);
        if (variables.length) {
          const fallbackVariables: HistoryVariable[] = [];
          const seen = new Set<string>();
          for (const item of variables) {
            const telemetryId = String(item.telemetryId || '');
            const name = String(item.name || telemetryId || '');
            const id = telemetryId || name;
            if (!id) continue;
            const candidate: HistoryVariable = {
              id,
              telemetryId: telemetryId || id,
              recordingId: '',
              sourceId: '',
              referenceSourceId: item.sourceId || undefined,
              packetId: item.packetId || undefined,
              name,
            };
            const key = JSON.stringify([candidate.referenceSourceId ?? '', candidate.packetId ?? '', candidate.id, candidate.name]);
            if (seen.has(key)) continue;
            seen.add(key);
            fallbackVariables.push(candidate);
          }
          if (fallbackVariables.length) {
            this.patch({ selectedVariables: fallbackVariables, variableResolutionIssues: [], variableQuery: '' });
          }
        }
      }
      const {directory, id} = await findEventRecording(request, selection, sourceDirectory, explicitId);
      signal.throwIfAborted();
      if (!this.state.sourceDirectory && directory) this.patch({ sourceDirectory: directory });
      // For a command interval, reuse only an unambiguous selection from this recording.
      const sameSource = this.state.selectedSourceIds.length === 1 && this.state.selectedSourceIds[0] === id;
      const reuse = !pickVariables && !variables.length && selection.multiRecord && !this.state.variableResolutionIssues.length
        && (sameSource || !this.state.selectedSourceIds.length)
        && this.state.selectedVariables.every(v => !v.recordingId || v.recordingId === id);
      const targets = reuse ? this.state.selectedVariables.map(v => ({
        telemetryId:v.telemetryId || v.id, sourceId:v.referenceSourceId, packetId:v.packetId, name:v.name,
      })) : variables;
      if (!targets.length) {
        if (pickVariables) this.clearVariables();
        if (!sameSource || !this.state.variables.length) {
          this.patch({selectedSourceIds:[id], variables:[], variableResolutionIssues:[], variableQuery:''});
          await this.loadVariables([id]);
        }
        if (signal.aborted) return;
        if (selection.multiRecord) this.applyEventTime(selection, selection.commandMarkers);
        this.patch({eventLink:{selection}, notice:'已定位录制和时间，请选择要查看的遥测。'});
        return;
      }
      const columns = new Map<string, Column>();
      for (const variable of targets) {
        const column = await resolveColumn(request, directory, id, variable);
        columns.set(column.id, column);
      }
      signal.throwIfAborted();
      const args = {directory, sourceIds:[id], variableIds:[...columns.keys()], columns:[...columns.values()],
        fromNs, toNs, useRecordingProtocol:true, pixelWidth:1200, sampling:'raw', valueMode:'engineering'};
      const result = await this.request('query.open', args, signal);
      const queryId = result.queryId;
      if (!queryId) throw new Error('未能建立历史查询。');
      if (signal.aborted) {
        await this.call('query.close', {modelId, queryId}).catch(() => {});
        return;
      }
      const tab = queryTab(result, args, 'plot');
      const resolvedVariables = [...columns.values()].map(c => ({ ...c, name: c.name || c.telemetryId, sourceId: id }));
      tab.eventVariables = resolvedVariables;
      tab.queryVariables = resolvedVariables.map(item => ({ ...item }));
      tab.querySourceIds = [id];
      if (selection.commandMarkers.length) tab.commandMarkers = selection.commandMarkers;
      else tab.eventMarkers = selection.markers;
      tab.title = label + ' · ' + nsToLocalInput(selection.markers[0] ?? fromNs).slice(11,19);
      if (this.state.tabs.some(other => other.title === tab.title)) tab.title += ' #' + (++this.resultSequence);
      this.patch({eventLink:undefined, tabs:[...this.state.tabs, tab], activeTabId:tab.queryId,
        notice:result.reportWarning || result.message || '已打开历史曲线 · ' + columns.size + ' 项遥测'});
      this.applyTabConditions(tab);
    } catch (error) {
      if (!signal.aborted) this.patch({eventLink:{selection, issue:error instanceof Error ? error.message : String(error)}});
    } finally {
      if (this.active.get('event') === controller) this.active.delete('event');
    }
  }
  appendPending(variables: HistoryVariable[], context?: { fromNs?: string; toNs?: string; label?: string; sourceIds?: string[] }) {
    const map = new Map(this.state.pendingVariables.map(item => [variableKey(item), item]));
    for (const variable of variables) map.set(variableKey(variable), variable);
    const pendingContext = context ? { ...this.state.pendingContext, ...context,
      sourceIds: [...new Set([...(this.state.pendingContext?.sourceIds ?? []), ...(context.sourceIds ?? [])])],
    } : this.state.pendingContext;
    this.patch({ pendingVariables: [...map.values()], pendingContext,
      pendingError: pendingLimitMessage(map.size) });
  }
  removePending(variable: HistoryVariable) {
    this.removePendingKeys([variableKey(variable)]);
  }
  removePendingKeys(keys: string[]) {
    const remove = new Set(keys);
    const pendingVariables = this.state.pendingVariables.filter(item => !remove.has(variableKey(item)));
    this.patch({ pendingVariables, pendingContext: pendingVariables.length ? this.state.pendingContext : undefined,
      pendingError: pendingLimitMessage(pendingVariables.length) });
  }
  async confirmPending(selectedRecordingId?: string) {
    const pending = this.state.pendingVariables;
    if (!pending.length) return { added: 0, remaining: 0, issues: [] };
    const contextSourceIds = this.state.pendingContext?.sourceIds ?? [];
    if (contextSourceIds.length) {
      if (!this.state.sources.length) await this.loadSources();
      const matchesSourceContext = (source: Json) => {
        const identities = [source.id, source.recordingId, source.sessionId, source.databasePath]
          .filter((value): value is string => typeof value === 'string' && value.length > 0);
        return contextSourceIds.some(identity => identities.includes(identity));
      };
      const matchingSources = this.state.sources.filter(matchesSourceContext);
      const explicitlySelected = selectedRecordingId || this.state.pendingContext?.selectedSourceId;
      const selectedSource = explicitlySelected
        ? this.state.sources.find(source => String(source.id ?? source.recordingId ?? '') === explicitlySelected)
        : matchingSources.length === 1 ? matchingSources[0] : undefined;
      if (!selectedSource) {
        const reason = matchingSources.length > 1
          ? '事件关联了多个本地录制，请选择要查询的录制后确认。'
          : matchingSources.length === 0
            ? '事件中的录制身份未能匹配本地 SQLite 录制。请选择目录或明确选择对应录制后再确认。'
            : '请先选择事件关联的本地录制。';
        this.patch({ pendingError: reason, ...(selectedRecordingId ? { pendingContext: { ...this.state.pendingContext, selectedSourceId: selectedRecordingId } } : {}) });
        return { added: 0, remaining: pending.length, issues: [reason] };
      }
      const recordingId = String(selectedSource.id ?? selectedSource.recordingId ?? '');
      if (!recordingId) {
        const reason = '所选本地录制没有有效的 recordingId。';
        this.patch({ pendingError: reason });
        return { added: 0, remaining: pending.length, issues: [reason] };
      }
      if (this.state.selectedSourceIds.length !== 1 || this.state.selectedSourceIds[0] !== recordingId) {
        await this.setSelectedSources([recordingId]);
        if (this.state.error || !this.state.variables.length) {
          const reason = this.state.error || '所选本地录制没有可用遥测参数。';
          this.patch({ pendingError: reason });
          return { added: 0, remaining: pending.length, issues: [reason] };
        }
      }
    }
    const available = this.state.variables;
    const hasLoadedSources = this.state.selectedSourceIds.length > 0 && available.length > 0;
    const selectedIssues: string[] = [];
    const remainingKeys = new Set<string>();
    const allDraftItems = [...this.state.selectedVariables, ...pending];
    const resolutions = hasLoadedSources ? resolveVariables(allDraftItems, available)
      : allDraftItems.map(variable => ({ variable, value: variable, issue: '' }));
    const selectedCount = this.state.selectedVariables.length;
    const existingKeys = new Set(this.state.selectedVariables.map(variableKey));
    const chosen = new Map<string, HistoryVariable>();
    const pendingIssues: string[] = [];
    let added = 0;
    for (const result of resolutions.slice(0, selectedCount)) {
      const { variable: item } = result;
      const selected = result.value ?? item;
      chosen.set(variableKey(selected), selected);
      if (result.issue) {
        if (!selectedIssues.includes(result.issue)) selectedIssues.push(result.issue);
      }
    }
    for (const result of resolutions.slice(selectedCount)) {
      const { variable: item } = result;
      const originalKey = variableKey(item);
      if (result.issue) {
        remainingKeys.add(originalKey);
        if (!pendingIssues.includes(result.issue)) pendingIssues.push(result.issue);
        continue;
      }
      const selected = result.value ?? item;
      const key = variableKey(selected);
      if (existingKeys.has(originalKey)) continue;
      const wasAlreadyChosen = chosen.has(key);
      if (!wasAlreadyChosen) chosen.set(key, selected);
      if (!wasAlreadyChosen && chosen.size > MAX_HISTORY_VARIABLES) {
        chosen.delete(key);
        remainingKeys.add(originalKey);
        continue;
      }
      if (!wasAlreadyChosen) added++;
    }
    const remaining = pending.filter(item => remainingKeys.has(variableKey(item)));
    const allIssues = hasLoadedSources ? selectedIssues : this.state.variableResolutionIssues;
    const capacityIssue = remaining.length && chosen.size >= MAX_HISTORY_VARIABLES
      ? `已达到 ${MAX_HISTORY_VARIABLES} 个变量上限，还有 ${remaining.length} 项保留待确认。` : '';
    this.patch({ selectedVariables: [...chosen.values()], variableResolutionIssues: allIssues,
      pendingError: pendingIssues[0] ?? capacityIssue,
      variableQuery: '',
      ...(this.state.pendingContext?.fromNs ? { queryFrom: nsToLocalInput(this.state.pendingContext.fromNs), exactFromNs: this.state.pendingContext.fromNs } : {}),
      ...(this.state.pendingContext?.toNs ? { queryTo: nsToLocalInput(this.state.pendingContext.toNs), exactToNs: this.state.pendingContext.toNs } : {}),
      pendingVariables: remaining, pendingContext: remaining.length ? this.state.pendingContext : undefined });
    return { added, remaining: remaining.length, issues: [...new Set([...allIssues, ...pendingIssues])] };
  }
  private draftVariableCandidates() {
    return this.state.variables;
  }
  saveTemplate(name: string) {
    const templates = [...this.state.templates, { name,
      variables: this.state.selectedVariables, sampling: this.state.sampling, valueMode: this.state.draftValueMode }];
    this.patch({ templates }); this.persistTemplates();
  }
  async loadTemplate(index: number) {
    const template = this.state.templates[index]; if (!template) return;
    const sourceIds = [...new Set(template.variables.map(item => item.recordingId ?? '').filter(Boolean))];
    this.patch({ sampling: template.sampling, draftValueMode: template.valueMode ?? 'engineering',
      selectedVariables: template.variables, selectedSourceIds: [], variables: [], variableResolutionIssues: [],
      variableQuery: '', exactFromNs: undefined, exactToNs: undefined });
    await this.loadSources();
    if (sourceIds.length > MAX_HISTORY_VARIABLES) {
      this.patch({ error: `模板包含 ${sourceIds.length} 个来源，超过一次查询的 ${MAX_HISTORY_VARIABLES} 个来源上限。` });
      return;
    }
    const availableSourceIds = new Set(this.state.sources.map(source => String(source.id ?? '')));
    const missingSourceIds = sourceIds.filter(sourceId => !availableSourceIds.has(sourceId));
    const selectedSourceIds = sourceIds.filter(sourceId => availableSourceIds.has(sourceId));
    if (selectedSourceIds.length) await this.setSelectedSources(selectedSourceIds);
    if (missingSourceIds.length) this.patch({ error: `模板中 ${missingSourceIds.length} 个来源当前不可用。变量仍保留在草稿中，请选择可用来源后核对。` });
    else if (!selectedSourceIds.length) this.patch({ notice: '模板变量已载入，请选择来源并核对参数。' });
  }
  appendTemplateVariables(references: HistoryTemplateReference[]) {
    const originalCount = this.state.selectedVariables.length;
    const candidates = this.draftVariableCandidates();
    const ids = [...new Map(references.map(reference => {
      const id = reference.id.trim();
      const existing = this.state.selectedVariables.find(variable => variable.telemetryId === id || variable.id === id);
      const found = candidates.filter(variable => variable.telemetryId === id || variable.id === id);
      const match = found.length === 1 ? found[0] : undefined;
      const placeholder: HistoryVariable = { id, telemetryId: id, recordingId: '', sourceId: '',
        name: reference.name?.trim() || match?.name || id, unit: reference.unit ?? match?.unit,
      };
      return [id, match ?? (found.length > 1 ? undefined : existing) ?? placeholder] as const;
    })).values()].filter(variable => variable.id);
    const already = new Set(this.state.selectedVariables.map(variableKey));
    const additions = resolveVariables(ids, candidates).filter(result => !already.has(variableKey(result.value ?? result.variable)));
    const selected = [...this.state.selectedVariables];
    const issues = [...this.state.variableResolutionIssues];
    let skipped = 0;
    for (const result of additions) {
      if (selected.length >= MAX_HISTORY_VARIABLES) { skipped++; continue; }
      const variable = result.value ?? result.variable;
      selected.push(variable);
      if (result.issue && !issues.includes(result.issue)) issues.push(result.issue);
    }
    const added = selected.length - originalCount;
    const summary = `从监视模板导入：新增 ${added} 项，跳过重复 ${ids.length - additions.length} 项${skipped ? `，超过 ${MAX_HISTORY_VARIABLES} 项上限，另有 ${skipped} 项未加入` : ''}${issues.length ? '。部分变量需在当前来源中重新匹配。' : '。'}`;
    this.patch({ selectedVariables: selected, variableResolutionIssues: issues,
      error: issues[0] ?? (skipped ? `监视模板还有 ${skipped} 项变量受查询上限限制，未加入。` : ''),
      notice: summary });
    return { added, skipped, issues };
  }
  applyQueryTemplate(document: Json) {
    if (!document || document.type !== 'history_query' || !Array.isArray(document.telemetry_ids))
      throw new Error('所选文件不是 VTM 历史查询模板。');
    const ids = [...new Set(document.telemetry_ids.map((value: unknown) => String(value ?? '').trim()).filter(Boolean))];
    if (ids.length > MAX_HISTORY_VARIABLES) throw new Error(`查询模板超过 ${MAX_HISTORY_VARIABLES} 个变量。`);
    const candidates = this.draftVariableCandidates();
    const extensions = Array.isArray(document.vtsuite_variables) ? document.vtsuite_variables.filter((value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
      && typeof (value as Json).id === 'string'
      && typeof (value as Json).recordingId === 'string'
      && ids.includes(String((value as Json).telemetryId ?? (value as Json).id))) as HistoryVariable[] : [];
    const requested = extensions.length ? extensions : ids.map(id => {
      const matches = candidates.filter(item => item.id === id || item.telemetryId === id);
      const match = matches.length === 1 ? matches[0] : undefined;
      return { id, telemetryId: id, name: String(match?.name ?? id), unit: match?.unit,
        sourceId: '', recordingId: '' };
    });
    const resolutions = resolveVariables(requested, candidates);
    const variables = resolutions.map(result => result.value ?? result.variable);
    const issues = resolutions.map(result => result.issue).filter(Boolean);
    const sampling = document.sampling === 'second' ? 'second' : 'raw';
    const valueMode = document.value_mode === 'raw' ? 'raw'
      : document.value_mode === 'both' ? 'both' : 'engineering';
    this.patch({ selectedVariables: variables, variableResolutionIssues: issues,
      variableQuery: '', sampling, draftValueMode: valueMode, error: issues[0] ?? '',
      notice: `查询模板已载入 ${variables.length} 项变量。` });
    return { imported: variables.length, issues };
  }
  removeTemplate(index: number) { const templates = this.state.templates.filter((_, position) => position !== index); this.patch({ templates }); this.persistTemplates(); }
  windowSnapshot() {
    const { sourceDirectory, selectedSourceIds, selectedVariables, variableQuery, queryFrom, queryTo,
      exactFromNs, exactToNs, commandDraft, draftValueMode, sampling, activeTabId, pendingVariables, pendingContext,
      templates, tabs } = this.state;
    return { sourceDirectory, selectedSourceIds, selectedVariables, variableQuery, queryFrom, queryTo,
      exactFromNs, exactToNs, commandDraft, draftValueMode, sampling, activeTabId, pendingVariables, pendingContext, templates,
      tabs: tabs.filter(tab => !tab.borrowedFigure).map(tab => ({
        ...tab, rows: [], pages: [], pageIndex: 0, nextCursor: undefined, hasMore: true, selectedCells: [],
        plotSeries: undefined, rawPacket: undefined, loading: false, loadingPlot: false, error: '',
      })) };
  }
  releaseWindow() {
    // The incoming owner needs the existing native handles. selectModel would close them.
    this.cancelAll();
    this.state = defaultState(this.state.modelId);
    this.resultSequence = 0;
    this.emit();
  }
  restoreWindow(snapshot: ReturnType<HistoryController['windowSnapshot']>) {
    const { tabs, activeTabId } = snapshot;
    const active = tabs.find(tab => historyTabKey(tab) === activeTabId) ?? tabs.at(-1);
    this.resultSequence = tabs.length;
    this.patch({ ...snapshot, modelId: this.state.modelId, activeTabId: active ? historyTabKey(active) : '' });
    this.persistTemplates();
    void this.loadSources(snapshot.sourceDirectory, undefined, { preserve: true });
  }
  private persistTemplates() {
    try { localStorage.setItem(`vtsuite.history.templates.${this.state.modelId || 'workstation'}`, JSON.stringify(this.state.templates)); } catch { /* local template storage is optional */ }
  }
  restoreTemplates() {
    try { const raw = localStorage.getItem(`vtsuite.history.templates.${this.state.modelId || 'workstation'}`);
      if (raw) this.patch({ templates: JSON.parse(raw) }); } catch { this.patch({ templates: [] }); }
  }
  cancelAll() { this.requestEpoch++; for (const controller of this.active.values()) controller.abort(); this.active.clear(); }
  dispose() {
    for (const tab of this.state.tabs) if (tab.borrowedFigure) void this.borrowedRelease(tab);
    this.cancelAll(); this.listeners.clear();
  }
}
