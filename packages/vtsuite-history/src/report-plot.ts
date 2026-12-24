import { criterionCurves, type CurvePoint } from '../../vtsuite-library-ui/src/criterion-curves.js';
import type { HistoricalPlotPoint, HistoricalPlotSeries } from './history-plot.js';
import { reportVerdictLabels } from '../../vtsuite-library-ui/src/report-types.js';
import type { RenderReportPlot, ReportItem, ReportRun, ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';
import type { HistoryCall, HistoryResult } from './remote.js';
import { decodeHistoryViewport } from './history-viewport.js';
import { paintReportPng, reportDate } from './report-plot-png.js';

type FigureSeries = HistoricalPlotSeries & {rawOnly?:boolean; computed?:boolean; stepped?:boolean};
const keyOf = (v: ReportVariable) => JSON.stringify([v.sourceId ?? '', v.packetId ?? '', v.telemetryId]);
type Column = ReportVariable & {id: string; recordingId: string; referenceSourceId?: string; isState?: boolean};
type Request = (operation: string, args: Record<string, unknown>) => Promise<HistoryResult>;

function margin(value = 5) {
  const ns = Math.round(value * 1e9);
  if (ns < 0 || !Number.isSafeInteger(ns)) throw new Error('出图时间余量无效。');
  return BigInt(ns);
}

export function reportWindow(item: ReportItem) {
  if (!item.startNs || !item.endNs || !/^\d+$/.test(item.startNs) || !/^\d+$/.test(item.endNs))
    throw new Error(item.plotOnly ? '缺少绘图时间，无法出图。' : '缺少判读时间，无法出图。');
  const start = BigInt(item.startNs), end = BigInt(item.endNs);
  if (start > end) throw new Error('结束时间早于开始时间。');
  // History uses a half-open interval. Include the terminal sample even with zero padding.
  const padding = item.plotOnly ? 0 : 5;
  const from = start - margin(item.options?.beforeSec ?? padding), to = end + margin(item.options?.afterSec ?? padding) + 1n;
  return {start, end, from, to};
}

async function resolveColumn(request: Request, directory: string, recordingId: string, variable: ReportVariable) {
  const keyword = variable.telemetryId.trim();
  if (!keyword) throw new Error('查询变量缺少遥测 ID。');
  let offset = 0;
  const matches: Column[] = [];
  for (;;) {
    const result = await request('variables.list', {
      directory, recordingId, useRecordingProtocol: true, keyword, offset, limit: 500,
    });
    for (const candidate of (result.variables ?? result.items ?? []) as Column[]) {
      if (candidate.recordingId !== recordingId) throw new Error('遥测目录与本次录制不符。');
      if (candidate.id !== keyword && candidate.telemetryId !== keyword) continue;
      if (variable.sourceId && variable.sourceId !== candidate.referenceSourceId) continue;
      if (variable.packetId && variable.packetId !== candidate.packetId) continue;
      matches.push(candidate);
    }
    if (result.nextOffset == null) break;
    if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset) throw new Error('遥测目录分页无效。');
    offset = result.nextOffset;
  }
  if (!matches.length) throw new Error('录制协议中未找到遥测 ' + keyword + '，请核对来源和分包。');
  if (matches.length !== 1) throw new Error('录制协议中遥测 ' + keyword + ' 有多个匹配项，请指定来源和分包。');
  return matches[0];
}

// Viewport points may be the minima/maxima of independent time buckets. Use
// full-resolution rows from the *same frozen query* before doing arithmetic.
async function computedSeries(request:Request, queryId:string, recordingId:string, item:ReportItem,
    bindings:Map<string,Column>, series:FigureSeries[], window:ReturnType<typeof reportWindow>, warnings:Set<string>) {
  const calculations = item.calculations ?? [];
  if (!calculations.length || !item.options?.curveMode || item.options.curveMode === 'inputs') return series;
  const idOf = (v:ReportVariable) => bindings.get(keyOf(v))!.id;
  const required = new Set(calculations.flatMap(calc => calc.inputs.map(idOf)));
  const samples = new Map<string,CurvePoint[]>([...required].map(id => [id, []]));
  const breaks = new Map(series.map(s => [s.variableId, new Set((s.points as HistoricalPlotPoint[])
    .filter(p => p.breakBefore).map(p => p.receiveNs))]));
  // Keep the epoch out of floating-point arithmetic while retaining whole-ms age tests.
  const origin = window.from / 1000000n * 1000000n;
  const cursors = new Set<string>();
  let cursor = '';
  for (;;) {
    const page = await request('query.page', {queryId, sampling:'raw', valueMode:'decoded', limit:500,
      deferTotal:true, afterCursor:cursor});
    if (page.queryId !== queryId || !Array.isArray(page.rows)) throw new Error('计算曲线的历史分页与冻结查询不符。');
    for (const row of page.rows) {
      if (!/^\d+$/.test(row.timeNs) || (row.recordingId || row.session) && (row.recordingId || row.session) !== recordingId)
        throw new Error('计算曲线的历史样本与录制来源不符。');
      const ns = BigInt(row.timeNs);
      if (ns < window.from || ns >= window.to) throw new Error('计算曲线的样本超出冻结区间。');
      for (const id of Object.keys(row.values ?? {})) {
        const points = samples.get(id), cell = row.values[id];
        if (!points || !cell) continue;
        if ((cell.recordingId || cell.session) && (cell.recordingId || cell.session) !== recordingId)
          throw new Error('计算曲线的遥测样本与录制来源不符。');
        const eng = cell.engineering ?? cell.engineering_value;
        const valid = (cell.quality ?? cell.quality_text) === 'VALID' &&
          (typeof eng === 'number' || typeof eng === 'string' && !!eng.trim()) && Number.isFinite(Number(eng));
        if (!valid) warnings.add('无效或缺少工程值的样本已断开计算曲线');
        points.push({t:Number(ns - origin) / 1e6, value:valid ? Number(eng) : undefined,
          gap:!valid || !!cell.breakBefore || !!row.breakBefore || !!breaks.get(id)?.has(String(row.timeNs)),
          source:cell.source ?? row.source, timeSegment:cell.timeSegment ?? row.timeSegment,
          streamEpoch:cell.streamEpoch ?? row.streamEpoch, clockDomain:cell.clockDomain ?? row.clockDomain});
      }
    }
    if (!page.hasMore) break;
    cursor = String(page.nextCursor ?? '');
    if (!cursor || cursors.has(cursor) || !page.rows.length) throw new Error('计算曲线的历史分页游标无效。');
    cursors.add(cursor);
  }
  const retain = new Set([...(item.directVariables ?? []), ...item.options?.variables ?? []].map(idOf));
  const output = item.options.curveMode === 'result' ? series.filter(s =>
    !required.has(s.variableId) || retain.has(s.variableId)) : [...series];
  for (const [i, calc] of calculations.entries()) {
    const inputs = new Map(calc.inputs.map(v => [v.telemetryId, samples.get(idOf(v))!]));
    const [curve] = criterionCurves([calc.criterion], inputs, calc.maximumDataAgeMs);
    if (!curve?.points.some(p => p.value != null)) {
      warnings.add(calc.label + ' 无有效计算样本，请核对工程值、来源和采样时差');
      continue;
    }
    const points:HistoricalPlotPoint[] = [];
    let cut = true;
    for (const p of curve.points) {
      if (p.value == null) { cut = true; continue; }
      points.push({receiveNs:String(origin + BigInt(Math.round(p.t * 1e6))), engineering:String(p.value),
        quality:'VALID', breakBefore:cut || p.gap});
      cut = false;
    }
    const units = new Set(calc.inputs.map(v => bindings.get(keyOf(v))!.unit || v.unit || ''));
    output.push({variableId:'computed:' + i, computed:true, name:curve.label, unit:curve.unit || (units.size === 1 ? [...units][0] : ''), points});
  }
  if (!output.length) throw new Error([...warnings].join('，') || '无有效计算样本。');
  return output;
}

/** One short-lived frozen query per figure. Never select a history tab or mutate its source directory. */
export async function readReportPlot(call: HistoryCall, run: ReportRun, item: ReportItem) {
  if (!run.modelId) throw new Error('运行记录缺少型号。');
  const path = run.databasePath?.replaceAll('\\', '/') ?? '';
  const slash = path.lastIndexOf('/');
  if (!/^(?:[A-Za-z]:\/|\/)/.test(path) || !/^[^/]+\.sqlite$/i.test(path.slice(slash + 1)))
    throw new Error(item.plotOnly ? '未关联有效的遥测数据库，无法出图。' : '未关联有效的遥测数据库，仅保留判读结果。');
  const directory = path.slice(0, slash + 1), recordingId = path.slice(slash + 1, -7);
  const window = reportWindow(item);
  const fromNs = String(window.from), toNs = String(window.to);
  const warnings = new Set<string>();
  const request: Request = async (operation, args) => {
    const result = await call(operation, {...args, modelId:run.modelId});
    if (result.status !== 'OK' && result.status !== 'PARTIAL_RESULT')
      throw new Error(result.message || '历史查询失败，未生成曲线。');
    if (result.status === 'PARTIAL_RESULT') warnings.add('仅返回部分历史数据');
    return result;
  };
  if (!item.variables.length) throw new Error('未选择绘图变量。');
  const columns = new Map<string,Column>(), bindings = new Map<string,Column>();
  for (const variable of item.variables) {
    const column = await resolveColumn(request, directory, recordingId, variable);
    columns.set(column.id, column);
    bindings.set(keyOf(variable), column);
  }
  const variableIds = [...columns.keys()];
  const opened = await request('query.open', {
    directory, sourceIds: [recordingId], variableIds, fromNs, toNs, useRecordingProtocol: true, pixelWidth: 1600,
  });
  if (opened.reportWarning) warnings.add(opened.reportWarning);
  const queryId = opened.queryId;
  if (!queryId) throw new Error('历史查询未生成有效句柄。');
  try {
    const snapshot = await request('query.describe', {queryId});
    if (snapshot.queryId !== queryId || snapshot.modelId !== run.modelId ||
        snapshot.sourceIds?.length !== 1 || snapshot.sourceIds[0] !== recordingId ||
        snapshot.fromNs !== fromNs || snapshot.toNs !== toNs)
      throw new Error('历史查询与报告指定的型号、录制或时间范围不一致。');
    if (!snapshot.hasSamples || !snapshot.frozenBounds?.length) throw new Error('指定时间段内没有可用遥测样本。');
    const [bound] = snapshot.frozenBounds;
    if (snapshot.frozenBounds.length !== 1 || bound.recordingId !== recordingId)
      throw new Error('冻结数据与本次录制不一致。');
    if (BigInt(bound.fromNs) > window.start || BigInt(bound.lastSampleNs) < window.end)
      warnings.add(item.plotOnly ? '录制未覆盖完整绘图时段' : '录制未覆盖完整判读时段');
    else if (BigInt(bound.fromNs) > window.from || BigInt(bound.lastSampleNs) < window.to - 1n)
      warnings.add('前后余量未完全录制');
    if (snapshot.warnings?.length) warnings.add('历史查询提示数据可能不完整');
    const result = await request('query.plot', {
      queryId, variableIds, fromNs, toNs, representation: 'viewport', valueMode: 'decoded',
      plotType: 'time', pixelWidth: 1600, preserveContinuity: true, preserveTransitions: true,
    });
    if (result.queryId !== queryId || result.fromNs !== fromNs || result.toNs !== toNs)
      throw new Error('历史图形与冻结数据不符。');
    if (result.gapCount) warnings.add('录制存在数据缺口');
    const decoded = await decodeHistoryViewport(result as Parameters<typeof decodeHistoryViewport>[0]);
    const raw = new Set(item.rawVariables?.map(v => bindings.get(keyOf(v))?.id));
    const steps = new Set(item.options?.stepIds);
    const steppedIds = new Set(item.variables.filter(v => steps.has(v.telemetryId)).map(v => bindings.get(keyOf(v))!.id));
    const series:FigureSeries[] = variableIds.map(id => {
      const entries = decoded.filter(s => s.variableId === id);
      if (entries.length !== 1 || entries[0].points.some(p => p.session && p.session !== recordingId))
        throw new Error('图形变量或录制来源与运行记录不符。');
      const entry = entries[0], column = columns.get(id)!;
      const stepped = steppedIds.has(id);
      // Never mix codes with engineering units on a single axis when only some samples are invalid.
      const hasValue = (field:'engineering'|'raw') => entry.isolatedSamples
        ? entry.isolatedSamples[field].some(Number.isFinite)
        : entry.points.some(p => (!p.quality || p.quality === 'VALID') && p[field] != null &&
          String(p[field]).trim() !== '' && Number.isFinite(Number(p[field])));
      const rawOnly = raw.has(id) || (!!item.plotOnly && !hasValue('engineering') && hasValue('raw'));
      if (rawOnly && !raw.has(id)) warnings.add((entry.name || column.name || id) + ' 无工程值，已显示原码');
      // Plot-only uses engineering values and explicit step choices, matching the live chart.
      return {...entry, name: (entry.name || column.name || id) + (rawOnly ? ' · 原码' : ''),
        unit: rawOnly ? '' : entry.unit || column.unit, rawOnly, stepped,
        isState: !item.plotOnly && (entry.isState || column.isState)};
    });
    return {series:item.plotOnly ? series : await computedSeries(request, queryId, recordingId, item, bindings, series, window, warnings), window, warnings};
  } finally {
    await request('query.close', {queryId}).catch(() => warnings.add('未能释放历史查询'));
  }
}

export function createReportPlot(call: HistoryCall): RenderReportPlot {
  return async (run, item) => {
    const data = await readReportPlot(call, run, item);
    const png = paintReportPng(data, run, item);
    const conclusion = item.plotOnly ? '' : reportVerdictLabels[item.verdict] + ' · ';
    const caption = conclusion + '接收时间（北京） ' + reportDate(data.window.from) + ' 至 ' + reportDate(data.window.to - 1n);
    return { png, caption, warning: [...data.warnings].join('，') || undefined };
  };
}
