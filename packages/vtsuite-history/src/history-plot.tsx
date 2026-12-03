import React, { useEffect, useMemo, useRef, useState } from 'react';

export type HistoryPlotType = 'time' | 'step' | 'xy' | 'xyz';
export type HistoryValueMode = 'raw' | 'engineering';

export interface HistoricalPlotPoint {
  receiveNs: string;
  source?: string;
  channel?: string;
  session?: string;
  sequence?: string;
  frame?: number;
  timeSegment?: string;
  breakBefore?: boolean;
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
  points: Array<HistoricalPlotPoint | NativeHistoricalPlotPoint>;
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
  onWindowChange?(fromNs: string, toNs: string): void;
  fullFromNs?: string;
  fullToNs?: string;
}

interface XYPoint { x: number; y: number; source: HistoricalPlotPoint }
interface SeriesPath { id: string; name: string; unit: string; color: string; path: string; points: XYPoint[] }

const COLORS = ['#3977c5', '#df9a28', '#3d9b78', '#bc5c75', '#8267ba', '#498d9e', '#a66a43', '#687a91'];
const INVALID_QUALITY = new Set(['INVALID', 'NO_DATA', 'MISSING', 'GAP', 'ERROR', 'UNKNOWN', 'PARSEERROR', '0', '3']);
const SVG = { left: 58, top: 18, right: 18, bottom: 42 };
function readNs(value: string | undefined) { return value && /^-?\d+$/.test(value) ? BigInt(value) : undefined; }

function numberValue(value: string | undefined) {
  if (value == null || value.trim() === '') return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function validPoint(point: HistoricalPlotPoint) {
  return !point.quality || !INVALID_QUALITY.has(point.quality.toUpperCase());
}

function normalizePlotPoint(input: HistoricalPlotPoint | NativeHistoricalPlotPoint): HistoricalPlotPoint {
  const point = input as unknown as Record<string, unknown>;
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
    breakBefore: point.breakBefore === true,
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
  return JSON.stringify([point.session ?? '', point.source ?? '', point.channel ?? '',
    point.sequence ?? '', point.frame ?? '', point.receiveNs]);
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

function relativeTime(value: string, origin: bigint) {
  try {
    const difference = BigInt(value) - origin;
    const seconds = Number(difference) / 1_000_000_000;
    return Number.isFinite(seconds) ? seconds : undefined;
  } catch {
    return undefined;
  }
}

function labelTick(value: number, timeAxis: boolean) {
  if (timeAxis) return value >= 60 ? `${Number((value / 60).toPrecision(4))} min` : `${Number(value.toPrecision(4))} s`;
  return Number(value.toPrecision(5)).toString();
}

/** A result-handle-backed history chart. It only renders the returned query window. */
export function HistoryPlot({ data, mode: initialMode = 'time', valueMode = 'engineering',
  title = '历史数据图', width, height = 360, showControls = true,
  onModeChange, onValueModeChange, onInspect, onWindowChange, fullFromNs, fullToNs }: HistoryPlotProps) {
  const [mode, setMode] = useState<HistoryPlotType>(initialMode);
  const [activeValueMode, setActiveValueMode] = useState<HistoryValueMode>(valueMode);
  const [xVariable, setXVariable] = useState(data.series[0]?.variableId ?? '');
  const [yVariable, setYVariable] = useState(data.series[1]?.variableId ?? data.series[0]?.variableId ?? '');
  const [zVariable, setZVariable] = useState(data.series[2]?.variableId ?? '');
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const [hover, setHover] = useState<{ point: HistoricalPlotPoint; variableId: string; screenX: number; screenY: number }>();
  const [brush, setBrush] = useState<{ from: number; to: number }>();
  const dragStart = useRef<number>();
  const plotWidth = Math.max(240, width ?? 760);
  const plotHeight = Math.max(220, height);
  const innerWidth = Math.max(120, plotWidth - SVG.left - SVG.right);
  const innerHeight = Math.max(100, plotHeight - SVG.top - SVG.bottom);
  const series = useMemo<NormalizedHistoricalPlotSeries[]>(() =>
    data.series.map(item => ({ ...item, points: item.points.map(normalizePlotPoint) })), [data.series]);
  const byId = useMemo(() => new Map(series.map(item => [item.variableId, item])), [series]);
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
    setHover(undefined);
  }, [windowStart, windowEnd, mode]);
  useEffect(() => setMode(initialMode), [initialMode]);
  useEffect(() => setActiveValueMode(valueMode), [valueMode]);
  useEffect(() => {
    if (!byId.has(xVariable)) setXVariable(series[0]?.variableId ?? '');
    if (!byId.has(yVariable)) setYVariable(series[1]?.variableId ?? series[0]?.variableId ?? '');
    if (!byId.has(zVariable)) setZVariable(series[2]?.variableId ?? '');
  }, [byId, series, xVariable, yVariable, zVariable]);

  const built = useMemo(() => {
    const explicitRange = windowStart !== undefined && windowEnd !== undefined && windowEnd > windowStart;
    let origin = explicitRange ? windowStart : 0n;
    let maxTime = origin;
    for (const item of series) for (const point of item.points) {
      try {
        const ns = BigInt(point.receiveNs);
        if (!explicitRange && (origin === 0n || ns < origin)) origin = ns;
      } catch {
        // Invalid Oracle timestamps are represented as gaps.
      }
    }
    maxTime = origin;
    for (const item of series) for (const point of item.points) {
      try { const ns = BigInt(point.receiveNs); if (ns > maxTime) maxTime = ns; } catch { /* An invalid timestamp stays a gap. */ }
    }
    const allNumeric = series.flatMap(item => item.points.flatMap(point => {
      if (!validPoint(point)) return [];
      const value = numberValue(activeValueMode === 'raw' ? point.raw : point.engineering);
      return value === undefined ? [] : [value];
    }));
    const endSeconds = explicitRange ? Math.max(1e-9, Number(windowEnd - windowStart) / 1e9)
      : origin === 0n ? 1 : Math.max(1e-9, Number(maxTime - origin) / 1e9);
    const hasTime = series.some(item => item.points.some(point => /^-?\d+$/.test(point.receiveNs)));
    const timeBounds: [number, number] = hasTime || explicitRange
      ? [0, endSeconds] : [0, 1];
    if (timeBounds[0] === timeBounds[1]) timeBounds[1] = 1;
    const yBounds = bounds(allNumeric);

    const makeSeries = (series: NormalizedHistoricalPlotSeries, values: Array<{ point: HistoricalPlotPoint; x: number; y: number; breakBefore?: boolean } | undefined>,
      index: number, xRange = timeBounds, yRange = yBounds): SeriesPath => {
      const points = values.flatMap(value => value ? [
        ...(value.breakBefore ? [null] : []),
        { x: scale(value.x, xRange, SVG.left, SVG.left + innerWidth),
          y: scale(value.y, yRange, SVG.top, SVG.top + innerHeight, true), source: value.point },
      ] : [null]);
      return { id: series.variableId, name: series.name, unit: series.unit ?? '', color: COLORS[index % COLORS.length],
        path: pathFor(points, mode === 'step'), points: points.filter((point): point is XYPoint => !!point) };
    };

    if (mode === 'time' || mode === 'step') {
      const paths = series.map((item, index) => {
        let priorSegment: string | undefined;
        const values = item.points.map(point => {
          const segment = JSON.stringify([point.session ?? '', point.source ?? '', point.channel ?? '', point.timeSegment ?? '']);
          const breakBefore = point.breakBefore || (priorSegment !== undefined && segment !== priorSegment);
          priorSegment = segment;
          if (!validPoint(point)) return undefined;
          const x = relativeTime(point.receiveNs, origin);
          const y = numberValue(activeValueMode === 'raw' ? point.raw : point.engineering);
          return x === undefined || y === undefined ? undefined : { point, x, y, breakBefore };
        });
        return makeSeries(item, values, index);
      });
      return { paths, xBounds: timeBounds, yBounds, xLabel: '接收时间（起始后秒）', yLabel: activeValueMode === 'raw' ? '源码值' : '工程值', timeAxis: true };
    }

    if (mode === 'xy' && selectedX) {
      const xValues = new Map(selectedX.points.filter(validPoint).flatMap(point => {
        const x = numberValue(activeValueMode === 'raw' ? point.raw : point.engineering);
        return x === undefined ? [] : [[sampleKey(point), { point, x }] as const];
      }));
      const ys = series.filter(item => item.variableId !== xVariable);
      const plotYValues = ys.flatMap(series => series.points.flatMap(point => {
        if (!validPoint(point)) return [];
        const y = numberValue(activeValueMode === 'raw' ? point.raw : point.engineering);
        return y === undefined ? [] : [y];
      }));
      const plotYBounds = bounds(plotYValues);
      const xRange = bounds([...xValues.values()].map(value => value.x));
      const paths = ys.map((series, index) => makeSeries(series, series.points.map(point => {
        if (!validPoint(point)) return undefined;
        const x = xValues.get(sampleKey(point))?.x;
        const y = numberValue(activeValueMode === 'raw' ? point.raw : point.engineering);
        return x === undefined || y === undefined ? undefined : { point, x, y };
      }), index, xRange, plotYBounds));
      return { paths, xBounds: xRange, yBounds: plotYBounds,
        xLabel: `${selectedX.name}${selectedX.unit ? ` (${selectedX.unit})` : ''}`,
        yLabel: '工程值', timeAxis: false };
    }

    const xyzSeries = [selectedX, selectedY, selectedZ].filter((item): item is NormalizedHistoricalPlotSeries => !!item);
    const joined = new Map<string, { point: HistoricalPlotPoint; values: [number, number, number] }>();
    for (let axis = 0; axis < xyzSeries.length; axis++) for (const point of xyzSeries[axis]!.points) {
      if (!validPoint(point)) continue;
      const value = numberValue(activeValueMode === 'raw' ? point.raw : point.engineering);
      if (value === undefined) continue;
      const key = sampleKey(point), entry = joined.get(key) ?? { point, values: [Number.NaN, Number.NaN, Number.NaN] };
      entry.values[axis] = value;
      joined.set(key, entry);
    }
    const xyzValues = [...joined.values()].filter(entry => entry.values.every(Number.isFinite));
    const xr = bounds(xyzValues.map(entry => entry.values[0])), yr = bounds(xyzValues.map(entry => entry.values[1])), zr = bounds(xyzValues.map(entry => entry.values[2]));
    const xyzPoints = xyzValues.map(entry => {
      const x = (entry.values[0] - xr[0]) / (xr[1] - xr[0]) - 0.5;
      const y = (entry.values[1] - yr[0]) / (yr[1] - yr[0]) - 0.5;
      const z = (entry.values[2] - zr[0]) / (zr[1] - zr[0]) - 0.5;
      const rotatedX = x * 0.7071 - y * 0.7071, rotatedY = (x * 0.7071 + y * 0.7071) * 0.883 - z * 0.469;
      return { source: entry.point, x: SVG.left + innerWidth / 2 + rotatedX * Math.min(innerWidth, innerHeight) * 0.8,
        y: SVG.top + innerHeight / 2 - rotatedY * Math.min(innerWidth, innerHeight) * 0.8 };
    });
    const xyzPath = pathFor(xyzPoints.map(point => point), false);
    const plotPath: SeriesPath[] = xyzSeries.length === 3 ? [{ id: 'xyz', name: xyzSeries.map(series => series.name).join(' · '),
      unit: '', color: COLORS[0]!, path: xyzPath, points: xyzPoints }] : [];
    return { paths: plotPath, xBounds: [0, 1] as [number, number], yBounds: [0, 1] as [number, number],
      xLabel: `X · ${selectedX?.name ?? '—'}`, yLabel: `Y · ${selectedY?.name ?? '—'} · Z · ${selectedZ?.name ?? '—'}`, timeAxis: false };
  }, [series, mode, activeValueMode, xVariable, yVariable, zVariable, innerWidth, innerHeight, selectedX, selectedY, selectedZ, windowStart, windowEnd]);

  const publishWindow = (from: bigint, to: bigint) => {
    const lower = readNs(fullFromNs), upper = readNs(fullToNs);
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
  const xTicks = Array.from({ length: 6 }, (_, index) =>
    built.xBounds[0] + (built.xBounds[1] - built.xBounds[0]) * index / 5);
  const yTicks = Array.from({ length: 6 }, (_, index) =>
    built.yBounds[0] + (built.yBounds[1] - built.yBounds[0]) * index / 5);

  return <section className="vh-plot" aria-label={title}>
    {showControls && <header className="vh-plot-toolbar">
      <label>图形<select aria-label="历史图形类型" value={mode} onChange={event => chooseMode(event.target.value as HistoryPlotType)}>
        <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
        <option value="xy" disabled={data.series.length < 2}>XY</option><option value="xyz" disabled={data.series.length < 3}>XYZ</option>
      </select></label>
      <label>值<select aria-label="历史绘图值模式" value={activeValueMode} onChange={event => {
        const next = event.target.value as HistoryValueMode;
        setActiveValueMode(next);
        onValueModeChange?.(next);
      }}>
        <option value="engineering">工程值</option><option value="raw">源码</option>
      </select></label>
      {mode === 'xy' && <label>X 轴<select aria-label="XY X 轴变量" value={xVariable} onChange={event => setXVariable(event.target.value)}>
        {data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}</select></label>}
      {mode === 'xyz' && <div className="vh-plot-xyz">
        <label>X<select aria-label="XYZ X 轴变量" value={xVariable} onChange={event => setXVariable(event.target.value)}>{data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}</select></label>
        <label>Y<select aria-label="XYZ Y 轴变量" value={yVariable} onChange={event => setYVariable(event.target.value)}>{data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}</select></label>
        <label>Z<select aria-label="XYZ Z 轴变量" value={zVariable} onChange={event => setZVariable(event.target.value)}>{data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}</select></label>
      </div>}
      <span>{data.series.length} 个变量</span>
    </header>}
    <svg className="vh-plot-svg" viewBox={`0 0 ${plotWidth} ${plotHeight}`} role="img" aria-label={title}
      onWheel={event => {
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
        const start = dragStart.current;
        if (start !== undefined) {
          const end = Math.max(SVG.left, Math.min(SVG.left + innerWidth, pointX(event)));
          setBrush({ from: start, to: end });
          if (Math.abs(end - start) > 5) setHover(undefined);
          return;
        }
        if (!built.paths.length) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const cursorX = (event.clientX - rect.left) / Math.max(rect.width, 1) * plotWidth;
        const cursorY = (event.clientY - rect.top) / Math.max(rect.height, 1) * plotHeight;
        let nearest: { point: XYPoint; seriesId: string; distance: number } | undefined;
        for (const series of built.paths) for (const point of visible[series.id] === false ? [] : series.points) {
          const distance = Math.hypot(point.x - cursorX, point.y - cursorY);
          if (!nearest || distance < nearest.distance) nearest = { point, seriesId: series.id, distance };
        }
        if (nearest) setHover({ point: nearest.point.source, variableId: nearest.seriesId, screenX: nearest.point.x, screenY: nearest.point.y });
      }}
      onPointerDown={event => {
        const x = pointX(event);
        if (event.button !== 0 || !timeNavigation || x < SVG.left || x > SVG.left + innerWidth) return;
        dragStart.current = x;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerUp={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        const start = dragStart.current, end = pointX(event), range = windowDraft.current;
        dragStart.current = undefined;
        setBrush(undefined);
        if (range && start !== undefined && Math.abs(end - start) > 5) {
          const span = range.to - range.from;
          publishWindow(range.from + span * timeFactor(Math.min(start, end)) / 1_000_000n,
            range.from + span * timeFactor(Math.max(start, end)) / 1_000_000n);
        }
      }}
      onPointerCancel={() => { dragStart.current = undefined; setBrush(undefined); }}
      onDoubleClick={() => {
        setHover(undefined);
        const lower = readNs(fullFromNs), upper = readNs(fullToNs);
        if (timeNavigation && lower !== undefined && upper !== undefined) publishWindow(lower, upper);
      }}>
      <rect x="0" y="0" width={plotWidth} height={plotHeight} fill="var(--vh-plot-bg, #ffffff)"/>
      {xTicks.map((tick, index) => {
        const x = scale(tick, built.xBounds, SVG.left, SVG.left + innerWidth);
        return <g key={index}><line x1={x} y1={SVG.top} x2={x} y2={SVG.top + innerHeight} stroke="var(--vh-plot-grid, #e5e9ef)"/>
          <text x={x} y={SVG.top + innerHeight + 19} textAnchor="middle">{labelTick(tick, built.timeAxis)}</text></g>;
      })}
      {yTicks.map((tick, index) => {
        const y = scale(tick, built.yBounds, SVG.top, SVG.top + innerHeight, true);
        return <g key={index}><line x1={SVG.left} y1={y} x2={SVG.left + innerWidth} y2={y} stroke="var(--vh-plot-grid, #e5e9ef)"/>
          <text x={SVG.left - 7} y={y + 4} textAnchor="end">{labelTick(tick, false)}</text></g>;
      })}
      <line x1={SVG.left} y1={SVG.top} x2={SVG.left} y2={SVG.top + innerHeight} stroke="var(--vh-plot-axis, #778395)"/>
      <line x1={SVG.left} y1={SVG.top + innerHeight} x2={SVG.left + innerWidth} y2={SVG.top + innerHeight} stroke="var(--vh-plot-axis, #778395)"/>
      {built.paths.map((series, index) => <path key={series.id} d={visible[series.id] === false ? '' : series.path}
        fill="none" stroke={series.color || COLORS[index % COLORS.length]} strokeWidth="1.8" vectorEffect="non-scaling-stroke"/>)}
      {hover && <g><line x1={hover.screenX} y1={SVG.top} x2={hover.screenX} y2={SVG.top + innerHeight} stroke="#707a88" strokeDasharray="4 4"/>
        <circle cx={hover.screenX} cy={hover.screenY} r="4" fill="#fff" stroke="#2865b0" strokeWidth="2"/></g>}
      {brush && Math.abs(brush.to - brush.from) > 5 && <rect x={Math.min(brush.from, brush.to)} y={SVG.top}
        width={Math.abs(brush.to - brush.from)} height={innerHeight} fill="#3977c5" fillOpacity=".14"
        stroke="#3977c5" strokeDasharray="4 3"/>}
      <text x={SVG.left + innerWidth / 2} y={plotHeight - 5} textAnchor="middle">{built.xLabel}</text>
      <text x="14" y={SVG.top + innerHeight / 2} textAnchor="middle" transform={`rotate(-90 14 ${SVG.top + innerHeight / 2})`}>{built.yLabel}</text>
    </svg>
    {!showControls && mode === 'xy' && <div className="vh-plot-axes">
      <label>X 轴<select aria-label="XY X 轴变量" value={xVariable} onChange={event => setXVariable(event.target.value)}>
        {data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}
      </select></label>
      <span>Y 轴 {data.series.filter(series => series.variableId !== xVariable).map(series => series.name).join('、') || '—'}</span>
    </div>}
    {!showControls && mode === 'xyz' && <div className="vh-plot-axes">
      <label>X<select aria-label="XYZ X 轴变量" value={xVariable} onChange={event => setXVariable(event.target.value)}>
        {data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}
      </select></label>
      <label>Y<select aria-label="XYZ Y 轴变量" value={yVariable} onChange={event => setYVariable(event.target.value)}>
        {data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}
      </select></label>
      <label>Z<select aria-label="XYZ Z 轴变量" value={zVariable} onChange={event => setZVariable(event.target.value)}>
        {data.series.map(series => <option key={series.variableId} value={series.variableId}>{series.name}</option>)}
      </select></label>
    </div>}
    <div className="vh-plot-legend" aria-label="历史图例">{built.paths.map((series, index) => <button key={series.id}
      aria-pressed={visible[series.id] !== false} onClick={() => setVisible(current => ({ ...current, [series.id]: current[series.id] === false }))}>
      <i style={{ background: series.color || COLORS[index % COLORS.length] }}/><span>{series.name}</span>{series.unit && <small>({series.unit})</small>}
    </button>)}</div>
    {hover && <button className="vh-plot-point" onClick={() => onInspect?.(hover.point, hover.variableId)}
      title="查看此样本所属的完整记录">{built.paths.find(series => series.id === hover.variableId)?.name ?? hover.variableId} ·
      {hover.point.engineering ?? hover.point.raw ?? '无值'} · {hover.point.receiveNs} ns · {hover.point.source ?? ''} / {hover.point.channel ?? ''}
    </button>}
    {!built.paths.length && <p className="vh-plot-empty">当前范围没有可绘制的有效样本。</p>}
  </section>;
}

/** Rasterize the current chart for an offline DOCX report. */
export async function captureHistoryPlotPng(svg: SVGSVGElement, pixelRatio = 2, format: 'image/png' | 'image/jpeg' = 'image/png'): Promise<Uint8Array> {
  const width = Math.ceil(svg.clientWidth * Math.max(1, Math.min(pixelRatio, 3)));
  const height = Math.ceil(svg.clientHeight * Math.max(1, Math.min(pixelRatio, 3)));
  if (!width || !height) throw new Error('历史图尚未完成布局，无法添加到报告。');
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  const figure = svg.closest('.vh-plot');
  const legend = Array.from(figure?.querySelectorAll<HTMLButtonElement>('.vh-plot-legend button') ?? []);
  const textScale = Math.max(1, Math.min(pixelRatio, 3));
  const lineHeight = Math.round(24 * textScale);
  const colors = figure ? getComputedStyle(figure) : undefined;
  const foreground = colors?.color ?? '#202735';
  const surface = colors?.getPropertyValue('--vh-plot-bg').trim() || '#ffffff';
  for (const rect of clone.querySelectorAll('[fill^="var("]')) {
    rect.setAttribute('fill', surface);
  }
  for (const text of clone.querySelectorAll('text')) {
    text.setAttribute('fill', foreground);
    text.setAttribute('font-size', '11');
    text.setAttribute('font-family', 'Segoe UI, Microsoft YaHei, sans-serif');
  }
  const source = new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml;charset=utf-8' });
  const objectUrl = URL.createObjectURL(source);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height + legend.length * lineHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前浏览器无法生成历史图报告图片。');
    context.fillStyle = surface;
    context.fillRect(0, 0, width, canvas.height);
    context.drawImage(image, 0, 0, width, height);
    context.font = `${12 * textScale}px "Microsoft YaHei", sans-serif`;
    legend.forEach((entry, index) => {
      const y = height + index * lineHeight;
      const mark = entry.querySelector('i');
      context.fillStyle = mark ? getComputedStyle(mark).backgroundColor : foreground;
      context.fillRect(12 * textScale, y + 8 * textScale, 14 * textScale, 3 * textScale);
      context.fillStyle = foreground;
      context.fillText(entry.textContent?.trim() ?? '', 34 * textScale, y + 14 * textScale, width - 44 * textScale);
    });
    const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob =>
      blob ? resolve(blob) : reject(new Error('历史图图片生成失败。')), format));
    return new Uint8Array(await png.arrayBuffer());
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
