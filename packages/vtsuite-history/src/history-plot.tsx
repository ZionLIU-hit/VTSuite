import React, { useEffect, useMemo, useRef, useState } from 'react';
import { isolatedHistoryImage, nearestIsolatedIndex, type IsolatedHistoryPoints } from './history-isolated.js';

export type HistoryPlotType = 'time' | 'step' | 'xy' | 'xyz';
export type HistoryValueMode = 'raw' | 'engineering';

export interface HistoricalPlotAxisValue {
  value: string | number;
  raw?: string;
  engineering?: string;
  timeNs?: string;
  sampleIdentity?: Record<string, unknown> | null;
  isState?: boolean;
}
export interface HistoricalPlotAxes {
  xId?: string;
  yId?: string;
  zId?: string;
  toleranceNs?: string;
}

export interface HistoricalPlotPoint {
  receiveNs: string;
  source?: string;
  channel?: string;
  session?: string;
  sequence?: string;
  frame?: number;
  timeSegment?: string;
  breakBefore?: boolean;
  sampleIdentity?: Record<string, unknown> | null;
  referenceValue?: string;
  denseStateActivity?: boolean;
  stateTransitionCount?: string | number;
  stateActivityFromNs?: string;
  stateActivityToNs?: string;
  stateActivityMinimum?: string | number;
  stateActivityMaximum?: string | number;
  stateActivityMinimumExactText?: string;
  stateActivityMaximumExactText?: string;
  bucketProjection?: boolean;
  axisValues?: { x: HistoricalPlotAxisValue; y: HistoricalPlotAxisValue; z?: HistoricalPlotAxisValue };
  raw?: string;
  engineering?: string;
  display?: string;
  quality?: string;
}

/** Native RPC uses the original VTM column names. The Host may pass this shape directly. */
export interface NativeHistoricalPlotPoint {
  receive_ns: string;
  time_ns?: string;
  raw_value?: string;
  engineering_value?: string;
  display_value?: string;
  quality?: string | number;
  is_valid?: boolean;
  source?: string;
  channel?: string;
  session?: string;
  sequence?: string;
  logical_frame?: number;
  segment?: string;
  [key: string]: unknown;
}

export interface HistoricalPlotSeries {
  variableId: string;
  name: string;
  unit?: string;
  isState?: boolean;
  points: Array<HistoricalPlotPoint | NativeHistoricalPlotPoint>;
  isolatedSamples?: IsolatedHistoryPoints;
  isolatedOnly?: boolean;
}
type NormalizedHistoricalPlotSeries = Omit<HistoricalPlotSeries, 'points'> & { points: HistoricalPlotPoint[] };

export interface HistoricalPlotData {
  series: HistoricalPlotSeries[];
  fromNs?: string;
  toNs?: string;
  generation?: number;
}

export interface HistoryPlotProps {
  data: HistoricalPlotData;
  mode?: HistoryPlotType;
  valueMode?: HistoryValueMode;
  title?: string;
  width?: number;
  height?: number;
  showControls?: boolean;
  onModeChange?(mode: HistoryPlotType): void;
  onValueModeChange?(mode: HistoryValueMode): void;
  onInspect?(point: HistoricalPlotPoint, variableId: string): void;
  onHover?(point: HistoricalPlotPoint, variableId: string, signal: AbortSignal): Promise<string>;
  onWindowChange?(fromNs: string, toNs: string): void;
  axes?: HistoricalPlotAxes;
  axisOptions?: Array<{ variableId: string; name: string; unit?: string; isState?: boolean }>;
  onAxesChange?(axes: HistoricalPlotAxes): void;
  boxZoom?: boolean;
  referenceLinked?: boolean;
  referenceTimeNs?: string;
  onReferenceTimeChange?(timeNs: string): void;
  fullFromNs?: string;
  fullToNs?: string;
}

interface XYPoint { x: number; y: number; source: HistoricalPlotPoint }
interface ActivityBand { x: number; width: number; y: number; height: number; count: string; minimum: string; maximum: string; anchor: XYPoint }
interface SeriesPath { id: string; name: string; unit: string; color: string; path: string; isolatedPath: string; points: XYPoint[]; activityBands: ActivityBand[]; isolatedSamples?: IsolatedHistoryPoints; isolatedOnly?: boolean; isState?: boolean }

const COLORS = ['#0070c0', '#ed7d31', '#70ad47', '#a55eea', '#009999', '#c0504d'];
const INVALID_QUALITY = new Set(['INVALID', 'NO_DATA', 'MISSING', 'GAP', 'ERROR', 'UNKNOWN', 'PARSEERROR', '0', '3']);
const SVG = { left: 58, top: 18, right: 18, bottom: 28 };
function readNs(value: string | undefined) { return value && /^-?\d+$/.test(value) ? BigInt(value) : undefined; }

function numberValue(value: string | undefined) {
  if (value == null || value.trim() === '') return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function plotPointNumber(point: HistoricalPlotPoint, mode: HistoryValueMode, isState = false) {
  if (isState) return numberValue(point.raw) ?? numberValue(point.engineering);
  return numberValue(mode === 'raw' ? point.raw : point.engineering);
}

function axisNumber(value: HistoricalPlotAxisValue, mode: HistoryValueMode, isState = false) {
  if (isState || value.isState) return numberValue(value.raw) ?? numberValue(value.engineering) ?? numberValue(String(value.value));
  return numberValue(mode === 'raw' ? value.raw ?? String(value.value) : value.engineering ?? String(value.value));
}

function validPoint(point: HistoricalPlotPoint) {
  return !point.quality || !INVALID_QUALITY.has(point.quality.toUpperCase());
}

function denseStateActivityText(point: HistoricalPlotPoint) {
  const minimum = point.stateActivityMinimumExactText || String(point.stateActivityMinimum ?? '—');
  const maximum = point.stateActivityMaximumExactText || String(point.stateActivityMaximum ?? '—');
  const range = maximum && maximum !== minimum ? `${minimum}–${maximum}` : minimum;
  return `密集状态活动摘要：${point.stateTransitionCount ?? 0} 次变化，状态码范围 ${range}`;
}

function normalizePlotPoint(input: HistoricalPlotPoint | NativeHistoricalPlotPoint): HistoricalPlotPoint {
  const point = input as unknown as Record<string, unknown>;
  const identity = point.sampleIdentity ?? point.sample_identity;
  const rawAxisValues = (point.axisValues ?? point.axis_values) as Record<string, unknown> | undefined;
  const normalizeAxis = (axis: unknown): HistoricalPlotAxisValue | undefined => {
    if (!axis || typeof axis !== 'object') return undefined;
    const value = axis as Record<string, unknown>;
    const numeric = value.value ?? value.valueText ?? value.value_text;
    if (numeric == null) return undefined;
    const sampleIdentity = value.sampleIdentity ?? value.sample_identity;
    return { value: typeof numeric === 'string' || typeof numeric === 'number' ? numeric : String(numeric),
      raw: value.raw == null && value.rawValue == null && value.raw_value == null
        ? undefined : String(value.raw ?? value.rawValue ?? value.raw_value),
      engineering: value.engineering == null && value.engineeringValue == null && value.engineering_value == null
        ? undefined : String(value.engineering ?? value.engineeringValue ?? value.engineering_value),
      timeNs: value.timeNs == null && value.time_ns == null ? undefined : String(value.timeNs ?? value.time_ns),
      isState: value.isState === true || value.is_state === true,
      sampleIdentity: sampleIdentity && typeof sampleIdentity === 'object' ? sampleIdentity as Record<string, unknown> : null };
  };
  const xAxis = normalizeAxis(rawAxisValues?.x), yAxis = normalizeAxis(rawAxisValues?.y), zAxis = normalizeAxis(rawAxisValues?.z);
  let quality = point.quality == null ? undefined : String(point.quality);
  if (point.is_valid === false) quality = 'INVALID';
  return {
    receiveNs: String(point.receiveNs ?? point.receive_ns ?? point.timeNs ?? point.time_ns ?? ''),
    source: String(point.source ?? ''),
    channel: String(point.channel ?? ''),
    session: String(point.session ?? ''),
    sequence: point.sequence == null ? undefined : String(point.sequence),
    frame: Number(point.frame ?? point.logical_frame ?? 0),
    timeSegment: point.timeSegment == null && point.segment == null ? undefined : String(point.timeSegment ?? point.segment),
    breakBefore: point.breakBefore === true || point.break_before === true,
    sampleIdentity: identity && typeof identity === 'object' ? identity as Record<string, unknown> : null,
    referenceValue: point.referenceValue == null && point.reference_value == null
      ? undefined : String(point.referenceValue ?? point.reference_value),
    denseStateActivity: point.denseStateActivity === true || point.dense_state_activity === true,
    stateTransitionCount: (point.stateTransitionCount ?? point.state_transition_count) as string | number | undefined,
    stateActivityFromNs: String(point.stateActivityFromNs ?? point.state_activity_from_ns ?? ''),
    stateActivityToNs: String(point.stateActivityToNs ?? point.state_activity_to_ns ?? ''),
    stateActivityMinimum: point.stateActivityMinimum as string | number | undefined
      ?? point.state_activity_minimum as string | number | undefined,
    stateActivityMaximum: point.stateActivityMaximum as string | number | undefined
      ?? point.state_activity_maximum as string | number | undefined,
    stateActivityMinimumExactText: String(point.stateActivityMinimumExactText ?? point.state_activity_minimum_exact_text ?? ''),
    stateActivityMaximumExactText: String(point.stateActivityMaximumExactText ?? point.state_activity_maximum_exact_text ?? ''),
    bucketProjection: point.bucketProjection === true || point.bucket_projection === true,
    ...(xAxis && yAxis ? { axisValues: { x: xAxis, y: yAxis, ...(zAxis ? { z: zAxis } : {}) } } : {}),
    raw: point.raw == null && point.raw_value == null ? undefined : String(point.raw ?? point.raw_value),
    engineering: point.engineering == null && point.engineering_value == null
      ? undefined : String(point.engineering ?? point.engineering_value),
    display: point.display == null && point.display_value == null ? undefined : String(point.display ?? point.display_value),
    quality,
  };
}

function bounds(values: number[]): [number, number] {
  if (!values.length) return [0, 1];
  let min = Number.POSITIVE_INFINITY, max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (min === max) {
    const padding = Math.max(Math.abs(min) * 0.05, 1);
    min -= padding;
    max += padding;
  }
  return [min, max];
}

function scale(value: number, range: [number, number], start: number, end: number, invert = false) {
  const position = Math.min(1, Math.max(0, (value - range[0]) / (range[1] - range[0] || 1)));
  return invert ? end - position * (end - start) : start + position * (end - start);
}

function sampleKey(point: HistoricalPlotPoint) {
  const identity = point.sampleIdentity;
  return JSON.stringify([identity?.recordingId ?? point.session ?? '', identity?.source ?? point.source ?? '',
    identity?.channel ?? point.channel ?? '', identity?.sequence ?? point.sequence ?? '',
    identity?.logicalFrame ?? point.frame ?? '', identity?.observationOrdinal ?? '',
    identity?.timeNs ?? point.receiveNs, identity?.segment ?? point.timeSegment ?? '', identity?.clockDomain ?? '']);
}

function pathFor(points: Array<XYPoint | null>, stepped = false) {
  let path = '', prior: XYPoint | undefined;
  for (const point of points) {
    if (!point) {
      prior = undefined;
      continue;
    }
    if (!prior) path += `M${point.x},${point.y}`;
    else if (stepped) path += `H${point.x}V${point.y}`;
    else path += `L${point.x},${point.y}`;
    prior = point;
  }
  return path;
}

function isolatedMarkerPath(points: XYPoint[], radius = 2.4) {
  return points.map(point => `M${point.x - radius},${point.y}a${radius},${radius} 0 1,0 ${radius * 2},0a${radius},${radius} 0 1,0 ${-radius * 2},0`).join('');
}

function activityBandPath(bands: ActivityBand[]) {
  return bands.map(band => `M${band.x},${band.y}h${band.width}v${band.height}h${-band.width}Z`).join('');
}

function relativeTime(value: string, origin: bigint) {
  try {
    const difference = BigInt(value) - origin;
    const seconds = Number(difference) / 1_000_000_000;
    return Number.isFinite(seconds) ? seconds : undefined;
  } catch {
    return undefined;
  }
}

function labelTick(value: number) {
  const magnitude = Math.abs(value);
  if (magnitude >= 1_000_000_000_000) return value.toExponential(2).replace('e+', 'e');
  if (magnitude >= 100_000_000) return `${Number((value / 100_000_000).toPrecision(4))}亿`;
  if (magnitude >= 10_000) return `${Number((value / 10_000).toPrecision(4))}万`;
  return Number(value.toPrecision(5)).toString();
}

function niceTicks(range: [number, number], target = 5) {
  const span = range[1] - range[0];
  if (!Number.isFinite(span) || span <= 0) return range;
  const rough = span / target;
  const power = 10 ** Math.floor(Math.log10(rough));
  const fraction = rough / power;
  const unit = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  const step = unit * power;
  const values: number[] = [];
  for (let value = Math.ceil(range[0] / step) * step; value <= range[1] + step * 1e-8 && values.length < 12; value += step) {
    values.push(Number(value.toPrecision(14)));
  }
  return values.length >= 2 ? values : range;
}

function timeTickLabel(seconds: number, fromNs?: bigint, toNs?: bigint) {
  if (fromNs === undefined) return `${Number(seconds.toPrecision(4))} s`;
  const ticks = fromNs + BigInt(Math.round(seconds * 1_000_000_000));
  const date = new Date(Number(ticks / 1_000_000n));
  if (!Number.isFinite(date.getTime())) return `${Number(seconds.toPrecision(4))} s`;
  const pad = (value: number) => String(value).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const span = toNs === undefined ? 0n : toNs - fromNs;
  return span >= 86_400_000_000_000n
    ? `${pad(date.getMonth()+1)}/${pad(date.getDate())} ${time}` : time;
}

/** A result-handle-backed history chart. It only renders the returned query window. */
export function HistoryPlot({ data, mode: initialMode = 'time', valueMode = 'engineering',
  title = '历史数据图', width, height = 360, showControls = true,
  onModeChange, onValueModeChange, onInspect, onWindowChange, fullFromNs, fullToNs,
  onHover, axes, axisOptions = [], onAxesChange, boxZoom = false, referenceLinked = false,
  referenceTimeNs, onReferenceTimeChange }: HistoryPlotProps) {
  const surface = useRef<HTMLElement>(null);
  const [surfaceSize, setSurfaceSize] = useState({ width: 0, height: 0 });
  const [legendPosition, setLegendPosition] = useState<{ left: number; top: number }>();
  const [legendSize, setLegendSize] = useState<{ width: number; height: number }>();
  const legendPointer = useRef<{ kind: 'move' | 'resize'; x: number; y: number; left: number; top: number; width: number; height: number }>();
  const hoverKey = useRef('');
  const lastPointer = useRef<{ x: number; y: number }>();
  const [mode, setMode] = useState<HistoryPlotType>(initialMode);
  const [activeValueMode, setActiveValueMode] = useState<HistoryValueMode>(valueMode);
  const availableAxes = axisOptions.length ? axisOptions : data.series.map(item => ({ variableId: item.variableId, name: item.name, unit: item.unit, isState:item.isState }));
  const [xVariable, setXVariable] = useState(axes?.xId ?? availableAxes[0]?.variableId ?? '');
  const [yVariable, setYVariable] = useState(axes?.yId ?? availableAxes[1]?.variableId ?? availableAxes[0]?.variableId ?? '');
  const [zVariable, setZVariable] = useState(axes?.zId ?? availableAxes[2]?.variableId ?? '');
  const [camera, setCamera] = useState({ yaw: Math.PI / 4, pitch: 0.48, zoom: 1 });
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const [hover, setHover] = useState<{ point: HistoricalPlotPoint; variableId: string; screenX: number; screenY: number; key: string }>();
  const [hoverDetail, setHoverDetail] = useState<{ key: string; value: string }>();
  const [hoverDetailBusy, setHoverDetailBusy] = useState(false);
  const [brush, setBrush] = useState<{ from: number; to: number }>();
  const dragStart = useRef<number>();
  const dragMode = useRef<'pending' | 'pan' | 'box'>();
  const dragRange = useRef<{ from: bigint; to: bigint }>();
  const dragHoldTimer = useRef<number>();
  const cameraDrag = useRef<{ x: number; y: number; yaw: number; pitch: number }>();
  useEffect(() => {
    const element = surface.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      const measured = { width: Math.round(box.width), height: Math.round(box.height) };
      setSurfaceSize(current => current.width === measured.width && current.height === measured.height ? current : measured);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const plotWidth = Math.max(240, surfaceSize.width || width || 760);
  const plotHeight = Math.max(220, surfaceSize.height || height);
  const innerWidth = Math.max(120, plotWidth - SVG.left - SVG.right);
  const innerHeight = Math.max(100, plotHeight - SVG.top - SVG.bottom);
  const series = useMemo<NormalizedHistoricalPlotSeries[]>(() =>
    data.series.map(item => ({ ...item, points: item.points.map(normalizePlotPoint) })), [data.series]);
  const byId = useMemo(() => new Map(series.map(item => [item.variableId, item])), [series]);
  const availableAxisIds = useMemo(() => new Set(availableAxes.map(item => item.variableId)), [availableAxes]);
  const selectedX = byId.get(xVariable);
  const selectedY = byId.get(yVariable);
  const selectedZ = byId.get(zVariable);
  const windowStart = readNs(data.fromNs), windowEnd = readNs(data.toNs);
  const timeNavigation = !!onWindowChange && (mode === 'time' || mode === 'step')
    && windowStart !== undefined && windowEnd !== undefined && windowEnd > windowStart;
  const windowDraft = useRef<{ from: bigint; to: bigint }>();
  useEffect(() => {
    windowDraft.current = windowStart !== undefined && windowEnd !== undefined
      ? { from: windowStart, to: windowEnd } : undefined;
    hoverKey.current = '';
    setHover(undefined);
  }, [windowStart, windowEnd, mode]);
  useEffect(() => setMode(initialMode), [initialMode]);
  useEffect(() => setActiveValueMode(valueMode), [valueMode]);
  useEffect(() => {
    if (referenceLinked && hover && (mode === 'time' || mode === 'step')) onReferenceTimeChange?.(hover.point.receiveNs);
  }, [referenceLinked, hover?.key, mode, onReferenceTimeChange]);
  useEffect(() => {
    if (!hover || !onHover) { setHoverDetail(undefined); setHoverDetailBusy(false); return; }
    const request = new AbortController();
    setHoverDetail(undefined);
    setHoverDetailBusy(true);
    const timer = window.setTimeout(() => {
      void onHover(hover.point, hover.variableId, request.signal).then(value => {
        if (!request.signal.aborted) setHoverDetail({ key: hover.key, value });
      }).catch(() => {}).finally(() => { if (!request.signal.aborted) setHoverDetailBusy(false); });
    }, 75);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [hover?.key, onHover]);
  useEffect(() => {
    if (axes?.xId && axes.xId !== xVariable) setXVariable(axes.xId);
    else if (!availableAxisIds.has(xVariable)) setXVariable(availableAxes[0]?.variableId ?? '');
    if (axes?.yId && axes.yId !== yVariable) setYVariable(axes.yId);
    else if (!availableAxisIds.has(yVariable)) setYVariable(availableAxes[1]?.variableId ?? availableAxes[0]?.variableId ?? '');
    if (axes?.zId && axes.zId !== zVariable) setZVariable(axes.zId);
    else if (!availableAxisIds.has(zVariable)) setZVariable(availableAxes[2]?.variableId ?? '');
  }, [availableAxisIds, availableAxes, axes?.xId, axes?.yId, axes?.zId, xVariable, yVariable, zVariable]);

  const updateAxis = (axis: 'xId' | 'yId' | 'zId', value: string) => {
    if (axis === 'xId') setXVariable(value);
    else if (axis === 'yId') setYVariable(value);
    else setZVariable(value);
    onAxesChange?.({ ...axes, [axis]: value });
  };

  const built = useMemo(() => {
    const explicitRange = windowStart !== undefined && windowEnd !== undefined && windowEnd > windowStart;
    let origin = explicitRange ? windowStart : 0n;
    let maxTime = origin;
    for (const item of series) for (const point of item.points) {
      try {
        const ns = BigInt(point.receiveNs);
        if (!explicitRange && (origin === 0n || ns < origin)) origin = ns;
      } catch {
        // Invalid timestamps are represented as gaps.
      }
    }
    maxTime = origin;
    for (const item of series) for (const point of item.points) {
      try { const ns = BigInt(point.receiveNs); if (ns > maxTime) maxTime = ns; } catch { /* An invalid timestamp stays a gap. */ }
    }
    const allNumeric = series.flatMap(item => item.points.flatMap(point => {
      if (!validPoint(point)) return [];
      const value = plotPointNumber(point, activeValueMode, item.isState);
      return value === undefined ? [] : [value];
    }));
    const activityExtrema = series.flatMap(item => item.points.flatMap(point => {
      if (!point.denseStateActivity) return [];
      const minimum = numberValue(String(point.stateActivityMinimum ?? point.stateActivityMinimumExactText ?? ''));
      const maximum = numberValue(String(point.stateActivityMaximum ?? point.stateActivityMaximumExactText ?? ''));
      return [minimum, maximum].filter((value): value is number => value !== undefined);
    }));
    const endSeconds = explicitRange ? Math.max(1e-9, Number(windowEnd - windowStart) / 1e9)
      : origin === 0n ? 1 : Math.max(1e-9, Number(maxTime - origin) / 1e9);
    const hasTime = series.some(item => item.points.some(point => /^-?\d+$/.test(point.receiveNs)));
    const timeBounds: [number, number] = hasTime || explicitRange
      ? [0, endSeconds] : [0, 1];
    if (timeBounds[0] === timeBounds[1]) timeBounds[1] = 1;
    const yBounds = bounds([...allNumeric, ...activityExtrema]);

    const makeSeries = (series: NormalizedHistoricalPlotSeries, values: Array<{ point: HistoricalPlotPoint; x: number; y: number; breakBefore?: boolean } | undefined>,
      index: number, xRange = timeBounds, yRange = yBounds): SeriesPath => {
      const points = values.flatMap(value => value ? [
        ...(value.breakBefore ? [null] : []),
        { x: scale(value.x, xRange, SVG.left, SVG.left + innerWidth),
          y: scale(value.y, yRange, SVG.top, SVG.top + innerHeight, true), source: value.point },
      ] : [null]);
      const isolatedPoints: XYPoint[] = [];
      let segment: XYPoint[] = [];
      const finishSegment = () => {
        if (segment.length === 1) isolatedPoints.push(segment[0]!);
        segment = [];
      };
      for (const value of values) {
        if (!value || value.breakBefore) finishSegment();
        if (value) segment.push({
          x: scale(value.x, xRange, SVG.left, SVG.left + innerWidth),
          y: scale(value.y, yRange, SVG.top, SVG.top + innerHeight, true), source: value.point,
        });
      }
      finishSegment();
      const plotted = points.filter((point): point is XYPoint => !!point);
      return { id: series.variableId, name: series.name, unit: series.unit ?? '', color: COLORS[index % COLORS.length],
        path: series.isolatedOnly ? '' : pathFor(points, mode === 'step' || series.isState),
        isolatedPath: series.isolatedSamples ? '' : isolatedMarkerPath(isolatedPoints), points: plotted, activityBands: [],
        isState: series.isState, isolatedOnly: series.isolatedOnly,
        ...(series.isolatedSamples ? { isolatedSamples: series.isolatedSamples } : {}) };
    };

    if (mode === 'time' || mode === 'step') {
      const paths = series.map((item, index) => {
        let priorSegment: string | undefined;
        const values = item.points.map(point => {
          const segment = JSON.stringify([point.session ?? '', point.source ?? '', point.channel ?? '', point.timeSegment ?? '']);
          const breakBefore = point.breakBefore || (priorSegment !== undefined && segment !== priorSegment);
          priorSegment = segment;
          if (point.denseStateActivity) return undefined;
          if (!validPoint(point)) return undefined;
          const x = relativeTime(point.receiveNs, origin);
          const y = plotPointNumber(point, activeValueMode, item.isState);
          return x === undefined || y === undefined ? undefined : { point, x, y, breakBefore };
        });
        const path = makeSeries(item, values, index);
        path.activityBands = item.points.flatMap(point => {
          if (!point.denseStateActivity || !/^\d+$/.test(point.stateActivityFromNs ?? '')
              || !/^\d+$/.test(point.stateActivityToNs ?? '')) return [];
          const from = relativeTime(point.stateActivityFromNs!, origin), to = relativeTime(point.stateActivityToNs!, origin);
          const minimum = numberValue(String(point.stateActivityMinimum ?? point.stateActivityMinimumExactText ?? ''));
          const maximum = numberValue(String(point.stateActivityMaximum ?? point.stateActivityMaximumExactText ?? ''));
          if (from === undefined || to === undefined || minimum === undefined || maximum === undefined) return [];
          const x1 = scale(from, timeBounds, SVG.left, SVG.left + innerWidth);
          const x2 = scale(to, timeBounds, SVG.left, SVG.left + innerWidth);
          const y1 = scale(maximum, yBounds, SVG.top, SVG.top + innerHeight, true);
          const y2 = scale(minimum, yBounds, SVG.top, SVG.top + innerHeight, true);
          const bandWidth = Math.max(1.5, Math.abs(x2 - x1));
          const bandHeight = Math.max(2, Math.abs(y2 - y1));
          return [{ x: Math.min(x1, x2), width: bandWidth, y: Math.min(y1, y2), height: bandHeight,
            count: String(point.stateTransitionCount ?? '0'),
            minimum: point.stateActivityMinimumExactText || String(minimum),
            maximum: point.stateActivityMaximumExactText || String(maximum),
            anchor: { x: (x1 + x2) / 2, y: (y1 + y2) / 2, source: point } }];
        });
        return path;
      });
      return { paths, axes: [], xBounds: timeBounds, yBounds, xLabel: '接收时间（起始后秒）', yLabel: activeValueMode === 'raw' ? '源码值' : '工程值', timeAxis: true };
    }

    if (mode === 'xy') {
      const paired = series.filter(item => item.points.some(point => point.axisValues?.x && point.axisValues.y));
      if (paired.length) {
        const xIsState = availableAxes.find(axis => axis.variableId === xVariable)?.isState === true;
        const numericAxis = (value: HistoricalPlotAxisValue, isState = false) => axisNumber(value, activeValueMode, isState);
        const allPairs = paired.flatMap(item => item.points.flatMap(point => {
          const x = point.axisValues?.x && numericAxis(point.axisValues.x, xIsState);
          const y = point.axisValues?.y && numericAxis(point.axisValues.y, item.isState
            || availableAxes.find(axis => axis.variableId === item.variableId)?.isState === true);
          return x === undefined || y === undefined ? [] : [{ point, x, y }];
        }));
        const xRange = bounds(allPairs.map(value => value.x));
        const yRange = bounds(allPairs.map(value => value.y));
        const paths = paired.map((item, index) => makeSeries(item, item.points.map(point => {
          const axisValues = point.axisValues;
          if (!axisValues) return undefined;
          const x = numericAxis(axisValues.x, xIsState), y = numericAxis(axisValues.y,
            item.isState || availableAxes.find(axis => axis.variableId === item.variableId)?.isState === true);
          return x === undefined || y === undefined ? undefined : { point, x, y, breakBefore: point.breakBefore };
        }), index, xRange, yRange));
        const xName = availableAxes.find(axis => axis.variableId === xVariable);
        return { paths, axes: [], xBounds: xRange, yBounds: yRange,
          xLabel: `${xName?.name ?? xVariable}${xName?.unit ? ` (${xName.unit})` : ''}`,
          yLabel: activeValueMode === 'raw' ? '源码值' : '工程值', timeAxis: false };
      }
    }

    if (mode === 'xy' && selectedX) {
      const xValues = new Map(selectedX.points.filter(validPoint).flatMap(point => {
        const x = plotPointNumber(point, activeValueMode, selectedX.isState);
        return x === undefined ? [] : [[sampleKey(point), { point, x }] as const];
      }));
      const ys = series.filter(item => item.variableId !== xVariable);
      const plotYValues = ys.flatMap(series => series.points.flatMap(point => {
        if (!validPoint(point)) return [];
        const y = plotPointNumber(point, activeValueMode, series.isState);
        return y === undefined ? [] : [y];
      }));
      const plotYBounds = bounds(plotYValues);
      const xRange = bounds([...xValues.values()].map(value => value.x));
      const paths = ys.map((series, index) => makeSeries(series, series.points.map(point => {
        if (!validPoint(point)) return undefined;
        const x = xValues.get(sampleKey(point))?.x;
        const y = plotPointNumber(point, activeValueMode, series.isState);
        return x === undefined || y === undefined ? undefined : { point, x, y };
      }), index, xRange, plotYBounds));
      return { paths, axes: [], xBounds: xRange, yBounds: plotYBounds,
        xLabel: `${selectedX.name}${selectedX.unit ? ` (${selectedX.unit})` : ''}`,
        yLabel: '工程值', timeAxis: false };
    }

    const pairedTrajectories = series.filter(item => item.points.some(point => point.axisValues?.x && point.axisValues.y && point.axisValues.z));
    if (pairedTrajectories.length) {
      const xIsState = availableAxes.find(axis => axis.variableId === xVariable)?.isState === true;
      const yIsState = availableAxes.find(axis => axis.variableId === yVariable)?.isState === true;
      const zIsState = availableAxes.find(axis => axis.variableId === zVariable)?.isState === true;
      const numericAxis = (value: HistoricalPlotAxisValue, isState = false) => axisNumber(value, activeValueMode, isState);
      const samples = pairedTrajectories.flatMap(item => item.points.flatMap(point => {
        const axes = point.axisValues;
        if (!axes?.z) return [];
        const x = numericAxis(axes.x, xIsState), y = numericAxis(axes.y, yIsState), z = numericAxis(axes.z, zIsState);
        return x === undefined || y === undefined || z === undefined ? [] : [{ point, x, y, z }];
      }));
      const xr = bounds(samples.map(value => value.x)), yr = bounds(samples.map(value => value.y)), zr = bounds(samples.map(value => value.z));
      const yawCos = Math.cos(camera.yaw), yawSin = Math.sin(camera.yaw);
      const pitchCos = Math.cos(camera.pitch), pitchSin = Math.sin(camera.pitch);
      const projectedSize = Math.min(innerWidth, innerHeight) * 0.85 * camera.zoom;
      const project = (x: number, y: number, z: number) => {
        const rotatedX = x * yawCos - y * yawSin, rotatedY = x * yawSin + y * yawCos;
        const elevatedY = rotatedY * pitchCos - z * pitchSin;
        return { x: SVG.left + innerWidth / 2 + rotatedX * projectedSize,
          y: SVG.top + innerHeight / 2 - elevatedY * projectedSize };
      };
      const axes = [
        { label: availableAxes.find(axis => axis.variableId === xVariable)?.name ?? xVariable, end: project(.5, -.5, -.5) },
        { label: availableAxes.find(axis => axis.variableId === yVariable)?.name ?? yVariable, end: project(-.5, .5, -.5) },
        { label: availableAxes.find(axis => axis.variableId === zVariable)?.name ?? zVariable, end: project(-.5, -.5, .5) },
      ].map(axis => ({ ...axis, start: project(-.5, -.5, -.5) }));
      const paths = pairedTrajectories.map((item, index) => {
        const points: Array<XYPoint | null> = [];
        for (const point of item.points) {
          const values = point.axisValues;
          if (!values?.z) { points.push(null); continue; }
          const x = numericAxis(values.x, xIsState), y = numericAxis(values.y, yIsState), z = numericAxis(values.z, zIsState);
          if (x === undefined || y === undefined || z === undefined) { points.push(null); continue; }
          if (point.breakBefore) points.push(null);
          const normalizedX = (x - xr[0]) / (xr[1] - xr[0]) - .5;
          const normalizedY = (y - yr[0]) / (yr[1] - yr[0]) - .5;
          const normalizedZ = (z - zr[0]) / (zr[1] - zr[0]) - .5;
          points.push({ ...project(normalizedX, normalizedY, normalizedZ), source: point });
        }
        const segments: XYPoint[][] = [];
        let segment: XYPoint[] = [];
        for (const point of points) {
          if (!point) { if (segment.length) segments.push(segment); segment = []; }
          else segment.push(point);
        }
        if (segment.length) segments.push(segment);
        const isolated = segments.filter(value => value.length === 1).map(value => value[0]!);
        const plotted = points.filter((point): point is XYPoint => !!point);
        return { id: item.variableId, name: item.name, unit: item.unit ?? '', color: COLORS[index % COLORS.length],
          path: pathFor(points, false), isolatedPath: isolatedMarkerPath(isolated), points: plotted, activityBands: [],
          isolatedSamples: undefined, isolatedOnly: false, isState: item.isState };
      });
      return { paths, axes, xBounds: [0, 1] as [number, number], yBounds: [0, 1] as [number, number],
        xLabel: xVariable, yLabel: `${yVariable} · ${zVariable}`, timeAxis: false };
    }

    const xyzSeries = [selectedX, selectedY, selectedZ].filter((item): item is NormalizedHistoricalPlotSeries => !!item);
    const joined = new Map<string, { point: HistoricalPlotPoint; values: [number, number, number] }>();
    for (let axis = 0; axis < xyzSeries.length; axis++) for (const point of xyzSeries[axis]!.points) {
      if (!validPoint(point)) continue;
      const value = plotPointNumber(point, activeValueMode, xyzSeries[axis]!.isState);
      if (value === undefined) continue;
      const key = sampleKey(point), entry = joined.get(key) ?? { point, values: [Number.NaN, Number.NaN, Number.NaN] };
      entry.values[axis] = value;
      joined.set(key, entry);
    }
    const xyzValues = [...joined.values()].filter(entry => entry.values.every(Number.isFinite));
    const xr = bounds(xyzValues.map(entry => entry.values[0])), yr = bounds(xyzValues.map(entry => entry.values[1])), zr = bounds(xyzValues.map(entry => entry.values[2]));
    const yawCos = Math.cos(camera.yaw), yawSin = Math.sin(camera.yaw);
    const pitchCos = Math.cos(camera.pitch), pitchSin = Math.sin(camera.pitch);
    const projectedSize = Math.min(innerWidth, innerHeight) * 0.85 * camera.zoom;
    const project = (x: number, y: number, z: number) => {
      const rotatedX = x * yawCos - y * yawSin;
      const rotatedY = x * yawSin + y * yawCos;
      const elevatedY = rotatedY * pitchCos - z * pitchSin;
      return { x: SVG.left + innerWidth / 2 + rotatedX * projectedSize,
        y: SVG.top + innerHeight / 2 - elevatedY * projectedSize };
    };
    const xyzPoints = xyzValues.map(entry => {
      const x = (entry.values[0] - xr[0]) / (xr[1] - xr[0]) - 0.5;
      const y = (entry.values[1] - yr[0]) / (yr[1] - yr[0]) - 0.5;
      const z = (entry.values[2] - zr[0]) / (zr[1] - zr[0]) - 0.5;
      return { source: entry.point, ...project(x, y, z) };
    });
    const axisOrigin = project(-0.5, -0.5, -0.5);
    const axes = [
      { label: selectedX?.name ?? 'X', end: project(0.5, -0.5, -0.5) },
      { label: selectedY?.name ?? 'Y', end: project(-0.5, 0.5, -0.5) },
      { label: selectedZ?.name ?? 'Z', end: project(-0.5, -0.5, 0.5) },
    ].map(axis => ({ ...axis, start: axisOrigin }));
    const xyzPath = pathFor(xyzPoints.map(point => point), false);
    const plotPath: SeriesPath[] = xyzSeries.length === 3 ? [{ id: 'xyz', name: xyzSeries.map(series => series.name).join(' · '),
      unit: '', color: COLORS[0]!, path: xyzPath,
      isolatedPath: xyzPoints.length === 1 ? isolatedMarkerPath(xyzPoints) : '', points: xyzPoints, activityBands: [],
      isolatedSamples: undefined, isolatedOnly: false }] : [];
    return { paths: plotPath, axes, xBounds: [0, 1] as [number, number], yBounds: [0, 1] as [number, number],
      xLabel: `X · ${selectedX?.name ?? '—'}`, yLabel: `Y · ${selectedY?.name ?? '—'} · Z · ${selectedZ?.name ?? '—'}`, timeAxis: false };
  }, [series, mode, activeValueMode, xVariable, yVariable, zVariable, innerWidth, innerHeight, selectedX, selectedY, selectedZ, windowStart, windowEnd, camera]);

  const isolatedImage = useMemo(() => {
    if ((mode !== 'time' && mode !== 'step') || windowStart === undefined || windowEnd === undefined) return '';
    const layers = built.paths.flatMap(series => {
      const samples = series.isolatedSamples;
      return samples && visible[series.id] !== false ? [{ samples, color: series.color }] : [];
    });
    return isolatedHistoryImage(layers, windowStart, windowEnd, built.yBounds, innerWidth, innerHeight,
      activeValueMode === 'raw' ? 'raw' : 'decoded');
  }, [built.paths, built.yBounds, mode, windowStart, windowEnd, innerWidth, innerHeight, visible, activeValueMode]);

  useEffect(() => {
    const pointer = lastPointer.current;
    const svg = surface.current?.querySelector<SVGSVGElement>('.vh-plot-svg');
    if (!pointer || !svg || dragStart.current !== undefined || cameraDrag.current) return;
    svg.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, clientX: pointer.x, clientY: pointer.y, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    }));
  }, [built, visible]);

  const publishWindow = (from: bigint, to: bigint, preserveSpan = false) => {
    const lower = readNs(fullFromNs), upper = readNs(fullToNs);
    const span = to - from;
    if (preserveSpan && lower !== undefined && from < lower) { from = lower; to = lower + span; }
    if (preserveSpan && upper !== undefined && to > upper) { to = upper; from = upper - span; }
    if (lower !== undefined && from < lower) from = lower;
    if (upper !== undefined && to > upper) to = upper;
    if (to <= from) return;
    windowDraft.current = { from, to };
    onWindowChange?.(from.toString(), to.toString());
  };
  const pointX = (event: { clientX: number; currentTarget: SVGSVGElement }) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return (event.clientX - rect.left) / Math.max(rect.width, 1) * plotWidth;
  };
  const timeFactor = (x: number) => BigInt(Math.round(Math.min(1, Math.max(0, (x - SVG.left) / innerWidth)) * 1_000_000));
  const chooseMode = (next: HistoryPlotType) => {
    setMode(next);
    onModeChange?.(next);
  };
  const xTicks = niceTicks(built.xBounds,5);
  const yTicks = niceTicks(built.yBounds,5);
  const referenceTime = referenceLinked && (mode === 'time' || mode === 'step') ? readNs(referenceTimeNs) : undefined;
  const referenceOffset = referenceTime !== undefined && windowStart !== undefined
    && windowEnd !== undefined && referenceTime >= windowStart && referenceTime <= windowEnd
    ? relativeTime(referenceTime.toString(), windowStart) : undefined;
  const referenceX = referenceOffset === undefined ? undefined
    : scale(referenceOffset, built.xBounds, SVG.left, SVG.left + innerWidth);

  const legendStyle = {
    ...(legendPosition ? {
      left: `${Math.min(Math.max(0, legendPosition.left), Math.max(0, plotWidth - (legendSize?.width ?? 360)))}px`,
      top: `${Math.min(Math.max(0, legendPosition.top), Math.max(0, plotHeight - (legendSize?.height ?? 78)))}px`, right: 'auto',
    } : {}),
    ...(legendSize ? { width: `${legendSize.width}px`, height: `${legendSize.height}px`, maxHeight: `${legendSize.height}px` } : {}),
  };
  const startLegendPointer = (kind: 'move' | 'resize', event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const bounds = event.currentTarget.closest('.vh-plot-legend')?.getBoundingClientRect();
    const surfaceBounds = surface.current?.getBoundingClientRect();
    if (!bounds || !surfaceBounds) return;
    legendPointer.current = { kind, x: event.clientX, y: event.clientY,
      left: bounds.left - surfaceBounds.left, top: bounds.top - surfaceBounds.top,
      width: bounds.width, height: bounds.height };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const moveLegendPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = legendPointer.current;
    if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (start.kind === 'move') setLegendPosition({
      left: Math.max(0, Math.min(plotWidth - (legendSize?.width ?? start.width), start.left + dx)),
      top: Math.max(0, Math.min(plotHeight - (legendSize?.height ?? start.height), start.top + dy)),
    });
    else setLegendSize({ width: Math.max(170, Math.min(420, start.width + dx)),
      height: Math.max(100, Math.min(plotHeight - 54, start.height + dy)) });
  };
  const endLegendPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    legendPointer.current = undefined;
  };

  return <section ref={surface} className="vh-plot" aria-label={title}>
    {showControls && <header className="vh-plot-toolbar">
      <label>图形<select aria-label="历史图形类型" value={mode} onChange={event => chooseMode(event.target.value as HistoryPlotType)}>
        <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
        <option value="xy" disabled={availableAxes.length < 2}>XY</option><option value="xyz" disabled={availableAxes.length < 3}>XYZ</option>
      </select></label>
      <label>值<select aria-label="历史绘图值模式" value={activeValueMode} onChange={event => {
        const next = event.target.value as HistoryValueMode;
        setActiveValueMode(next);
        onValueModeChange?.(next);
      }}>
        <option value="engineering">工程值</option><option value="raw">源码</option>
      </select></label>
      {mode === 'xy' && <label>X 轴<select aria-label="XY X 轴变量" value={xVariable} onChange={event => updateAxis('xId',event.target.value)}>
        {availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}</select></label>}
      {mode === 'xyz' && <div className="vh-plot-xyz">
        <label>X<select aria-label="XYZ X 轴变量" value={xVariable} onChange={event => updateAxis('xId',event.target.value)}>{availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}</select></label>
        <label>Y<select aria-label="XYZ Y 轴变量" value={yVariable} onChange={event => updateAxis('yId',event.target.value)}>{availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}</select></label>
        <label>Z<select aria-label="XYZ Z 轴变量" value={zVariable} onChange={event => updateAxis('zId',event.target.value)}>{availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}</select></label>
      </div>}
      <span>{data.series.length} 个变量</span>
    </header>}
    <svg className="vh-plot-svg" viewBox={`0 0 ${plotWidth} ${plotHeight}`} role="img" aria-label={title}
      onWheel={event => {
        if (mode === 'xyz' && event.deltaY) {
          event.preventDefault();
          setCamera(current => ({ ...current, zoom: Math.max(.45, Math.min(3.5, current.zoom * (event.deltaY < 0 ? 1.08 : .92))) }));
          return;
        }
        const range = windowDraft.current;
        if (!timeNavigation || !range || !event.deltaY) return;
        const factor = timeFactor(pointX(event));
        const span = range.to - range.from;
        const next = event.deltaY < 0 ? span * 4n / 5n : span * 5n / 4n;
        if (next === span || next < 1n) return;
        const start = range.from + (span - next) * factor / 1_000_000n;
        publishWindow(start, start + next);
      }}
      onPointerMove={event => {
        lastPointer.current = { x: event.clientX, y: event.clientY };
        const orbit = cameraDrag.current;
        if (orbit) {
          setCamera(current => ({ ...current, yaw: orbit.yaw + (event.clientX - orbit.x) * .008,
            pitch: Math.max(-1.35, Math.min(1.35, orbit.pitch + (event.clientY - orbit.y) * .008)) }));
          return;
        }
        const start = dragStart.current;
        if (start !== undefined) {
          const end = Math.max(SVG.left, Math.min(SVG.left + innerWidth, pointX(event)));
          if (dragMode.current === 'pending' && Math.abs(end - start) > 5) {
            if (dragHoldTimer.current !== undefined) window.clearTimeout(dragHoldTimer.current);
            dragHoldTimer.current = undefined;
            dragMode.current = 'pan';
          }
          if (dragMode.current === 'box') {
            setBrush({ from: start, to: end });
            if (Math.abs(end - start) > 5) { hoverKey.current = ''; setHover(undefined); }
          }
          return;
        }
        if (!built.paths.length) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const cursorX = (event.clientX - rect.left) / Math.max(rect.width, 1) * plotWidth;
        const cursorY = (event.clientY - rect.top) / Math.max(rect.height, 1) * plotHeight;
        let nearest: { point: XYPoint; seriesId: string; distance: number } | undefined;
        for (const series of built.paths) {
          const isolated = series.isolatedSamples;
          if (visible[series.id] === false || (!series.points.length && !isolated?.count)) continue;
          const range = windowDraft.current;
          if (isolated && (mode === 'time' || mode === 'step') && range) {
            const targetNs = range.from + (range.to - range.from) * timeFactor(cursorX) / 1_000_000n;
            const sampleIndex = nearestIsolatedIndex(isolated, targetNs);
            if (sampleIndex >= 0 && sampleIndex < isolated.count) {
              const source = isolated.pointAt(sampleIndex);
              const xValue = relativeTime(source.receiveNs, windowStart ?? range.from);
              const yValue = plotPointNumber(source, activeValueMode, series.isState);
              if (xValue !== undefined && yValue !== undefined) {
                const point = { source, x: scale(xValue, built.xBounds, SVG.left, SVG.left + innerWidth),
                  y: scale(yValue, built.yBounds, SVG.top, SVG.top + innerHeight, true) };
                const distance = Math.hypot(point.x - cursorX, point.y - cursorY);
                if (!nearest || distance < nearest.distance) nearest = { point, seriesId: series.id, distance };
              }
            }
            if (series.isolatedOnly) continue;
          }
          const indexes: number[] = [];
          if (mode === 'time' || mode === 'step') {
            let low = 0, high = series.points.length;
            while (low < high) {
              const middle = low + Math.floor((high - low) / 2);
              if (series.points[middle]!.x < cursorX) low = middle + 1;
              else high = middle;
            }
            if (low > 0) indexes.push(low - 1);
            if (low < series.points.length) indexes.push(low);
          } else {
            for (let index = 0; index < series.points.length; index++) indexes.push(index);
          }
          for (const index of indexes) {
            const point = series.points[index]!;
            const distance = Math.hypot(point.x - cursorX, point.y - cursorY);
            if (!nearest || distance < nearest.distance) nearest = { point, seriesId: series.id, distance };
          }
          let bandLow = 0, bandHigh = series.activityBands.length;
          while (bandLow < bandHigh) {
            const middle = bandLow + Math.floor((bandHigh - bandLow) / 2);
            const band = series.activityBands[middle]!;
            if (band.x + band.width < cursorX) bandLow = middle + 1;
            else bandHigh = middle;
          }
          for (let bandIndex = bandLow; bandIndex < series.activityBands.length; bandIndex++) {
            const band = series.activityBands[bandIndex]!;
            if (band.x > cursorX) break;
            if (cursorX < band.x || cursorX > band.x + band.width
                || cursorY < band.y || cursorY > band.y + band.height) continue;
            nearest = { point: band.anchor, seriesId: series.id, distance: 0 };
          }
        }
        if (nearest) {
          const key = JSON.stringify([nearest.seriesId, sampleKey(nearest.point.source)]);
          if (key !== hoverKey.current) {
            hoverKey.current = key;
            setHover({ point: nearest.point.source, variableId: nearest.seriesId, screenX: nearest.point.x, screenY: nearest.point.y, key });
            if (referenceLinked && (mode === 'time' || mode === 'step')) onReferenceTimeChange?.(nearest.point.source.receiveNs);
          }
        }
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        if (mode === 'xyz') {
          cameraDrag.current = { x: event.clientX, y: event.clientY, yaw: camera.yaw, pitch: camera.pitch };
          event.currentTarget.setPointerCapture(event.pointerId);
          hoverKey.current = '';
          setHover(undefined);
          return;
        }
        const x = pointX(event);
        const range = windowDraft.current;
        if (!timeNavigation || !range || x < SVG.left || x > SVG.left + innerWidth) return;
        dragStart.current = x;
        dragRange.current = range;
        dragMode.current = boxZoom ? 'box' : 'pending';
        if (!boxZoom) dragHoldTimer.current = window.setTimeout(() => {
          if (dragMode.current === 'pending') dragMode.current = 'box';
        }, 350);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerUp={event => {
        lastPointer.current = { x: event.clientX, y: event.clientY };
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        if (cameraDrag.current) { cameraDrag.current = undefined; return; }
        const start = dragStart.current, end = pointX(event), range = dragRange.current, gesture = dragMode.current;
        dragStart.current = undefined;
        dragMode.current = undefined;
        dragRange.current = undefined;
        if (dragHoldTimer.current !== undefined) window.clearTimeout(dragHoldTimer.current);
        dragHoldTimer.current = undefined;
        setBrush(undefined);
        if (range && start !== undefined && gesture === 'box' && Math.abs(end - start) > 5) {
          const span = range.to - range.from;
          publishWindow(range.from + span * timeFactor(Math.min(start, end)) / 1_000_000n,
            range.from + span * timeFactor(Math.max(start, end)) / 1_000_000n);
        } else if (range && start !== undefined && gesture === 'pan' && Math.abs(end - start) > 5) {
          const delta = (range.to - range.from) * BigInt(Math.round((start - end) / innerWidth * 1_000_000)) / 1_000_000n;
          publishWindow(range.from + delta, range.to + delta, true);
        }
      }}
      onPointerCancel={() => {
        dragStart.current = undefined; dragMode.current = undefined; dragRange.current = undefined;
        cameraDrag.current = undefined; if (dragHoldTimer.current !== undefined) window.clearTimeout(dragHoldTimer.current);
        dragHoldTimer.current = undefined; setBrush(undefined);
      }}
      onDoubleClick={() => {
        hoverKey.current = '';
        setHover(undefined);
        if (mode === 'xyz') { setCamera({ yaw: Math.PI / 4, pitch: .48, zoom: 1 }); return; }
        const lower = readNs(fullFromNs), upper = readNs(fullToNs);
        if (timeNavigation && lower !== undefined && upper !== undefined) publishWindow(lower, upper);
      }}>
      <rect x="0" y="0" width={plotWidth} height={plotHeight} fill="var(--vh-plot-bg, #ffffff)"/>
      {mode !== 'xyz' && xTicks.map((tick, index) => {
        const x = scale(tick, built.xBounds, SVG.left, SVG.left + innerWidth);
        return <g key={index}><line x1={x} y1={SVG.top} x2={x} y2={SVG.top + innerHeight} stroke="var(--vh-plot-grid, #e5e9ef)" strokeDasharray="4 4"/>
          <text x={x} y={SVG.top + innerHeight + 19} textAnchor="middle">{built.timeAxis ? timeTickLabel(tick,windowStart,windowEnd) : labelTick(tick)}</text></g>;
      })}
      {mode !== 'xyz' && yTicks.map((tick, index) => {
        const y = scale(tick, built.yBounds, SVG.top, SVG.top + innerHeight, true);
        return <g key={index}><line x1={SVG.left} y1={y} x2={SVG.left + innerWidth} y2={y} stroke="var(--vh-plot-grid, #e5e9ef)" strokeDasharray="4 4"/>
          <text x={SVG.left - 7} y={y + 4} textAnchor="end">{labelTick(tick)}</text></g>;
      })}
      {mode === 'xyz' ? built.axes.map(axis => <g key={axis.label}>
        <line x1={axis.start.x} y1={axis.start.y} x2={axis.end.x} y2={axis.end.y} stroke="var(--vh-plot-axis, #778395)"/>
        <text x={axis.end.x + 5} y={axis.end.y - 5}>{axis.label}</text>
      </g>) : <g>
        <line x1={SVG.left} y1={SVG.top} x2={SVG.left} y2={SVG.top + innerHeight} stroke="var(--vh-plot-axis, #778395)"/>
        <line x1={SVG.left} y1={SVG.top + innerHeight} x2={SVG.left + innerWidth} y2={SVG.top + innerHeight} stroke="var(--vh-plot-axis, #778395)"/>
      </g>}
      {built.paths.map(series => series.activityBands.length > 0 && <path key={`${series.id}:activity`}
        className="vh-state-activity" data-band-count={series.activityBands.length}
        d={activityBandPath(series.activityBands)} fill={series.color} fillOpacity=".24" stroke="none"/>)}
      {isolatedImage && <image className="vh-isolated-point-layer" href={isolatedImage} x={SVG.left} y={SVG.top}
        width={innerWidth} height={innerHeight} preserveAspectRatio="none" pointerEvents="none"/>}
      {built.paths.map((series, index) => <path key={series.id} d={visible[series.id] === false ? '' : series.path}
        fill="none" stroke={series.color || COLORS[index % COLORS.length]} strokeWidth="1.8" vectorEffect="non-scaling-stroke"/>)}
      {built.paths.map((series, index) => <path key={`${series.id}:isolated`}
        className="vh-isolated-samples" data-sample-count={series.points.length}
        d={visible[series.id] === false ? '' : series.isolatedPath} fill={series.color || COLORS[index % COLORS.length]} stroke="none"/>)}
      {hover && <g>{mode !== 'xyz' && <line x1={hover.screenX} y1={SVG.top} x2={hover.screenX} y2={SVG.top + innerHeight} stroke="#707a88" strokeDasharray="4 4"/>}
        <circle cx={hover.screenX} cy={hover.screenY} r="4" fill="#fff" stroke="#2865b0" strokeWidth="2"/></g>}
      {referenceX !== undefined && <line className="vh-reference-line" x1={referenceX} y1={SVG.top}
        x2={referenceX} y2={SVG.top + innerHeight} stroke="#c35c24" strokeDasharray="3 3" pointerEvents="none"/>}
      {brush && Math.abs(brush.to - brush.from) > 5 && <rect x={Math.min(brush.from, brush.to)} y={SVG.top}
        width={Math.abs(brush.to - brush.from)} height={innerHeight} fill="#3977c5" fillOpacity=".14"
        stroke="#3977c5" strokeDasharray="4 3"/>}
      {mode === 'xy' && <g><text x={SVG.left + innerWidth / 2} y={plotHeight - 4} textAnchor="middle">{built.xLabel}</text>
        <text x="14" y={SVG.top + innerHeight / 2} textAnchor="middle" transform={`rotate(-90 14 ${SVG.top + innerHeight / 2})`}>{built.yLabel}</text></g>}
    </svg>
    {!showControls && mode === 'xy' && <div className="vh-plot-axes">
      <label>X 轴<select aria-label="XY X 轴变量" value={xVariable} onChange={event => updateAxis('xId',event.target.value)}>
        {availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}
      </select></label>
      <span>Y 轴 {series.filter(item => item.variableId !== xVariable).map(item => item.name).join('、') || '—'}</span>
    </div>}
    {!showControls && mode === 'xyz' && <div className="vh-plot-axes">
      <label>X<select aria-label="XYZ X 轴变量" value={xVariable} onChange={event => updateAxis('xId',event.target.value)}>
        {availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}
      </select></label>
      <label>Y<select aria-label="XYZ Y 轴变量" value={yVariable} onChange={event => updateAxis('yId',event.target.value)}>
        {availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}
      </select></label>
      <label>Z<select aria-label="XYZ Z 轴变量" value={zVariable} onChange={event => updateAxis('zId',event.target.value)}>
        {availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}
      </select></label>
    </div>}
    <div className="vh-plot-legend" style={legendStyle} aria-label="历史图例">
      <div className="vh-plot-legend-head" onPointerDown={event => startLegendPointer('move', event)}
        onPointerMove={moveLegendPointer} onPointerUp={endLegendPointer} onPointerCancel={endLegendPointer}
        aria-label="移动图例" title="拖动图例">
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><circle cx="3" cy="3" r="1"/><circle cx="9" cy="3" r="1"/><circle cx="3" cy="9" r="1"/><circle cx="9" cy="9" r="1"/></svg>
      </div>
      <div className="vh-plot-legend-items">{built.paths.map((series, index) => <button key={series.id}
      aria-pressed={visible[series.id] !== false} onClick={() => setVisible(current => ({ ...current, [series.id]: current[series.id] === false }))}>
      <i style={{ background: series.color || COLORS[index % COLORS.length] }}/><span>{series.name}</span>
      {series.unit && series.unit.toLocaleLowerCase() !== 'code' && <small>({series.unit})</small>}
    </button>)}</div>
      <div className="vh-plot-legend-resize" role="separator" aria-label="调整图例大小"
        onPointerDown={event => startLegendPointer('resize', event)} onPointerMove={moveLegendPointer}
        onPointerUp={endLegendPointer} onPointerCancel={endLegendPointer}/>
    </div>
    {hover && <button className="vh-plot-point" onClick={() => onInspect?.(hover.point, hover.variableId)}
      title={hover.point.denseStateActivity ? '密集状态活动摘要，悬停读取真实观测，点击查看完整记录' : '悬停值来自真实历史观测，点击查看完整记录'}>
      {built.paths.find(series => series.id === hover.variableId)?.name ?? hover.variableId} · {
        hoverDetail?.key === hover.key ? hoverDetail.value
          : hoverDetailBusy ? '正在读取精确历史样本…'
            : hover.point.denseStateActivity ? denseStateActivityText(hover.point)
              : `${hover.point.bucketProjection ? '≈ ' : ''}${hover.point.engineering ?? hover.point.raw ?? '无值'} · ${hover.point.receiveNs} ns · ${hover.point.source ?? ''} / ${hover.point.channel ?? ''}`}
      {hover.point.referenceValue ? ` · 参考值 ${hover.point.referenceValue}` : ''}
    </button>}
    {!built.paths.length && <p className="vh-plot-empty">当前范围没有可绘制的有效样本。</p>}
  </section>;
}

/** Rasterize the current chart for an offline DOCX report. */
export async function captureHistoryPlotPng(svg: SVGSVGElement, pixelRatio = 2,
  format: 'image/png' | 'image/jpeg' = 'image/png', fullLegend = false): Promise<Uint8Array> {
  const scale = Math.max(1, Math.min(pixelRatio, 3));
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) throw new Error('历史图尚未完成布局，无法导出。');
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(rect.width)); clone.setAttribute('height', String(rect.height));
  // Resolve the DSH theme and fonts before the SVG leaves its document.
  const originals = svg.querySelectorAll<SVGElement>('*'), children = clone.querySelectorAll<SVGElement>('*');
  originals.forEach((element, i) => {
    const style = getComputedStyle(element);
    for (const name of ['stroke','stroke-width','stroke-dasharray','fill','fill-opacity','opacity','font-family','font-size','font-weight','text-anchor'])
      children[i]!.style.setProperty(name, style.getPropertyValue(name));
  });
  const legend = svg.closest('.vh-plot')?.querySelector<HTMLElement>('.vh-plot-legend');
  const entries = Array.from(legend?.querySelectorAll<HTMLButtonElement>('.vh-plot-legend-items button') ?? []);
  const box = legend?.getBoundingClientRect();
  const background = legend ? getComputedStyle(legend).backgroundColor : '#ffffff';
  const first = entries[0]?.getBoundingClientRect();
  const lineHeight = Math.ceil(first?.height ?? 22);
  const columns = first ? Math.max(1, Math.floor(rect.width / Math.max(90,first.width+5))) : 1;
  const extra = fullLegend && entries.length ? Math.ceil(entries.length / columns)*lineHeight+8 : 0;
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(rect.width*scale); canvas.height = Math.ceil((rect.height+extra)*scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('当前浏览器无法导出历史图。');
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)],{type:'image/svg+xml;charset=utf-8'}));
  try {
    const image = new Image();
    await new Promise<void>((resolve,reject)=>{image.onload=()=>resolve();image.onerror=()=>reject(new Error('历史绘图图层无法生成图像。'));image.src=url;});
    ctx.scale(scale,scale);
    const plotBackground = getComputedStyle(svg).getPropertyValue('--vh-bg').trim();
    ctx.fillStyle = plotBackground.startsWith('#') || plotBackground.startsWith('rgb') ? plotBackground : '#ffffff';
    ctx.fillRect(0,0,rect.width,rect.height+extra);
    ctx.drawImage(image,0,0,rect.width,rect.height);
    if (legend && box && entries.length) {
      const x = fullLegend ? 0 : box.left-rect.left;
      const y = fullLegend ? rect.height : box.top-rect.top;
      const width = fullLegend ? rect.width : box.width;
      const height = fullLegend ? extra : box.height;
      ctx.save();
      ctx.beginPath(); ctx.rect(x,y,width,height); ctx.clip();
      ctx.fillStyle=background; ctx.fillRect(x,y,width,height);
      ctx.strokeStyle=getComputedStyle(legend).borderColor;ctx.lineWidth=1;
      ctx.strokeRect(x+.5,y+.5,width-1,height-1);
      const viewport = legend.querySelector('.vh-plot-legend-items')?.getBoundingClientRect();
      if (viewport && !fullLegend) {ctx.beginPath();ctx.rect(viewport.left-rect.left,viewport.top-rect.top,viewport.width,viewport.height);ctx.clip();}
      entries.forEach((entry,index)=>{
        const item=entry.getBoundingClientRect(), mark=entry.querySelector('i');
        const style=getComputedStyle(entry);
        const left=fullLegend ? 5+(index%columns)*(width/columns) : item.left-rect.left;
        const mid=fullLegend ? y+4+(Math.floor(index/columns)+.5)*lineHeight : item.top-rect.top+item.height/2;
        ctx.globalAlpha=Number(style.opacity)||1;
        ctx.fillStyle=mark?getComputedStyle(mark).backgroundColor:style.color;
        ctx.fillRect(left+2,mid-1,16,2);
        ctx.font=style.font || `${style.fontSize} ${style.fontFamily}`;
        ctx.fillStyle=style.color;ctx.textBaseline='middle';
        ctx.fillText((entry.textContent??'').trim(),left+21,mid,Math.max(1,(fullLegend?width/columns:item.width)-22));
      });
      ctx.restore();
    }
    const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error('历史图图片生成失败。')),format));
    return new Uint8Array(await blob.arrayBuffer());
  } finally { URL.revokeObjectURL(url); }
}
