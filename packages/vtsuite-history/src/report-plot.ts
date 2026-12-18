import { reportVerdictLabels } from '../../vtsuite-library-ui/src/report-types.js';
import type { RenderReportPlot, ReportItem, ReportRun, ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';
import type { HistoryCall, HistoryResult } from './remote.js';
import { decodeHistoryViewport } from './history-viewport.js';
import { paintReportPng, reportDate } from './report-plot-png.js';

type Column = ReportVariable & {id: string; recordingId: string; referenceSourceId?: string; isState?: boolean};
type Request = (operation: string, args: Record<string, unknown>) => Promise<HistoryResult>;

function margin(value = 5) {
  const ns = Math.round(value * 1e9);
  if (ns < 0 || !Number.isSafeInteger(ns)) throw new Error('出图时间余量无效。');
  return BigInt(ns);
}

export function reportWindow(item: ReportItem) {
  if (!item.startNs || !item.endNs || !/^\d+$/.test(item.startNs) || !/^\d+$/.test(item.endNs))
    throw new Error('缺少判读时间，无法出图。');
  const start = BigInt(item.startNs), end = BigInt(item.endNs);
  if (start > end) throw new Error('判读结束时间早于开始时间。');
  // History uses a half-open interval. Include the terminal sample even with zero padding.
  const from = start - margin(item.options?.beforeSec), to = end + margin(item.options?.afterSec) + 1n;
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

/** One short-lived frozen query per figure. Never select a history tab or mutate its source directory. */
export async function readReportPlot(call: HistoryCall, run: ReportRun, item: ReportItem) {
  if (!run.modelId) throw new Error('运行记录缺少型号。');
  const path = run.databasePath?.replaceAll('\\', '/') ?? '';
  const slash = path.lastIndexOf('/');
  if (!/^(?:[A-Za-z]:\/|\/)/.test(path) || !/^[^/]+\.sqlite$/i.test(path.slice(slash + 1)))
    throw new Error('未关联有效的遥测数据库，仅保留判读结果。');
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
  const columns = new Map<string,Column>();
  for (const variable of item.variables) {
    const column = await resolveColumn(request, directory, recordingId, variable);
    columns.set(column.id, column);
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
      warnings.add('录制未覆盖完整判读时段');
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
    const series = variableIds.map(id => {
      const entries = decoded.filter(s => s.variableId === id);
      if (entries.length !== 1 || entries[0].points.some(p => p.session && p.session !== recordingId))
        throw new Error('图形变量或录制来源与判读记录不符。');
      const entry = entries[0], column = columns.get(id)!;
      return {...entry, name: entry.name || column.name || id, unit: entry.unit || column.unit,
        isState: entry.isState || column.isState};
    });
    return {series, window, warnings};
  } finally {
    await request('query.close', {queryId}).catch(() => warnings.add('未能释放历史查询'));
  }
}

export function createReportPlot(call: HistoryCall): RenderReportPlot {
  return async (run, item) => {
    const data = await readReportPlot(call, run, item);
    const png = paintReportPng(data, run, item);
    const conclusion = reportVerdictLabels[item.verdict];
    const caption = conclusion + ' · 接收时间（北京） ' + reportDate(data.window.from) + ' 至 ' + reportDate(data.window.to - 1n);
    return { png, caption, warning: [...data.warnings].join('，') || undefined };
  };
}
