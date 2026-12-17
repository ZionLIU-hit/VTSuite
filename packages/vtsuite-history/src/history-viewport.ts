import type { HistoricalPlotPoint, HistoricalPlotSeries } from './history-plot.js';
import type { IsolatedHistoryPoints } from './history-isolated.js';
import type { HistoryTrajectory } from './history-trajectory.js';

interface ViewportData {
  recordCount: number;
  records: string;
  streams: Array<[string, string, string, string]>;
  labels: string[];
  exact: Array<[number, string, string]>;
  activity: Array<[number, string, string, string, string, string]>;
}
type ViewportSeries = HistoricalPlotSeries & { viewport?: ViewportData; isolated?: boolean; state?: boolean };
type PairPoint = Record<string, any>;
interface PackedPairPoints {
  encoding: 'qcompress-paired-wire-v1';
  pointCount: number;
  recordSize: number;
  axisCount: number;
  streams: Array<[string, string, string, string]>;
  payload: string;
}
interface PairedSeries {
  id?: string; variableId?: string; yVariableId?: string; zVariableId?: string;
  xVariableId?: string; xId?: string; yId?: string; zId?: string;
  xValueMode?: HistoryTrajectory['xValueMode']; yValueMode?: HistoryTrajectory['yValueMode'];
  zValueMode?: HistoryTrajectory['zValueMode'];
  label?: string; color?: string; visible?: boolean; lineWidth?: number;
  linePattern?: HistoryTrajectory['linePattern'];
  name?: string; zName?: string; unit?: string; points?: PairPoint[]; packedPoints?: PackedPairPoints;
}

const qualityNames = ['INVALID', 'VALID', 'STALE', 'PARSE_ERROR'];
const recordSize = 68;
const pairedCommonRecordSize = 36, pairedAxisRecordSize = 40;

// Modern WebViews decode directly into bytes. Keep the fallback for older DSH builds.
function compressedBytes(text: string) {
  const codec = Uint8Array as typeof Uint8Array & { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> };
  if (codec.fromBase64) return codec.fromBase64(text);
  const packed = atob(text);
  const bytes = new Uint8Array(packed.length);
  for (let i = 0; i < packed.length; ++i) bytes[i] = packed.charCodeAt(i);
  return bytes;
}

async function unpackPairedWire(wire: PackedPairPoints, axisIds: { xId: string; yId: string; zId: string }): Promise<HistoricalPlotPoint[]> {
  if (wire.encoding !== 'qcompress-paired-wire-v1') throw new Error('不支持此配对绘图紧凑版本。');
  if (!Number.isInteger(wire.pointCount) || wire.pointCount < 0 || !Array.isArray(wire.streams))
    throw new Error('配对绘图紧凑元数据无效。');
  const axisCount = wire.axisCount;
  if (axisCount !== 2 && axisCount !== 3) throw new Error('配对绘图紧凑轴数无效。');
  const expectedRecordSize = Math.ceil((pairedCommonRecordSize + pairedAxisRecordSize * axisCount) / 8) * 8;
  if (wire.recordSize !== expectedRecordSize) throw new Error('配对绘图紧凑记录宽度无效。');
  if (wire.pointCount === 0) {
    if (wire.payload !== '') throw new Error('配对绘图空结果包含非空载荷。');
    return [];
  }
  const compressed = compressedBytes(wire.payload);
  const inflated = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate'));
  const bytes = new DataView(await new Response(inflated).arrayBuffer());
  if (bytes.byteLength !== wire.pointCount * wire.recordSize) throw new Error('配对绘图紧凑长度与采样点数不符。');

  const readAxis = (recordOffset: number, axis: 'x' | 'y' | 'z', value: number) => {
    const offset = recordOffset + pairedCommonRecordSize + (axis === 'x' ? 0 : axis === 'y' ? pairedAxisRecordSize : pairedAxisRecordSize * 2);
    const timeNs = bytes.getBigInt64(offset, true).toString();
    const sequence = bytes.getBigInt64(offset + 8, true).toString();
    const logicalFrame = bytes.getInt32(offset + 16, true);
    const observationOrdinal = bytes.getInt32(offset + 20, true);
    const streamIndex = bytes.getUint32(offset + 24, true);
    const segment = bytes.getBigUint64(offset + 28, true).toString();
    const identityValid = (bytes.getUint8(offset + 36) & 1) !== 0;
    if (streamIndex >= wire.streams.length) throw new Error('配对绘图紧凑流索引无效。');
    const [recordingId, source, channel, clockDomain] = wire.streams[streamIndex]!;
    const telemetryId = axis === 'x' ? axisIds.xId : axis === 'y' ? axisIds.yId : axisIds.zId;
    const sampleIdentity = identityValid ? { recordingId, sessionId: recordingId, telemetryId, source, channel,
      clockDomain, sequence, logicalFrame, observationOrdinal, timeNs, segment } : null;
    return { value, timeNs, sampleIdentity };
  };

  const points: HistoricalPlotPoint[] = [];
  for (let index = 0; index < wire.pointCount; ++index) {
    const offset = index * wire.recordSize;
    const receiveNs = bytes.getBigInt64(offset, true).toString();
    const x = readAxis(offset, 'x', bytes.getFloat64(offset + 8, true));
    const y = readAxis(offset, 'y', bytes.getFloat64(offset + 16, true));
    const z = axisCount === 3 ? readAxis(offset, 'z', bytes.getFloat64(offset + 24, true)) : undefined;
    const anchor = z ?? y;
    const identity = anchor.sampleIdentity;
    const breakBefore = (bytes.getUint8(offset + 32) & 1) !== 0;
    points.push({ receiveNs, session: identity?.sessionId, source: identity?.source, channel: identity?.channel,
      sequence: identity?.sequence, frame: identity?.logicalFrame, timeSegment: identity?.segment,
      breakBefore, sampleIdentity: identity, display: String(anchor.value), quality: 'VALID',
      axisValues: { x, y, ...(z ? { z } : {}) } });
  }
  return points;
}

function isolatedSeries(series: ViewportSeries, data: ViewportData, bytes: DataView): HistoricalPlotSeries {
  const count = data.recordCount;
  const originNs = bytes.getBigInt64(0, true);
  const timeOffsetsNs = new Float64Array(count), raw = new Float64Array(count), engineering = new Float64Array(count);
  const extrema = [-1,-1,-1,-1];
  let elapsed = 0, sequence = 0n, segment = 0n;
  let rawLo = 0, rawHi = 0, engLo = 0, engHi = 0;
  for (let index = 0, offset = 0; index < count; ++index, offset += recordSize) {
    if (index) elapsed += Number(bytes.getBigInt64(offset, true));
    timeOffsetsNs[index] = elapsed + Number(bytes.getBigInt64(offset + 8, true));
    sequence += bytes.getBigInt64(offset + 16, true); segment += bytes.getBigInt64(offset + 24, true);
    bytes.setBigInt64(offset + 16, sequence, true); bytes.setBigInt64(offset + 24, segment, true);
    rawLo ^= bytes.getInt32(offset + 32, true); rawHi ^= bytes.getInt32(offset + 36, true);
    engLo ^= bytes.getInt32(offset + 40, true); engHi ^= bytes.getInt32(offset + 44, true);
    bytes.setInt32(offset + 32, rawLo, true); bytes.setInt32(offset + 36, rawHi, true);
    bytes.setInt32(offset + 40, engLo, true); bytes.setInt32(offset + 44, engHi, true);
    const valid = (bytes.getUint8(offset + 60) & 1) !== 0;
    const rv = valid ? bytes.getFloat64(offset + 32, true) : Number.NaN;
    const ev = valid ? bytes.getFloat64(offset + 40, true) : Number.NaN;
    raw[index] = rv; engineering[index] = ev;
    if (Number.isFinite(rv)) {
      if (extrema[0]! < 0 || rv < raw[extrema[0]!]!) extrema[0] = index;
      if (extrema[1]! < 0 || rv > raw[extrema[1]!]!) extrema[1] = index;
    }
    if (Number.isFinite(ev)) {
      if (extrema[2]! < 0 || ev < engineering[extrema[2]!]!) extrema[2] = index;
      if (extrema[3]! < 0 || ev > engineering[extrema[3]!]!) extrema[3] = index;
    }
  }
  const exact = new Map(data.exact.map(([i,r,e])=>[i,{raw:r,engineering:e}]));
  const pointAt = (i: number): HistoricalPlotPoint => {
    const offset = i * recordSize;
    const received = originNs + BigInt(timeOffsetsNs[i]!);
    const timeNs = (received - bytes.getBigInt64(offset + 8,true)).toString();
    const sequence = bytes.getBigInt64(offset+16,true).toString(), segment = bytes.getBigInt64(offset+24,true).toString();
    const [session,source,channel,clockDomain] = data.streams[bytes.getUint32(offset+48,true)]!;
    const frame=bytes.getInt32(offset+52,true), ordinal=bytes.getInt32(offset+56,true);
    const label = bytes.getUint32(offset + 64, true);
    const precise=exact.get(i), rv=bytes.getFloat64(offset+32,true), ev=bytes.getFloat64(offset+40,true);
    return { receiveNs: received.toString(), session, source, channel, sequence, frame, timeSegment:segment,
      display: label ? data.labels[label - 1] : undefined,
      breakBefore:true, quality:qualityNames[bytes.getUint8(offset+61)],
      raw:precise?.raw || (Number.isFinite(rv)?String(rv):undefined),
      engineering:precise?.engineering || (Number.isFinite(ev)?String(ev):undefined),
      sampleIdentity:{recordingId:session,sessionId:session,telemetryId:series.variableId,
        source,channel,clockDomain,sequence,logicalFrame:frame,observationOrdinal:ordinal,timeNs,segment} };
  };
  const isolatedSamples: IsolatedHistoryPoints = {count,originNs,timeOffsetsNs,raw,engineering,pointAt};
  const representatives = [...new Set([0,...extrema.filter(i=>i>=0),count-1])].sort((a,b)=>a-b);
  return {variableId:series.variableId,name:series.name,unit:series.unit,isState:!!series.state,isolatedSamples,isolatedOnly:true,inputPointCount:series.inputPointCount,
    points:representatives.map(pointAt)} as HistoricalPlotSeries;
}

// Only mark point arrays created by this decoder. Legacy/mixed RPC objects
// still go through the normalizer, including numeric and snake_case fields.
const decodedPoints = new WeakSet<HistoricalPlotSeries['points']>();
export function isDecodedViewport(points: HistoricalPlotSeries['points']): points is HistoricalPlotPoint[] {
  return decodedPoints.has(points);
}

async function unpackSeries(series: ViewportSeries, signal?: AbortSignal): Promise<HistoricalPlotSeries> {
  const data = series.viewport;
  if (!data) return series;
  const points: HistoricalPlotPoint[] = [];
  if (data.recordCount > 0) {
    const compressed = compressedBytes(data.records);
    const inflated = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate'));
    const bytes = new DataView(await new Response(inflated).arrayBuffer());
    signal?.throwIfAborted();
    const stride = recordSize;
    if (bytes.byteLength !== stride * data.recordCount) throw new Error('绘图数据长度与采样点数不符。');
    if (series.isolated) return isolatedSeries(series, data, bytes);
    let timeNs = 0n, seq = 0n, segmentNumber = 0n;
    let rawLo = 0, rawHi = 0, engLo = 0, engHi = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += stride) {
      timeNs = BigInt.asIntN(64, timeNs + bytes.getBigInt64(offset, true));
      seq = BigInt.asIntN(64, seq + bytes.getBigInt64(offset + 16, true));
      segmentNumber += bytes.getBigInt64(offset + 24, true);
      const time = timeNs.toString(), receiveOffset = bytes.getBigInt64(offset + 8, true);
      const received = receiveOffset === 0n ? time : (timeNs + receiveOffset).toString();
      const sequence = seq.toString(), segment = segmentNumber.toString();
      // XOR the two words separately, without allocating BigInts for floating point payloads.
      bytes.setInt32(offset + 32, rawLo ^= bytes.getInt32(offset + 32, true), true);
      bytes.setInt32(offset + 36, rawHi ^= bytes.getInt32(offset + 36, true), true);
      bytes.setInt32(offset + 40, engLo ^= bytes.getInt32(offset + 40, true), true);
      bytes.setInt32(offset + 44, engHi ^= bytes.getInt32(offset + 44, true), true);
      const rawNumber = bytes.getFloat64(offset + 32, true);
      const engineering = bytes.getFloat64(offset + 40, true);
      const [session, source, channel, clockDomain] = data.streams[bytes.getUint32(offset + 48, true)]!;
      const frame = bytes.getInt32(offset + 52, true), ordinal = bytes.getInt32(offset + 56, true);
      const flags = bytes.getUint8(offset + 60);
      const valid = !!(flags & 1), projected = !!(flags & 4);
      const label = bytes.getUint32(offset + 64, true);
      const point: HistoricalPlotPoint = {
        receiveNs: received, source, channel, session, sequence, frame, timeSegment: segment,
        breakBefore: !!(flags & 2), bucketProjection: projected, denseStateActivity: !!(flags & 16),
        quality: qualityNames[bytes.getUint8(offset + 61)],
        raw: Number.isFinite(rawNumber) ? String(rawNumber) : undefined,
        engineering: valid && Number.isFinite(engineering) ? String(engineering) : undefined,
        display: label ? data.labels[label - 1] : undefined,
        sampleIdentity: projected || (flags & 8) || sequence === '0' ? null : {
          recordingId: session, sessionId: session, telemetryId: series.variableId,
          source, channel, clockDomain, sequence, logicalFrame: frame, observationOrdinal: ordinal,
          timeNs: time, segment,
        },
      };
      points.push(point);
    }
    for (const [index, raw, engineering] of data.exact) {
      if (raw) points[index]!.raw = raw;
      if (engineering) points[index]!.engineering = engineering;
    }
    for (const [index, count, from, to, minimum, maximum] of data.activity) {
      const point = points[index]!;
      point.stateTransitionCount = count;
      point.stateActivityFromNs = from; point.stateActivityToNs = to;
      point.stateActivityMinimum = minimum; point.stateActivityMaximum = maximum;
      point.stateActivityMinimumExactText = minimum; point.stateActivityMaximumExactText = maximum;
    }
  }
  decodedPoints.add(points);
  return { variableId: series.variableId, name: series.name, unit: series.unit, isState: !!series.state, points } as HistoricalPlotSeries;
}

/** Decode the native viewport once. Full-resolution sample and table RPCs keep their public JSON shape. */
export async function decodeHistoryViewport(result: { series?: ViewportSeries[]; pairedSeries?: PairedSeries[]; trajectories?: PairedSeries[] },
    signal?: AbortSignal): Promise<HistoricalPlotSeries[]> {
  const entries = result.series ?? [];
  const series: HistoricalPlotSeries[] = [];
  // Limit simultaneous inflations and abandon superseded zooms between batches.
  for (let start = 0; start < entries.length; start += 10) {
    signal?.throwIfAborted();
    const batch = entries.slice(start, start + 10);
    series.push(...await Promise.all(batch.map(item => unpackSeries(item, signal))));
  }
  signal?.throwIfAborted();
  const assigned = new Set<string>();
  for (let index = 0; index < (result.pairedSeries ?? result.trajectories ?? []).length; ++index) {
    const trajectory = (result.pairedSeries ?? result.trajectories ?? [])[index]!;
    const anchor = trajectory.zVariableId ?? trajectory.yVariableId ?? trajectory.variableId;
    if (!anchor) throw new Error('配对结果缺少锚点遥测 ID。');
    const first = trajectory.points?.[0];
    const xId = trajectory.xVariableId ?? trajectory.xId ?? String(first?.xSampleIdentity?.telemetryId ?? '');
    const yId = trajectory.yVariableId ?? trajectory.yId ?? String(first?.ySampleIdentity?.telemetryId ?? trajectory.variableId ?? '');
    const zId = trajectory.zVariableId ?? trajectory.zId ?? String(first?.zSampleIdentity?.telemetryId ?? '');
    const trajectorySpec: HistoryTrajectory | undefined = zId && xId && yId ? {
      id: trajectory.id ?? trajectory.variableId ?? JSON.stringify([xId, yId, zId, index]),
      xId, yId, zId,
      ...(trajectory.xValueMode ? { xValueMode: trajectory.xValueMode } : {}),
      ...(trajectory.yValueMode ? { yValueMode: trajectory.yValueMode } : {}),
      ...(trajectory.zValueMode ? { zValueMode: trajectory.zValueMode } : {}),
      ...(trajectory.label ?? trajectory.name ?? trajectory.zName
        ? { label: trajectory.label ?? trajectory.name ?? trajectory.zName } : {}),
      ...(trajectory.color ? { color: trajectory.color } : {}),
      ...(trajectory.visible === undefined ? {} : { visible: trajectory.visible }),
      ...(trajectory.lineWidth === undefined ? {} : { lineWidth: trajectory.lineWidth }),
      ...(trajectory.linePattern ? { linePattern: trajectory.linePattern } : {}),
    } : undefined;
    const points = trajectory.packedPoints
      ? await unpackPairedWire(trajectory.packedPoints, { xId, yId, zId })
      : (trajectory.points ?? []).map(p => {
      const axis = (key: 'x' | 'y' | 'z') => ({
        value: String(p[key + 'Value'] ?? ''),
        raw: p[key + 'Raw'] == null || p[key + 'Raw'] === '' ? undefined : String(p[key + 'Raw']),
        engineering: p[key + 'Engineering'] == null || p[key + 'Engineering'] === '' ? undefined : String(p[key + 'Engineering']),
        timeNs: String(p[key + 'TimeNs'] ?? ''),
        sampleIdentity: p[key + 'SampleIdentity'] ?? null,
      });
      return {
        receiveNs: String(p.timeNs ?? p.receiveNs ?? p.zTimeNs ?? p.yTimeNs),
        session: p.session, sequence: String(p.sequence), frame: p.logicalFrame, source: p.source,
        channel: p.channel, timeSegment: String(p.segment), breakBefore: !!p.breakBefore,
        sampleIdentity: p.sampleIdentity, display: String(p.zValue ?? p.yValue ?? ''), quality: 'VALID',
        axisValues: { x: axis('x'), y: axis('y'), ...(p.zValue != null ? { z: axis('z') } : {}) },
      };
    });
    const item = !assigned.has(anchor) && series.find(s => s.variableId === anchor);
    if (item) {
      item.points = points;
      if (trajectorySpec) item.trajectory = trajectorySpec;
    }
    else series.push({ variableId: assigned.has(anchor) ? JSON.stringify([anchor, trajectory.id]) : anchor,
      name: trajectory.label ?? trajectory.name ?? trajectory.zName ?? trajectory.id ?? anchor,
      unit: trajectory.unit, points, ...(trajectorySpec ? { trajectory: trajectorySpec } : {}) });
    assigned.add(anchor);
  }
  return series;
}
