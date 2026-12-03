import type { HistoryCall, HistoryResult } from './remote.js';
import type { HistoryFigure } from './history-figures.js';

export type Json = Record<string, any>;
export type HistorySourceType = 'native' | 'tdm' | 'current';
export type HistoryValueMode = 'raw' | 'engineering' | 'both';
export type HistorySampling = 'raw' | 'second';
export const MAX_HISTORY_VARIABLES = 100;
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
    vtsuite_variables: variables.map(({ id, telemetryId, name, unit, group, sourceId, sourceType, referenceSourceId, packetId }) =>
      ({ id, telemetryId, name, unit, group, sourceId, sourceType, referenceSourceId, packetId })),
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
  name: string;
  unit?: string;
  group?: string;
  sourceId: string;
  sourceType: HistorySourceType;
  referenceSourceId?: string;
  packetId?: string;
  [key: string]: any;
}

export interface HistoryColumn {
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
  sequence?: string;
  frame?: number;
  frameId?: string;
  timeSegment?: string;
  values: Record<string, Json | undefined>;
}

export interface HistoryQueryTab {
  figure?: HistoryFigure;
  queryId: string;
  title: string;
  sourceType: HistorySourceType;
  sourceIds: string[];
  fromNs: string;
  toNs: string;
  columns: HistoryColumn[];
  rows: HistoryRow[];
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
  loading: boolean;
  loadingPlot: boolean;
  error: string;
  selectedCells: { row: number; variableId: string }[];
  rawPacket?: Json;
}

export interface HistoryState {
  modelId: string;
  settings: { dsn: string; user: string; timeZone: string; hasPassword: boolean };
  settingsLoaded: boolean;
  diagnostics?: Json;
  sources: Json[];
  sourceType: HistorySourceType;
  protocolHash: string;
  currentVariables: HistoryVariable[];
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
  pendingVariables: HistoryVariable[];
  pendingError: string;
  pendingContext?: { fromNs?: string; toNs?: string; label?: string };
  templates: { name: string; sourceType: HistorySourceType; variables: HistoryVariable[]; sampling: HistorySampling; valueMode?: HistoryValueMode }[];
}

const now = () => new Date();
export function nsToLocalInput(ns?: string, fallback = now()) {
  const date = ns && /^\d+$/.test(ns) ? new Date(Number(BigInt(ns) / 1_000_000n)) : fallback;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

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
    settings: { dsn: '', user: '', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, hasPassword: false },
    settingsLoaded: false, sources: [], sourceType: 'native', protocolHash: '', currentVariables: [], selectedSourceIds: [], variables: [],
    variableQuery: '', selectedVariables: [], variableResolutionIssues: [], queryFrom: nsToLocalInput(String(start.getTime() * 1_000_000), start),
    queryTo: nsToLocalInput(String(end.getTime() * 1_000_000), end), draftValueMode: 'engineering',
    sampling: 'raw', loading: '', error: '', notice: '', tabs: [], activeTabId: '',
    pendingVariables: [], pendingError: '', templates: [],
  };
}

function queryTab(result: HistoryResult, request: Json): HistoryQueryTab {
  const fromNs = String(result.fromNs ?? request.fromNs ?? '');
  const toNs = String(result.toNs ?? request.toNs ?? '');
  const sourceIds = Array.isArray(result.sourceIds) ? result.sourceIds.map(String) : request.sourceIds.map(String);
  const columns: HistoryColumn[] = result.columns ?? request.columns ?? [];
  return {
    queryId: String(result.queryId), title: `${columns.length} 项 · ${sourceIds.length} 个来源 · ${nsToLocalInput(fromNs)}`,
    sourceType: request.sourceType, sourceIds, fromNs, toNs, columns, rows: result.rows ?? [],
    nextCursor: result.nextCursor == null ? undefined : String(result.nextCursor),
    hasMore: result.hasMore === true, totalRows: result.totalRows == null ? undefined : String(result.totalRows),
    warnings: result.warnings ?? [], diagnostics: result.diagnostics ?? [], valueMode: request.valueMode ?? 'engineering',
    sampling: request.sampling ?? 'raw', plotType: 'time', loading: false, loadingPlot: false, error: '',
    selectedCells: [], view: 'table',
  };
}

function mergeRows(existing: HistoryRow[], incoming: HistoryRow[]) {
  const keys = new Set(existing.map(row => row.rowId ?? JSON.stringify([row.timeNs, row.session, row.sequence, row.frame, row.source, row.channel])));
  return [...existing, ...incoming.filter(row => !keys.has(row.rowId ?? JSON.stringify([row.timeNs, row.session, row.sequence, row.frame, row.source, row.channel])))];
}

export function historyVariableKey(variable: HistoryVariable) {
  return JSON.stringify([variable.sourceType, variable.sourceId, variable.id, variable.referenceSourceId ?? '', variable.packetId ?? '']);
}

const variableKey = historyVariableKey;

function resolveVariable(variable: HistoryVariable, available: HistoryVariable[]) {
  const exact = available.filter(candidate => variableKey(candidate) === variableKey(variable));
  if (exact.length === 1) return { value: exact[0], issue: '' };

  const matches = available.filter(candidate => {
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
    const message = `遥测 ${id} 来自多个来源或分包，但 Oracle 目录只提供归档来源和裸遥测 ID，无法安全映射。请移除不需要的待选项后再确认。`;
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
  private active = new Map<string, AbortController>();
  constructor(private readonly call: HistoryCall, modelId = '') { this.state = defaultState(modelId); }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  patch(patch: Partial<HistoryState>) { this.state = { ...this.state, ...patch }; this.emit(); }
  private emit() { for (const listener of this.listeners) listener(); }
  selectModel(modelId: string) {
    if (modelId === this.state.modelId) return;
    const previousModelId = this.state.modelId;
    for (const tab of this.state.tabs) {
      void this.call('query.close', { ...(previousModelId ? { modelId: previousModelId } : {}), queryId: tab.queryId })
        .catch(() => {});
    }
    this.cancelAll();
    this.state = defaultState(modelId);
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
  async loadSettings() {
    const modelId = this.state.modelId;
    return this.run('连接设置', async () => {
      const result = await this.request('settings.get');
      if (this.state.modelId !== modelId) return;
      this.patch({ settings: { dsn: result.dsn ?? '', user: result.user ?? '', timeZone: result.timeZone ?? this.state.settings.timeZone, hasPassword: result.hasPassword === true }, settingsLoaded: true });
    });
  }
  async saveSettings(draft: { dsn: string; user: string; password: string; timeZone: string }) {
    await this.run('保存 Oracle 设置', async () => {
      const previous = this.state.settings;
      const result = await this.request('settings.save', draft);
      const changedConnection = previous.dsn !== (result.dsn ?? draft.dsn.trim())
        || previous.user !== (result.user ?? draft.user.trim())
        || previous.timeZone !== (result.timeZone ?? draft.timeZone.trim());
      if (changedConnection) {
        for (const tab of this.state.tabs) {
          void this.request('query.close', { queryId: tab.queryId }).catch(() => {});
        }
      }
      this.patch({ settings: { dsn: result.dsn ?? draft.dsn.trim(), user: result.user ?? draft.user.trim(),
        timeZone: result.timeZone ?? draft.timeZone.trim(), hasPassword: result.hasPassword === true },
        diagnostics: undefined, sources: [], variables: [], selectedSourceIds: [],
        ...(changedConnection ? { tabs: [], activeTabId: '' } : {}),
        notice: 'Oracle 连接设置已保存。' });
    });
  }
  async diagnose(draft: { dsn: string; user: string; password: string; timeZone: string }) {
    await this.run('检查 Oracle 连接', async () => {
      const result = await this.request('settings.diagnose', draft);
      this.patch({ diagnostics: result, notice: result.connected || result.ok ? 'Oracle 只读连接正常。' : '' });
    });
  }
  async loadSources(sourceType = this.state.sourceType) {
    const requestId = ++this.requestEpoch;
    this.active.get('sources')?.abort();
    this.active.get('variables')?.abort();
    const controller = new AbortController();
    this.active.set('sources', controller);
    this.patch({ sourceType, loading: '来源目录', error: '', sources: [], selectedSourceIds: [], variables: [], variableResolutionIssues: [], pendingError: '' });
    try {
      const first = await this.request('sources.list', { sourceType,
        ...(sourceType === 'current' ? { protocolHash: this.state.protocolHash } : {}), limit: 500 }, controller.signal);
      if (requestId !== this.requestEpoch) return;
      const sources: Json[] = [...(first.sources ?? first.items ?? [])];
      let offset = first.nextOffset;
      while (offset !== undefined && offset !== null) {
        const page = await this.request('sources.list', { sourceType, offset, limit: 500,
          ...(sourceType === 'current' ? { protocolHash: this.state.protocolHash } : {}) }, controller.signal);
        if (requestId !== this.requestEpoch) return;
        sources.push(...(page.sources ?? page.items ?? []));
        if (page.nextOffset === offset) throw new Error('历史来源目录分页没有前进。');
        offset = page.nextOffset;
      }
      this.patch({ sources, selectedSourceIds: sourceType === 'tdm' && sources[0] ? [String(sources[0].id)] : [] });
      if (sourceType === 'tdm' && sources[0]) await this.loadVariables([String(sources[0].id)], sourceType);
    } catch (error) {
      if (!controller.signal.aborted) this.patch({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (this.active.get('sources') === controller) this.active.delete('sources');
      if (this.state.loading === '来源目录') this.patch({ loading: '' });
    }
  }
  async setSourceType(sourceType: HistorySourceType) {
    if (sourceType === 'current' && !this.state.protocolHash) {
      this.patch({ error: '当前遥测协议不可用，请从归档录制中查询。' });
      return;
    }
    await this.loadSources(sourceType);
  }
  setSelectedSources(ids: string[]) {
    const sourceType = this.state.sourceType;
    const distinctIds = [...new Set(ids)];
    if (sourceType === 'tdm' && distinctIds.length > 1) {
      this.patch({ error: '旧 TDM 查询一次只能选择一个试验。' });
      return;
    }
    if (distinctIds.length > MAX_HISTORY_VARIABLES) {
      this.patch({ error: `一次最多选择 ${MAX_HISTORY_VARIABLES} 个来源。` });
      return;
    }
    const selectedSourceIds = distinctIds;
    this.patch({ selectedSourceIds, variables: [], variableResolutionIssues: [], variableQuery: '', exactFromNs: undefined, exactToNs: undefined, pendingError: '' });
    return this.loadVariables(selectedSourceIds, sourceType);
  }
  async loadVariables(sourceIds = this.state.selectedSourceIds, sourceType = this.state.sourceType) {
    const requestId = ++this.requestEpoch;
    this.active.get('variables')?.abort();
    if (!sourceIds.length) { this.patch({ variables: [] }); return; }
    const controller = new AbortController();
    this.active.set('variables', controller);
    this.patch({ loading: '参数目录', error: '' });
    try {
      const pages = await Promise.all(sourceIds.map(async sourceId => {
        const collected: HistoryVariable[] = [];
        let offset: number | undefined | null = 0;
        while (offset !== null) {
          const page = await this.request('variables.list', { sourceType, sourceId, offset, limit: 500 }, controller.signal);
          collected.push(...(page.variables ?? page.items ?? []));
          const next = page.nextOffset;
          if (next === undefined || next === null) break;
          if (next === offset) throw new Error('历史参数目录分页没有前进。');
          offset = Number(next);
          if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('历史参数目录分页位置无效。');
        }
        return collected;
      }));
      if (requestId !== this.requestEpoch) return;
      const variables = pages.flat() as HistoryVariable[];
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
      if (!controller.signal.aborted) this.patch({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (this.active.get('variables') === controller) this.active.delete('variables');
      if (this.state.loading === '参数目录') this.patch({ loading: '' });
    }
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
  removeVariable(variable: HistoryVariable) { this.toggleVariable(variable); }
  clearVariables() { this.patch({ selectedVariables: [], variableResolutionIssues: [] }); }
  async openQuery() {
    const state = this.state;
    if (!state.selectedSourceIds.length) { this.patch({ error: '请选择录制或 TDM 试验。' }); return; }
    if (!state.selectedVariables.length) { this.patch({ error: '请至少选择一个查询参数。' }); return; }
    if (state.variableResolutionIssues.length) {
      this.patch({ error: state.variableResolutionIssues[0] });
      return;
    }
    const request: Json = {
      sourceType: state.sourceType, sourceIds: state.selectedSourceIds,
      variableIds: [...new Set(state.selectedVariables.map(item => item.id))],
      fromNs: state.exactFromNs ?? localInputToNs(state.queryFrom),
      toNs: state.exactToNs ?? localInputToNs(state.queryTo, true),
      valueMode: state.draftValueMode, sampling: state.sampling, firstPageSize: 100,
      ...(state.sourceType === 'current' ? { protocolHash: state.protocolHash } : {}),
      columns: state.selectedVariables.map(item => ({ id: item.id, telemetryId: item.telemetryId, name: item.name, unit: item.unit })),
    };
    const controller = new AbortController();
    const id = 'open:' + Math.random().toString(36).slice(2);
    this.active.set(id, controller);
    await this.run('建立只读查询', async () => {
      const result = await this.request('query.open', request, controller.signal);
      const tab = queryTab(result, request);
      this.patch({ tabs: [...this.state.tabs, tab], activeTabId: tab.queryId, notice: `已冻结 ${tab.sourceIds.length} 个来源的查询范围。` });
    });
    this.active.delete(id);
  }
  async loadMore(queryId = this.state.activeTabId) {
    const tab = this.state.tabs.find(item => item.queryId === queryId);
    if (!tab || !tab.hasMore || tab.loading) return;
    this.updateTab(queryId, { loading: true, error: '' });
    const key = queryId + ':page', controller = new AbortController();
    this.active.set(key, controller);
    try {
      const result = await this.request('query.page', { queryId, afterCursor: tab.nextCursor,
        limit: 250, valueMode: tab.valueMode, sampling: tab.sampling }, controller.signal);
      if (controller.signal.aborted || this.active.get(key) !== controller) return;
      this.updateTab(queryId, { rows: mergeRows(tab.rows, result.rows ?? []),
        nextCursor: result.nextCursor == null ? undefined : String(result.nextCursor),
        hasMore: result.hasMore === true, totalRows: result.totalRows == null ? tab.totalRows : String(result.totalRows),
        loading: false, warnings: result.warnings ?? tab.warnings });
    } catch (error) {
      if (!controller.signal.aborted) this.updateTab(queryId, { loading: false, error: error instanceof Error ? error.message : String(error) });
    } finally { if (this.active.get(key) === controller) this.active.delete(key); }
  }
  async loadPlot(queryId = this.state.activeTabId, mode?: HistoryQueryTab['plotType'], pixelWidth?: number) {
    const tab = this.state.tabs.find(item => item.queryId === queryId); if (!tab) return;
    const width = Math.max(240, Math.min(2000, Math.round(pixelWidth ?? (typeof window === 'undefined' ? 1200 : window.innerWidth))));
    this.updateTab(queryId, { loadingPlot: true, error: '', ...(mode ? { plotType: mode } : {}) });
    const key = queryId + ':plot';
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
      this.updateTab(queryId, { loadingPlot: false, plotSeries: series });
    } catch (error) {
      if (!signal.signal.aborted) this.updateTab(queryId, { loadingPlot: false, error: error instanceof Error ? error.message : String(error) });
    } finally { if (this.active.get(key) === signal) this.active.delete(key); }
  }
  async inspectSample(queryId: string, variableId: string, targetNs: string) {
    const tab = this.state.tabs.find(item => item.queryId === queryId); if (!tab) return;
    return this.request('query.sample', { queryId, variableId, targetNs });
  }
  async loadPacket(queryId: string, row: HistoryRow) {
    if (!row.session || !row.sequence) { this.patch({ error: '该样本没有可追溯的物理包身份。' }); return; }
    try {
      const result = await this.request('query.packet', { queryId, sessionId: row.session, sequence: row.sequence });
      this.updateTab(queryId, { rawPacket: result });
    } catch (error) { this.updateTab(queryId, { error: error instanceof Error ? error.message : String(error) }); }
  }
  async setValueMode(queryId: string, valueMode: HistoryValueMode) {
    this.updateTab(queryId, { valueMode });
    const tab = this.state.tabs.find(item => item.queryId === queryId);
    if (tab?.plotSeries) await this.loadPlot(queryId);
  }
  async setSampling(queryId: string, sampling: HistorySampling) {
    this.active.get(queryId + ':page')?.abort();
    this.updateTab(queryId, { sampling, rows: [], nextCursor: undefined, hasMore: true, loading: false, totalRows: undefined });
    await this.loadMore(queryId);
  }
  updateTab(queryId: string, update: Partial<HistoryQueryTab>) {
    this.patch({ tabs: this.state.tabs.map(tab => tab.queryId === queryId ? { ...tab, ...update } : tab) });
  }
  activateTab(queryId: string) { this.patch({ activeTabId: queryId }); }
  setTabView(queryId: string, view: HistoryQueryTab['view']) { this.updateTab(queryId, { view }); }
  setPlotType(queryId: string, plotType: HistoryQueryTab['plotType']) { this.updateTab(queryId, { plotType }); }
  async closeTab(queryId: string) {
    this.active.get(queryId + ':page')?.abort(); this.active.get(queryId + ':plot')?.abort();
    await this.request('query.close', { queryId }).catch(() => {});
    const tabs = this.state.tabs.filter(tab => tab.queryId !== queryId);
    this.patch({ tabs, activeTabId: this.state.activeTabId === queryId ? tabs.at(-1)?.queryId ?? '' : this.state.activeTabId });
  }
  appendPending(variables: HistoryVariable[], context?: { fromNs?: string; toNs?: string; label?: string }) {
    const map = new Map(this.state.pendingVariables.map(item => [variableKey(item), item]));
    for (const variable of variables) map.set(variableKey(variable), variable);
    this.patch({ pendingVariables: [...map.values()], pendingContext: context ? { ...this.state.pendingContext, ...context } : this.state.pendingContext,
      pendingError: map.size > MAX_HISTORY_VARIABLES
        ? `待加入变量共 ${map.size} 项，查询上限为 ${MAX_HISTORY_VARIABLES} 项。未处理项会保留在待确认列表。` : '' });
  }
  removePending(variable: HistoryVariable) {
    const key = variableKey(variable);
    const pendingVariables = this.state.pendingVariables.filter(item => variableKey(item) !== key);
    this.patch({ pendingVariables, pendingError: pendingVariables.length > MAX_HISTORY_VARIABLES ? this.state.pendingError : '' });
  }
  confirmPending() {
    const pending = this.state.pendingVariables;
    if (!pending.length) return { added: 0, remaining: 0, issues: [] };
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
  setCurrentProtocolContext(context?: { protocolHash: string; variables: Json[] }) {
    const currentVariables = (context?.variables ?? []).map(variable => ({
      id: String(variable.id ?? variable.telemetryId ?? ''), name: String(variable.name ?? variable.id ?? ''),
      unit: variable.unit ? String(variable.unit) : undefined,
      sourceId: '', sourceType: 'current' as const,
    })).filter(variable => variable.id);
    const protocolHash = context?.protocolHash ?? '';
    this.patch({ currentVariables, protocolHash });
  }
  private draftVariableCandidates() {
    return this.state.variables.length ? this.state.variables : this.state.currentVariables.map(variable => ({
      ...variable, sourceId: '', sourceType: this.state.sourceType,
    }));
  }
  saveTemplate(name: string) {
    const templates = [...this.state.templates, { name, sourceType: this.state.sourceType,
      variables: this.state.selectedVariables, sampling: this.state.sampling, valueMode: this.state.draftValueMode }];
    this.patch({ templates }); this.persistTemplates();
  }
  async loadTemplate(index: number) {
    const template = this.state.templates[index]; if (!template) return;
    const sourceIds = [...new Set(template.variables.map(item => item.sourceId).filter(Boolean))];
    this.patch({ sampling: template.sampling, draftValueMode: template.valueMode ?? 'engineering', sourceType: template.sourceType,
      selectedVariables: template.variables, selectedSourceIds: [], variables: [], variableResolutionIssues: [],
      variableQuery: '', exactFromNs: undefined, exactToNs: undefined });
    await this.loadSources(template.sourceType);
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
      const placeholder: HistoryVariable = { id, telemetryId: id,
        name: reference.name?.trim() || match?.name || id, unit: reference.unit ?? match?.unit,
        sourceId: '', sourceType: this.state.sourceType };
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
      && typeof (value as Json).id === 'string' && typeof (value as Json).sourceId === 'string'
      && ['native', 'tdm', 'current'].includes(String((value as Json).sourceType))
      && ids.includes(String((value as Json).telemetryId ?? (value as Json).id))) as HistoryVariable[] : [];
    const requested = extensions.length ? extensions : ids.map(id => {
      const matches = candidates.filter(item => item.id === id || item.telemetryId === id);
      const match = matches.length === 1 ? matches[0] : undefined;
      return { id, telemetryId: id, name: String(match?.name ?? id), unit: match?.unit,
        sourceId: '', sourceType: this.state.sourceType };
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
  private persistTemplates() {
    try { localStorage.setItem(`vtsuite.history.templates.${this.state.modelId || 'workstation'}`, JSON.stringify(this.state.templates)); } catch { /* local template storage is optional */ }
  }
  restoreTemplates() {
    try { const raw = localStorage.getItem(`vtsuite.history.templates.${this.state.modelId || 'workstation'}`);
      if (raw) this.patch({ templates: JSON.parse(raw) }); } catch { this.patch({ templates: [] }); }
  }
  cancelAll() { this.requestEpoch++; for (const controller of this.active.values()) controller.abort(); this.active.clear(); }
  dispose() { this.cancelAll(); this.listeners.clear(); }
}
