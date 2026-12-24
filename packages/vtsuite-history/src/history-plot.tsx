import { historyReading, historyStateText, historyTelemetryId } from './history-readings.js';
import { PlotCalloutContent, PlotPointCallout, PlotSampleLeader, formatCalloutValue, formatCompactCalloutText } from '../../vtsuite-telemetry-ui/src/plot-callout.js';
export { formatCalloutValue, formatCompactCalloutText } from '../../vtsuite-telemetry-ui/src/plot-callout.js';
import { isDecodedViewport } from './history-viewport.js';
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
const useIsomorphicLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect;
import { isolatedHistoryImage, nearestIsolatedIndex, type IsolatedHistoryPoints } from './history-isolated.js';
import { formatReceiveTime } from './controller.js';
import { panRange, plotReferenceKey, type PlotReferenceLabelPosition, type PlotReferenceLine, type PlotSettings, zoomRange } from '../../vtsuite-telemetry-ui/src/plot-model.js';
import type { Reference } from '../../vtsuite-telemetry-ui/src/controller.js';
import type { HistoryTrajectory } from './history-trajectory.js';
import { commandLanes, layoutCommandMarkers, visibleCommands, type HistoryCommandMarker } from './history-command-markers.js';

export type HistoryPlotType = 'time' | 'step' | 'xy' | 'xyz';
export type HistoryValueMode = 'raw' | 'engineering';

export function historyReferenceApplies(line: PlotReferenceLine, mode: HistoryPlotType): boolean {
  const timeMode = mode === 'time' || mode === 'step';
  if (line.timeNs !== undefined && !timeMode) return false;
  if (line.plotType && line.plotType !== mode
      && !(timeMode && (line.plotType === 'time' || line.plotType === 'step'))) return false;
  return mode === 'xyz' ? line.axis === 'x' || line.axis === 'y' || line.axis === 'z' : line.axis !== 'z';
}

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
  enumText?: string;
  quality?: string;
}

/** Native RPC uses the original VTM column names. The Host may pass this shape directly. */
export interface NativeHistoricalPlotPoint {
  receive_ns: string;
  time_ns?: string;
  raw_value?: string;
  engineering_value?: string;
  display_value?: string;
  enum_text?: string;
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
  trajectory?: HistoryTrajectory;
  points: Array<HistoricalPlotPoint | NativeHistoricalPlotPoint>;
  isolatedSamples?: IsolatedHistoryPoints;
  isolatedOnly?: boolean;
  inputPointCount?: number;
}
type NormalizedHistoricalPlotSeries = Omit<HistoricalPlotSeries, 'points'> & { points: HistoricalPlotPoint[] };

export interface HistoricalPlotData {
  series: HistoricalPlotSeries[];
  fromNs?: string;
  toNs?: string;
  generation?: number;
}

type LegendCurveDrag = { variableId: string; name: string; color: string; x: number; y: number };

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
  onHover?(point: HistoricalPlotPoint, variableId: string, signal: AbortSignal, mode?: HistoryValueMode): Promise<string | undefined>;
  onWindowChange?(fromNs: string, toNs: string): void;
  axes?: HistoricalPlotAxes;
  trajectories?: HistoryTrajectory[];
  axisOptions?: Array<{ variableId: string; name: string; unit?: string; isState?: boolean; reference?: Reference }>;
  onAxesChange?(axes: HistoricalPlotAxes): void;
  plotSettings?: PlotSettings;
  useSeriesValueModes?: boolean;
  useExplicitPlotSettings?: boolean;
  onPlotSettingsChange?(settings: PlotSettings): void;
  boxZoom?: boolean;
  onBoxZoomEnd?(): void;
  referenceLinked?: boolean;
  referenceTimeNs?: string;
  onReferenceTimeChange?(timeNs?: string): void;
  linkedReferencePreview?: PlotReferenceLine;
  onReferencePreview?(line?: PlotReferenceLine): void;
  cameraPan?: { x: number; y: number };
  onCameraPanChange?(pan: { x: number; y: number }): void;
  showStart?: boolean;
  showEnd?: boolean;
  fullFromNs?: string;
  fullToNs?: string;
  commandMarkers?: HistoryCommandMarker[];
  changeMarker?: { variableId: string; timeNs: string; beforeText: string; afterText: string };
  onClearChangeMarker?(): void;
  onOpenSettings?(tab?: 'curves' | 'axes'): void;
  onLocateCurve?(variableId: string): void;
  onFitAll?(): void;
  onCopyImage?(): void;
  onNotify?(message: string): void;
  onLegendCurveDrag?(phase: 'move' | 'drop' | 'cancel', drag: LegendCurveDrag): void;
}

interface XYPoint { x: number; y: number; source: HistoricalPlotPoint; breakBefore?: boolean }
type NumericRange = [number, number];
interface AxisRangeOverride { x?: NumericRange; left?: NumericRange; right?: NumericRange; y?: NumericRange; z?: NumericRange }
const HISTORY_BOX_HOLD_MS = 150;
const HISTORY_BOX_DRAG_PX = 8;
const HISTORY_CLICK_MAX_MS = 320;
const HISTORY_CALLOUT_HOVER_MS = 350;
type PlotBrush = { fromX: number; toX: number; fromY: number; toY: number };
type PlotPointer = { id: number; button: 0 | 1; target: SVGSVGElement; x: number; y: number; pressedAt: number; tool: boolean };

export function historyBoxGesture(moved: number, elapsed: number, tool = false) {
  // A deliberate drag should paint the brush even when released before the hold timer fires.
  return tool || moved >= HISTORY_BOX_DRAG_PX || elapsed >= HISTORY_BOX_HOLD_MS ? 'box' : 'pending';
}

export function isHistorySampleClick(moved: number, elapsed: number) {
  return moved < 5 && elapsed < HISTORY_CLICK_MAX_MS;
}

export function historyZoomBox(brush: PlotBrush, scaleX: number, scaleY: number, timeAxis?: { top: number; height: number }) {
  if (Math.abs(brush.toX - brush.fromX) * scaleX < 5) return;
  if (Math.abs(brush.toY - brush.fromY) * scaleY >= 5) return brush;
  if (timeAxis) return { ...brush, fromY: timeAxis.top, toY: timeAxis.top + timeAxis.height, timeOnly: true };
}

export function isHistoryBoxLargeEnough(brush: PlotBrush, scaleX = 1, scaleY = 1) {
  return !!historyZoomBox(brush, scaleX, scaleY);
}
interface XYZBasePoint { source: HistoricalPlotPoint; x: number; y: number; z: number }
interface XYZBaseTrack {
  seriesId: string; series: NormalizedHistoricalPlotSeries; isState: boolean;
  xId: string; yId: string; zId: string;
  points: Array<XYZBasePoint | null>;
}
interface XYZProjectionBase { tracks: XYZBaseTrack[]; xBounds: NumericRange; yBounds: NumericRange; zBounds: NumericRange }
interface ActivityBand { x: number; width: number; y: number; height: number; count: string; minimum: string; maximum: string; anchor: XYPoint }
interface XYZEndpointMarker { id: string; trajectoryId: string; kind: 'start' | 'end'; x: number; y: number; color: string }
interface SeriesPath { id: string; name: string; unit: string; color: string; path: string; isolatedPath: string; points: XYPoint[]; monotonicX?: boolean; activityBands: ActivityBand[]; isolatedSamples?: IsolatedHistoryPoints; isolatedOnly?: boolean; isState?: boolean; visible?: boolean; lineWidth?: number; linePattern?: PlotSettings['series'][number]['linePattern']; axis?: 'left'|'right'; xyzScreenX?: Float64Array; xyzScreenY?: Float64Array; xyzSourcePoints?: Array<XYZBasePoint | null>; xyzEndpointMarkers?: XYZEndpointMarker[] }
type PlotPoint2D = { x: number; y: number };

interface HistoryXYZLabelLayout { x: number; y: number; bounds: { x: number; y: number; width: number; height: number } }
interface HistoryXYZTickLayout {
  id: string; value: number; text: string; markStart: PlotPoint2D; markEnd: PlotPoint2D; label?: HistoryXYZLabelLayout;
}
interface HistoryXYZAxisLayout {
  id: 'x' | 'y' | 'z'; color: string; start: PlotPoint2D; end: PlotPoint2D;
  midpointOffset: PlotPoint2D;
  edgeIndex: number; drawAxis: boolean; title: string; titleLabel?: HistoryXYZLabelLayout; ticks: HistoryXYZTickLayout[];
}
interface PlotBuildResult {
  paths: SeriesPath[];
  insets?: ReturnType<typeof historyPlotInsets>;
  xyzGridFaces?: Array<{ id: string; points: PlotPoint2D[]; opacity: number }>;
  xyzGridLines?: Array<{ id: string; start: PlotPoint2D; end: PlotPoint2D }>;
  xyzFrameLines?: Array<{ id: string; start: PlotPoint2D; end: PlotPoint2D; rearEdge: boolean }>;
  axes: HistoryXYZAxisLayout[];
  referencePaths: Array<{ id: string; label: string; path: string }>;
  xBounds: [number, number];
  yBounds: [number, number];
  rightBounds?: [number, number];
  zBounds?: [number, number];
  showRightAxis?: boolean;
  xLabel: string;
  yLabel: string;
  timeAxis: boolean;
  timeOrigin?: bigint;
}

function historyXYZReferencePaths(lines: PlotReferenceLine[] | undefined,
  ranges: [NumericRange, NumericRange, NumericRange], project: (x: number, y: number, z: number) => PlotPoint2D) {
  return lines?.flatMap(line => {
    if (!historyReferenceApplies(line, 'xyz') || !Number.isFinite(line.value)) return [];
    const coordinate = line.axis === 'x' ? 0 : line.axis === 'y' ? 1 : 2;
    const [minimum, maximum] = ranges[coordinate]!;
    if (line.value < minimum || line.value > maximum) return [];
    const u = (coordinate + 1) % 3, v = (coordinate + 2) % 3;
    const projected = ([[0, 0], [1, 0], [1, 1], [0, 1]] as const).map(([a, b]) => {
      const point: [number, number, number] = [line.value, line.value, line.value];
      point[u] = ranges[u]![a];
      point[v] = ranges[v]![b];
      return project(...point);
    });
    return [{ id: line.id, label: line.label,
      path: projected.map((point, index) => `${index ? 'L' : 'M'}${point.x},${point.y}`).join('') + 'Z' }];
  }) ?? [];
}

const COLORS = ['#0070c0', '#ed7d31', '#70ad47', '#a55eea', '#009999', '#c0504d'];
const INVALID_QUALITY = new Set(['INVALID', 'NO_DATA', 'MISSING', 'GAP', 'ERROR', 'UNKNOWN', 'PARSEERROR', '0', '3']);
const BASE_SVG = { left: 58, top: 18, right: 18, bottom: 28 };
// QFontMetricsF height on the pinned Windows Qt reference for 11pt Microsoft YaHei UI.
const VTM_XYZ_LINE_HEIGHT = 19.046875;

function tickWidth(range: NumericRange) {
  return Math.max(0, ...niceTicks(range, 5).map(value => tickTextWidth(labelTick(value))));
}

export function historyPlotInsets(mode: HistoryPlotType, plotWidth: number, _plotHeight?: number,
  xy?: { leftRange: NumericRange; rightRange?: NumericRange; rightTitle?: boolean }) {
  if (mode === 'xyz') {
    const padding = Math.max(4, VTM_XYZ_LINE_HEIGHT * .22);
    const side = VTM_XYZ_LINE_HEIGHT + padding;
    return { left: side, top: side, right: side, bottom: side };
  }
  if (mode !== 'xy') return BASE_SVG;
  const left = Math.max(50, Math.ceil(tickWidth(xy?.leftRange ?? [0, 1]) + 37));
  const right = xy?.rightRange ? Math.max(30, Math.ceil(tickWidth(xy.rightRange) + (xy.rightTitle ? 34 : 13))) : 18;
  const fit = Math.min(1, Math.max(0, plotWidth - 60) / (left + right));
  return { left: left * fit, top: BASE_SVG.top, right: right * fit, bottom: 56 };
}

export interface HistoryXYZCamera { yaw: number; pitch: number; zoom: number }
export interface HistoryXYZProjection {
  project(x: number, y: number, z: number): { x: number; y: number };
  margin: number;
  pixels: number;
  bounds: { left: number; right: number; top: number; bottom: number };
  center: [number, number, number];
  rear: [number, number, number];
  front: [number, number, number];
}

/** Orthographic VTM projection and cube framing using raw axis ranges and values. */
export function createHistoryXYZProjection(width: number, height: number, camera: HistoryXYZCamera,
  pan = { x: 0, y: 0 }, ranges: [NumericRange, NumericRange, NumericRange] = [[-.5, .5], [-.5, .5], [-.5, .5]],
  origin = { x: 0, y: 0 }): HistoryXYZProjection {
  const plotWidth = Math.max(1, width), plotHeight = Math.max(1, height);
  const cosAz = Math.cos(camera.yaw), sinAz = Math.sin(camera.yaw);
  const cosEl = Math.cos(camera.pitch), sinEl = Math.sin(camera.pitch);
  const centers = ranges.map(([minimum, maximum]) => (minimum + maximum) * .5) as [number, number, number];
  const scales = ranges.map(([minimum, maximum]) => 2 / (maximum - minimum)) as [number, number, number];
  const unscaled = (x: number, y: number, z: number) => ({
    x: cosAz * x - sinAz * y,
    y: sinEl * sinAz * x + sinEl * cosAz * y - cosEl * z,
  });
  const projectUnscaled = (coordinates: [number, number, number]) => {
    const [x, y, z] = coordinates.map((value, index) => (value - centers[index]!) * scales[index]!);
    return unscaled(x!, y!, z!);
  };
  const corners = Array.from({ length: 8 }, (_, corner) => projectUnscaled([
    ranges[0][(corner >> 0) & 1]!, ranges[1][(corner >> 1) & 1]!, ranges[2][(corner >> 2) & 1]!,
  ]));
  const left = Math.min(...corners.map(point => point.x)), right = Math.max(...corners.map(point => point.x));
  const top = Math.min(...corners.map(point => point.y)), bottom = Math.max(...corners.map(point => point.y));
  const margin = Math.min(44, Math.max(7, Math.min(plotWidth, plotHeight) * .12));
  const fitWidth = Math.max(1, plotWidth - 2 * margin), fitHeight = Math.max(1, plotHeight - 2 * margin);
  const pixels = Math.min(fitWidth / Math.max(1e-12, right - left),
    fitHeight / Math.max(1e-12, bottom - top)) * camera.zoom;
  const originX = origin.x + plotWidth * .5 - (left + right) * .5 * pixels + pan.x * plotWidth;
  const originY = origin.y + plotHeight * .5 - (top + bottom) * .5 * pixels + pan.y * plotHeight;
  const depth = [cosEl * sinAz, cosEl * cosAz, sinEl];
  const rear = depth.map((component, axis) => ranges[axis]![component >= -1e-12 ? 0 : 1]) as [number, number, number];
  const front = rear.map((value, axis) => value === ranges[axis]![0] ? ranges[axis]![1] : ranges[axis]![0]) as [number, number, number];
  return { margin, pixels, bounds: { left, right, top, bottom }, center: centers, rear, front,
    project(x, y, z) {
      const point = projectUnscaled([x, y, z]);
      return { x: originX + point.x * pixels, y: originY + point.y * pixels };
    } };
}

function historyXYZCubeLines(projection: HistoryXYZProjection,
  project: (x: number, y: number, z: number) => { x: number; y: number },
  ranges: [NumericRange, NumericRange, NumericRange]) {
  const gridTicks = ranges.map(range => historyXYZTickValues(range));
  const gridFaces: NonNullable<PlotBuildResult['xyzGridFaces']> = [];
  const gridLines: NonNullable<PlotBuildResult['xyzGridLines']> = [];
  const frameLines: NonNullable<PlotBuildResult['xyzFrameLines']> = [];
  for (let axis = 0; axis < 3; ++axis) for (let position = 0; position < 4; ++position) {
    const start = [...projection.rear] as [number, number, number];
    if (position & 1) start[(axis + 1) % 3] = projection.front[(axis + 1) % 3]!;
    if (position & 2) start[(axis + 2) % 3] = projection.front[(axis + 2) % 3]!;
    const end = [...start] as [number, number, number];
    end[axis] = projection.front[axis]!;
    frameLines.push({ id: `frame-${axis}-${position}`, start: project(...start), end: project(...end), rearEdge: position === 0 });
  }
  for (let plane = 0; plane < 3; ++plane) {
    const u = (plane + 1) % 3, v = (plane + 2) % 3;
    const a = [...projection.rear] as [number, number, number];
    const b = [...projection.rear] as [number, number, number];
    const c = [...projection.rear] as [number, number, number];
    a[u] = c[u] = projection.front[u]!;
    b[v] = c[v] = projection.front[v]!;
    gridFaces.push({ id: `face-${plane}`, points: [
      project(...projection.rear), project(...a), project(...c), project(...b),
    ], opacity: (9 + plane * 3) / 255 });
    for (const axis of [u, v]) {
      const other = 3 - plane - axis;
      for (let index = 0; index < gridTicks[axis]!.length; ++index) {
        const start = [...projection.rear] as [number, number, number];
        const end = [...projection.rear] as [number, number, number];
        start[axis] = end[axis] = gridTicks[axis]![index]!;
        end[other] = projection.front[other]!;
        gridLines.push({ id: `grid-${plane}-${axis}-${index}`, start: project(...start), end: project(...end) });
      }
    }
  }
  return { gridFaces, gridLines, frameLines };
}

function historyXYZBoundarySources(points: HistoricalPlotPoint[]) {
  if (points.length < 2) return {};
  let firstRunEnd = points.findIndex((point, index) => index > 0 && point.breakBefore);
  if (firstRunEnd < 0) firstRunEnd = points.length;
  let lastRunStart = 0;
  for (let index = points.length - 1; index > 0; --index) {
    if (points[index]!.breakBefore) { lastRunStart = index; break; }
  }
  const first = points[0]!, last = points[points.length - 1]!;
  return {
    ...(firstRunEnd > 1 && validPoint(first) && first.axisValues?.z ? { start: first } : {}),
    ...(points.length - lastRunStart > 1 && validPoint(last) && last.axisValues?.z ? { end: last } : {}),
  };
}

let xyzAxisMeasureContext: CanvasRenderingContext2D | null | undefined;
function historyXYZTextMetrics() {
  if (xyzAxisMeasureContext === undefined && typeof document !== 'undefined') {
    xyzAxisMeasureContext = document.createElement('canvas').getContext('2d');
    if (xyzAxisMeasureContext) xyzAxisMeasureContext.font = '15px "Microsoft YaHei UI", "Segoe UI", sans-serif';
  }
  const context = xyzAxisMeasureContext;
  const fallback = (text: string) => Array.from(text).length * 8;
  const font = context?.measureText('Mg');
  return {
    measureText: context ? (text: string) => Math.round(context.measureText(text).width) : fallback,
    lineHeight: Math.round((font?.fontBoundingBoxAscent ?? 14) + (font?.fontBoundingBoxDescent ?? 4)),
  };
}

interface HistoryXYZAxisSource { id: string; mode: HistoryValueMode }
function historyXYZAxisTitles(axes: [HistoryXYZAxisSource[], HistoryXYZAxisSource[], HistoryXYZAxisSource[]],
  overrides: [string | undefined, string | undefined, string | undefined],
  availableAxes: Array<{ variableId: string; name: string; unit?: string }>): [string, string, string] {
  const letters = ['X', 'Y', 'Z'];
  const metadata = new Map(availableAxes.map(axis => [axis.variableId, axis]));
  return axes.map((sources, index) => {
    const names = [...new Set(sources.map(({ id, mode }) => {
      const option = metadata.get(id), name = option?.name ?? id;
      return option?.unit && mode !== 'raw' ? `${name} (${option.unit})` : name;
    }))];
    const suffix = overrides[index] || names.join(' / ');
    return `${letters[index]}${suffix ? ` · ${suffix}` : ''}`;
  }) as [string, string, string];
}

export function layoutHistoryXYZAxes(projection: HistoryXYZProjection,
  project: (x: number, y: number, z: number) => PlotPoint2D,
  ranges: [NumericRange, NumericRange, NumericRange],
  titles: [string, string, string],
  cell: { width: number; height: number; left?: number; top?: number },
  metrics: { measureText(text: string): number; lineHeight: number },
  previousAxes?: readonly HistoryXYZAxisLayout[]): HistoryXYZAxisLayout[] {
  const axisIds = ['x', 'y', 'z'] as const;
  const axisColors = ['var(--vh-xyz-axis-x, #96352a)', 'var(--vh-xyz-axis-y, #176445)', 'var(--vh-xyz-axis-z, #195c9c)'];
  const cellLeft = cell.left ?? 0, cellTop = cell.top ?? 0;
  const cellRight = cellLeft + cell.width, cellBottom = cellTop + cell.height;
  const textBounds: Array<{ x: number; y: number; width: number; height: number }> = [];
  const labelAt = (position: PlotPoint2D, text: string): HistoryXYZLabelLayout | undefined => {
    const width = Math.min(cell.width, Math.max(1, metrics.measureText(text)));
    // Qt's single-line text rectangle includes one more pixel than the layout advance.
    const height = Math.min(cell.height, metrics.lineHeight + 1);
    let x = position.x - width / 2, y = position.y - height / 2;
    if (x < cellLeft) x = cellLeft;
    if (x + width > cellRight) x = cellRight - width;
    if (y < cellTop) y = cellTop;
    if (y + height > cellBottom) y = cellBottom - height;
    const bounds = { x, y, width, height };
    const padded = { x: x - 2, y: y - 1, width: width + 4, height: height + 2 };
    if (textBounds.some(taken => padded.x < taken.x + taken.width && padded.x + padded.width > taken.x
      && padded.y < taken.y + taken.height && padded.y + padded.height > taken.y)) return undefined;
    textBounds.push(padded);
    return { x: x + width / 2, y: y + height / 2, bounds };
  };
  const elide = (text: string, maxWidth: number) => {
    if (metrics.measureText(text) <= maxWidth) return text;
    const chars = Array.from(text);
    let low = 0, high = chars.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (metrics.measureText(`${chars.slice(0, middle).join('')}…`) <= maxWidth) low = middle;
      else high = middle - 1;
    }
    return low ? `${chars.slice(0, low).join('')}…` : '…';
  };
  const edges = (axis: number, position: number) => {
    const start = [...projection.rear] as [number, number, number];
    if (position & 1) start[(axis + 1) % 3] = projection.front[(axis + 1) % 3]!;
    if (position & 2) start[(axis + 2) % 3] = projection.front[(axis + 2) % 3]!;
    const end = [...start] as [number, number, number];
    end[axis] = projection.front[axis]!;
    return { start, end };
  };
  const center = project(...projection.center);
  return axisIds.map((axisId, axis) => {
    const candidates = [0, 1, 2, 3].map(edgeIndex => {
      const candidate = edges(axis, edgeIndex);
      const middle: [number, number, number] = [...candidate.start];
      middle[axis] = (candidate.start[axis]! + candidate.end[axis]!) / 2;
      const screen = project(...middle), dx = screen.x - center.x, dy = screen.y - center.y;
      return { ...candidate, edgeIndex, midpointOffset: { x: dx, y: dy }, distanceSquared: dx * dx + dy * dy };
    });
    let chosen = candidates.reduce((a, b) => b.distanceSquared > a.distanceSquared ? b : a);
    const previous = previousAxes?.[axis]?.midpointOffset;
    if (previous) {
      // Opposite cube edges are equidistant in orthographic projection. During
      // rotation, keep the same screen side through roundoff and near-edge-on
      // views. Edge indices alone change meaning when the rear corner changes.
      const radius = Math.sqrt(chosen.distanceSquared);
      const movement = ({ midpointOffset }: typeof chosen) =>
        Math.hypot(midpointOffset.x - previous.x, midpointOffset.y - previous.y);
      for (const candidate of candidates) {
        if (radius - Math.sqrt(candidate.distanceSquared) <= 1 && movement(candidate) < movement(chosen))
          chosen = candidate;
      }
    }
    const start = project(...chosen.start), end = project(...chosen.end);
    const dx = end.x - start.x, dy = end.y - start.y, length = Math.hypot(dx, dy);
    let outward = length > 0 ? { x: dy / length, y: -dx / length } : { x: 0, y: -1 };
    const midpoint = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    if (outward.x * (midpoint.x - center.x) + outward.y * (midpoint.y - center.y) < 0)
      outward = { x: -outward.x, y: -outward.y };

    const title = elide(titles[axis]!, cell.width * .7);
    let titleLabel: HistoryXYZLabelLayout | undefined;
    const ticks: HistoryXYZTickLayout[] = [];
    if (length < 13) {
      const titleY = Math.max(cellTop, metrics.lineHeight) + axis * metrics.lineHeight;
      titleLabel = labelAt({ x: cellLeft + metrics.measureText(title) / 2, y: titleY }, title);
    } else {
      const titleWidth = metrics.measureText(title);
      titleLabel = labelAt({ x: midpoint.x + outward.x * (metrics.lineHeight * 1.65
        + Math.abs(outward.x) * titleWidth * .5),
      y: midpoint.y + outward.y * (metrics.lineHeight * 1.65 + Math.abs(outward.x) * titleWidth * .5) }, title);
      const values = historyXYZTickValues(ranges[axis]!);
      const labels = formatHistoryXYZAxisNumbers(values, ranges[axis]![0], ranges[axis]![1]);
      for (let index = 0; index < values.length; ++index) {
        const coordinate = [...chosen.start] as [number, number, number];
        coordinate[axis] = values[index]!;
        const position = project(...coordinate), text = labels[index]!;
        const padding = Math.abs(outward.x) * metrics.measureText(text) * .5;
        const label = labelAt({ x: position.x + outward.x * (metrics.lineHeight * .72 + padding),
          y: position.y + outward.y * (metrics.lineHeight * .72 + padding) }, text);
        ticks.push({ id: `${axisId}-${index}`, value: values[index]!, text,
          markStart: position,
          markEnd: { x: position.x + outward.x * 4, y: position.y + outward.y * 4 },
          ...(label ? { label } : {}) });
      }
    }
    return { id: axisId, color: axisColors[axis]!, start, end, edgeIndex: chosen.edgeIndex,
      midpointOffset: chosen.midpointOffset, drawAxis: length >= 13,
      title, ...(titleLabel ? { titleLabel } : {}), ticks };
  });
}
function readNs(value: string | undefined) { return value && /^-?\d+$/.test(value) ? BigInt(value) : undefined; }

export function pairedWheelFactor(event: { deltaY: number; deltaMode: number; wheelDeltaY?: number }) {
  // Chromium exposes the Windows wheel angle in units of 120 per notch.
  // With only pixel deltas, use the VTM canvas's 40-pixel continuous step.
  const steps = event.wheelDeltaY ? event.wheelDeltaY / 120
    : -event.deltaY / (event.deltaMode === 0 ? 40 : event.deltaMode === 1 ? 3 : 1);
  return Math.pow(1.2, steps);
}

export function initialHistoryPlotCamera(plotSettings?: PlotSettings) {
  return plotSettings ? {
    yaw: plotSettings.view3d.azimuth * Math.PI / 180,
    pitch: plotSettings.view3d.elevation * Math.PI / 180,
    zoom: plotSettings.view3d.zoom,
  } : { yaw: Math.PI / 4, pitch: 28 * Math.PI / 180, zoom: 1 };
}

function historyRemainder(value: number, divisor: number) {
  const quotient = value / divisor, lower = Math.floor(quotient), fraction = quotient - lower;
  const nearest = fraction < .5 ? lower : fraction > .5 ? lower + 1 : lower % 2 === 0 ? lower : lower + 1;
  return value - nearest * divisor;
}

export function rotateHistoryPlotView3D(azimuth: number, elevation: number, deltaX: number, deltaY: number) {
  return { azimuth: historyRemainder(azimuth + deltaX * .5, 360),
    elevation: Math.max(-90, Math.min(90, elevation - deltaY * .5)) };
}

function sameCamera(left: { yaw: number; pitch: number; zoom: number },
                    right: { yaw: number; pitch: number; zoom: number }) {
  return Math.abs(left.yaw - right.yaw) < 1e-10
    && Math.abs(left.pitch - right.pitch) < 1e-10
    && Math.abs(left.zoom - right.zoom) < 1e-10;
}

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
  return numberValue(mode === 'raw' ? value.raw : value.engineering) ?? numberValue(String(value.value));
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
    ...(point.enumText || point.enum_text || point.stateText || point.state_text
      ? { enumText: String(point.enumText || point.enum_text || point.stateText || point.state_text) } : {}),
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

function configuredBounds(axis: PlotSettings['axes'][keyof PlotSettings['axes']] | undefined,
  values: number[], fallback: [number, number]): [number, number] {
  if (axis && !axis.automatic && Number.isFinite(axis.min) && Number.isFinite(axis.max) && axis.min! < axis.max!)
    return [axis.min!, axis.max!];
  if (!values.length) return fallback;
  let minimum = Infinity, maximum = -Infinity;
  for (const value of values) {
    if (Number.isFinite(value)) { minimum = Math.min(minimum, value); maximum = Math.max(maximum, value); }
  }
  if (!Number.isFinite(minimum)) return fallback;
  const margin = minimum === maximum ? Math.max(.5, Math.abs(minimum) * Number.EPSILON * 4) : (maximum - minimum) * .05;
  return [Number.isFinite(minimum - margin) ? minimum - margin : minimum,
    Number.isFinite(maximum + margin) ? maximum + margin : maximum];
}

export function historyXYZBounds(axis: PlotSettings['axes'][keyof PlotSettings['axes']] | undefined,
  values: number[], fallback: NumericRange = [0, 1]): NumericRange {
  if (axis && !axis.automatic && Number.isFinite(axis.min) && Number.isFinite(axis.max) && axis.min! < axis.max!)
    return [axis.min!, axis.max!];
  let minimum = Infinity, maximum = -Infinity;
  for (const value of values) if (Number.isFinite(value)) {
    minimum = Math.min(minimum, value); maximum = Math.max(maximum, value);
  }
  if (!Number.isFinite(minimum)) return fallback;
  const margin = minimum === maximum ? Math.max(.5, Math.abs(minimum) * Number.EPSILON * 4)
    : (maximum - minimum) * .05;
  const lower = minimum - margin, upper = maximum + margin;
  return [Number.isFinite(lower) ? lower : minimum, Number.isFinite(upper) ? upper : maximum];
}

function dashForPattern(pattern: PlotSettings['series'][number]['linePattern'] | undefined) {
  return pattern === 'dash' ? '8 4' : pattern === 'dash-dot' ? '7 3 1 3' : pattern === 'dot' ? '2 3' : undefined;
}

function scale(value: number, range: [number, number], start: number, end: number, invert = false) {
  const position = Math.min(1, Math.max(0, (value - range[0]) / (range[1] - range[0] || 1)));
  return invert ? end - position * (end - start) : start + position * (end - start);
}

export function rangeFromPixelBox(range: NumericRange, from: number, to: number,
  plotStart: number, plotSize: number, reverse = false): NumericRange {
  if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(plotStart)
      || !Number.isFinite(plotSize) || plotSize <= 0 || range[0] >= range[1]) return [...range];
  const ratio = (pixel: number) => Math.min(1, Math.max(0, (pixel - plotStart) / plotSize));
  const first = reverse ? 1 - ratio(from) : ratio(from), second = reverse ? 1 - ratio(to) : ratio(to);
  const minimum = Math.min(first, second), maximum = Math.max(first, second), span = range[1] - range[0];
  return [range[0] + minimum * span, range[0] + maximum * span];
}

export const PLOT_HOVER_MAX_DISTANCE_PX = 16;

export function isWithinHoverRadius(dxCss: number, dyCss: number, maxDistancePx = PLOT_HOVER_MAX_DISTANCE_PX): boolean {
  return Math.hypot(dxCss, dyCss) <= maxDistancePx;
}

export interface TimeSeriesScreenPoint<T = HistoricalPlotPoint> { x: number; y: number; source: T }

/** Use rendered samples while dragging, preserving gaps and state holds. */
export function historyReferenceSample<T extends { x: number; breakBefore?: boolean }>(
  points: readonly T[], x: number, monotonic: boolean, holdPrevious: boolean,
): T | undefined {
  const edgeTolerance = 8;
  if (!monotonic) {
    let best: T | undefined;
    for (const point of points) {
      if (Math.abs(point.x - x) <= edgeTolerance && (!best || Math.abs(point.x - x) < Math.abs(best.x - x))) best = point;
    }
    return best;
  }
  let low = 0, high = points.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (points[middle]!.x < x) low = middle + 1;
    else high = middle;
  }
  const before = points[low - 1], after = points[low];
  if (after?.x === x) return after;
  if (!before || !after) {
    const edge = before ?? after;
    return edge && Math.abs(edge.x - x) <= edgeTolerance ? edge : undefined;
  }
  if (after.breakBefore) return undefined;
  return holdPrevious || x - before.x <= after.x - x ? before : after;
}

export function findNearestTimeSeriesPoint<T>(
  points: ReadonlyArray<TimeSeriesScreenPoint<T>>,
  cursorX: number,
  cursorY: number,
  scaleX: number,
  scaleY: number,
  options: { monotonicX?: boolean; maxDistancePx?: number } = {},
): { point: TimeSeriesScreenPoint<T>; distance: number } | undefined {
  if (!points.length) return undefined;
  const maxDistancePx = options.maxDistancePx ?? PLOT_HOVER_MAX_DISTANCE_PX;
  let best: { point: TimeSeriesScreenPoint<T>; distance: number } | undefined;
  const evaluate = (point: TimeSeriesScreenPoint<T>) => {
    const dxCss = (point.x - cursorX) * scaleX;
    const dyCss = (point.y - cursorY) * scaleY;
    if (!isWithinHoverRadius(dxCss, dyCss, maxDistancePx)) return;
    const distance = Math.hypot(dxCss, dyCss);
    if (!best || distance < best.distance) best = { point, distance };
  };
  if (options.monotonicX !== false) {
    const maxDxSvg = maxDistancePx / Math.max(scaleX, 1e-6);
    let low = 0, high = points.length;
    while (low < high) {
      const middle = low + ((high - low) >> 1);
      if (points[middle]!.x < cursorX) low = middle + 1;
      else high = middle;
    }
    for (let index = low - 1; index >= 0; --index) {
      const point = points[index]!;
      if (cursorX - point.x > maxDxSvg) break;
      evaluate(point);
    }
    for (let index = low; index < points.length; ++index) {
      const point = points[index]!;
      if (point.x - cursorX > maxDxSvg) break;
      evaluate(point);
    }
    return best;
  }
  for (let index = 0; index < points.length; ++index) evaluate(points[index]!);
  return best;
}

// Keep room for the telemetry identifier even when a long CJK name needs eliding.
function referenceHeading(name: string, id: string | undefined, width: number) {
  const fit = (text: string, available: number) => {
    let used = 0, prefix = '';
    for (const character of text) {
      used += character.codePointAt(0)! > 255 ? 14 : 8;
      if (used > available) return prefix + '…';
      if (used <= available - 14) prefix += character;
    }
    return text;
  };
  const suffix = id && id !== name ? ' (' + fit(id, width - 56) + ')' : '';
  return fit(name, width - tickTextWidth(suffix)) + suffix;
}

function sampleKey(point: HistoricalPlotPoint) {
  const identity = point.sampleIdentity;
  return JSON.stringify([identity?.recordingId ?? point.session ?? '', identity?.source ?? point.source ?? '',
    identity?.channel ?? point.channel ?? '', identity?.sequence ?? point.sequence ?? '',
    identity?.logicalFrame ?? point.frame ?? '', identity?.observationOrdinal ?? '',
    identity?.timeNs ?? point.receiveNs, identity?.segment ?? point.timeSegment ?? '', identity?.clockDomain ?? '']);
}

function pathFor(points: Array<XYPoint | null>, stepped = false, compact = false) {
  let path = '', prior: XYPoint | undefined;
  for (const point of points) {
    if (!point) {
      prior = undefined;
      continue;
    }
    // Limit only SVG text precision, keeping original point coordinates for hit testing.
    const x = compact ? Math.round(point.x * 100) / 100 : point.x;
    const y = compact ? Math.round(point.y * 100) / 100 : point.y;
    if (!prior) path += `M${x},${y}`;
    else if (stepped) path += `H${x}V${y}`;
    else path += `L${x},${y}`;
    prior = point;
  }
  return path;
}

function isolatedMarkerPath(points: XYPoint[], radius = 2.4) {
  const diameter = radius * 2;
  const markerArc = `a${radius},${radius} 0 1,0 ${diameter},0a${radius},${radius} 0 1,0 ${-diameter},0`;
  return points.map(point => `M${point.x - radius},${point.y}${markerArc}`).join('');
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

export interface HistoryXYZAxisNumberFormat { divisor: number; suffix: string }
export function historyXYZAxisNumberFormat(minimum: number, maximum: number): HistoryXYZAxisNumberFormat {
  const magnitude = Math.max(Math.abs(minimum), Math.abs(maximum));
  if (magnitude >= 1e8) return { divisor: 1e8, suffix: '亿' };
  if (magnitude >= 1e4) return { divisor: 1e4, suffix: '万' };
  return { divisor: 1, suffix: '' };
}

function expandedDecimal(value: number) {
  const text = value.toString();
  const exponentIndex = text.search(/[eE]/);
  if (exponentIndex < 0) return text;
  const exponent = Number(text.slice(exponentIndex + 1));
  let mantissa = text.slice(0, exponentIndex);
  const negative = mantissa.startsWith('-');
  if (negative || mantissa.startsWith('+')) mantissa = mantissa.slice(1);
  const pointIndex = mantissa.indexOf('.');
  const decimalPosition = (pointIndex < 0 ? mantissa.length : pointIndex) + exponent;
  const digits = mantissa.replace('.', '');
  let result = decimalPosition <= 0 ? `0.${'0'.repeat(-decimalPosition)}${digits}`
    : decimalPosition >= digits.length ? `${digits}${'0'.repeat(decimalPosition - digits.length)}`
      : `${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
  if (result.includes('.')) result = result.replace(/0+$/, '').replace(/\.$/, '');
  return negative ? `-${result}` : result;
}

function conciseXYZNumber(value: number, precision: number) {
  const text = value.toPrecision(precision);
  const exponentIndex = text.search(/[eE]/);
  if (exponentIndex < 0) return Number(text).toString();
  const mantissa = Number(text.slice(0, exponentIndex)).toString();
  const exponent = Number(text.slice(exponentIndex + 1));
  return `${mantissa}e${exponent >= 0 ? '+' : '-'}${String(Math.abs(exponent)).padStart(2, '0')}`;
}

/** VTM axis-wide 万/亿 scaling and unique six-tick precision selection. */
export function formatHistoryXYZAxisNumbers(values: number[], minimum: number, maximum: number): string[] {
  const format = historyXYZAxisNumberFormat(minimum, maximum);
  for (let precision = 5; precision <= 12; ++precision) {
    const labels = values.map(value => {
      if (!Number.isFinite(value)) return '';
      if (value === 0) return '0';
      const scaled = value / format.divisor;
      return scaled === 0 ? expandedDecimal(value) : `${conciseXYZNumber(scaled, precision)}${format.suffix}`;
    });
    if (new Set(labels).size === values.length || precision === 12) return labels;
  }
  return [];
}

export function historyXYZTickValues(range: NumericRange, count = 6): number[] {
  const span = range[1] - range[0];
  if (!(span > 0) || !Number.isFinite(span)) return [];
  const desired = span / Math.max(1, count - 1);
  const power = 10 ** Math.floor(Math.log10(desired));
  if (!(power > 0) || !Number.isFinite(power)) return [];
  let step = 10 * power;
  for (const multiplier of [1, 2, 2.5, 5]) {
    const candidate = multiplier * power;
    if (candidate >= desired * (1 - 1e-12)) { step = candidate; break; }
  }
  const values: number[] = [];
  const first = Math.ceil(range[0] / step) * step;
  for (let index = 0; index < 12; ++index) {
    let value = first + index * step;
    if (value > range[1] + step * 1e-12) break;
    if (value < range[0] - step * 1e-12) continue;
    if (Math.abs(value) < step * 1e-12) value = 0;
    values.push(value);
  }
  return values.length ? values : [(range[0] + range[1]) / 2];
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
  const last = toNs === undefined ? ticks : toNs - 1n;
  const date = new Date(Number((ticks > last ? last : ticks) / 1_000_000n));
  if (!Number.isFinite(date.getTime())) return `${Number(seconds.toPrecision(4))} s`;
  const pad = (value: number) => String(value).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  if (toNs === undefined) return time;
  const start = new Date(Number(fromNs / 1_000_000n)), end = new Date(Number(last / 1_000_000n));
  if (start.toDateString() !== end.toDateString()) {
    const year = start.getFullYear() === end.getFullYear() ? '' : date.getFullYear() + '-';
    return `${year}${pad(date.getMonth()+1)}-${pad(date.getDate())} ${time}`;
  }
  return last - fromNs < 10_000_000_000n ? time + '.' + String(date.getMilliseconds()).padStart(3, '0') : time;
}

let tickMeasure: CanvasRenderingContext2D | null | undefined;
function tickTextWidth(text: string) {
  if (tickMeasure === undefined && typeof document !== 'undefined') {
    tickMeasure = document.createElement('canvas').getContext('2d');
    if (tickMeasure) tickMeasure.font = '16px "Microsoft YaHei UI", "Segoe UI", sans-serif';
  }
  return tickMeasure?.measureText(text).width
    ?? Array.from(text).reduce((width, character) => width + ((character.codePointAt(0) ?? 0) > 255 ? 16 : 8), 0);
}
function fitPlotText(text: string, width: number) {
  if (tickTextWidth(text) <= width) return text;
  const chars = Array.from(text);
  let end = 0, upper = chars.length;
  while (end + 1 < upper) {
    const middle = Math.floor((end + upper) / 2);
    if (tickTextWidth(chars.slice(0, middle).join('') + '…') <= width) end = middle;
    else upper = middle;
  }
  return chars.slice(0, end).join('') + '…';
}

function horizontalTicks(range: [number, number], width: number, label: (value: number) => string) {
  for (let count = 5; count >= 2; count--) {
    const ticks = Array.from({ length: count }, (_, i) => {
      const ratio = i / (count - 1);
      const value = range[0] * (1 - ratio) + range[1] * ratio;
      const text = label(value);
      const labelWidth = tickTextWidth(text);
      const left = ratio * width - (i === 0 ? 0 : i === count - 1 ? labelWidth : labelWidth / 2);
      return { value, text, left, right: left + labelWidth };
    });
    if (ticks.every((tick, index) => !index || ticks[index - 1]!.right + 8 <= tick.left)) return ticks;
    if (count === 2) return [{ ...ticks[0]!, text: fitPlotText(ticks[0]!.text, width) }];
  }
  return [];
}

type PlotPointHit = { point: HistoricalPlotPoint; variableId: string; screenX: number; screenY: number; key: string; xyzIndex?: number };
type LegendPosition = { left: number; top: number };
type LegendSize = { width: number; height: number };
type ReferenceLabelDragPosition = { lineId: string; seriesId: string; position: PlotReferenceLabelPosition };
const PLOT_ITEM_DRAG_THRESHOLD = 4;
const REFERENCE_LABEL_HEIGHT = 56;
const REFERENCE_LABEL_STEP = REFERENCE_LABEL_HEIGHT + 3;

function fitLegendPosition(position: LegendPosition, box: LegendSize, surface: LegendSize): LegendPosition {
  return {
    left: Math.max(0, Math.min(position.left, surface.width - box.width)),
    top: Math.max(0, Math.min(position.top, surface.height - box.height)),
  };
}

const CommandBand = React.memo(function CommandBand({labels,top,height,offset}: {
  labels: ReturnType<typeof layoutCommandMarkers>; top: number; height: number; offset: number;
}) {
  if (!labels.length) return null;
  const caption = (index: number, timeNs: string, name: string) =>
    '#' + index + '  ' + formatReceiveTime(timeNs) + '  ' + name;
  return <g className="vh-command-band" aria-label="发令记录">
    {labels.map(({commands,left,width,lane}) => {
      const first = commands[0]!, last = commands.at(-1)!;
      const y = offset + lane * 22 + 3;
      const anchor = Math.min(left+width-6, Math.max(left+6, (first.x+last.x)/2));
      const path = commands.map(({x}) => 'M'+x+' '+(top-7)+'v7').join('');
      const guides = commands.map(({x}) => 'M'+x+' '+top+'v'+height).join('');
      return <g key={first.index} pointerEvents="none">
        <path d={guides} fill="none" stroke="currentColor" strokeDasharray="2 5" opacity=".26"/>
        <path d={'M'+anchor+' '+(y+18)+'L'+((first.x+last.x)/2)+' '+(top-7)+'M'+first.x+' '+(top-7)+'H'+last.x}
          fill="none" stroke="currentColor" opacity=".56"/>
        <path d={path} fill="none" stroke="currentColor" strokeWidth="2"/>
      </g>;
    })}
    {labels.map(({commands,left,width,lane}) => {
      const first = commands[0]!, last = commands.at(-1)!;
      const time = formatReceiveTime(first.timeNs, 3).slice(-12);
      const range = commands.length > 1 ? '–'+last.index : '';
      const name = commands.length > 1 ? '共 '+commands.length+' 条' : first.name;
      const text = '#' + first.index + range + '  ' + time + '  ' + name;
      return <g key={first.index} className="vh-command-label" data-command-count={commands.length}
        transform={'translate('+left+' '+(offset+lane*22+3)+')'}>
        <title>{commands.map(c => caption(c.index,c.timeNs,c.name)).join('\n')}</title>
        <rect width={width} height="18" rx="4" fill="var(--vh-plot-bg,#fff)"/>
        <rect width={width} height="18" rx="4" fill="currentColor" fillOpacity=".10"/>
        <text x="6" y="13">{fitPlotText(text,(width-14)*16/12)}</text>
      </g>;
    })}
  </g>;
});

/** A result-handle-backed history chart. It only renders the returned query window. */
export function HistoryPlot({ data, mode: initialMode = 'time', valueMode = 'engineering',
  title = '历史数据图', width, height = 360, showControls = true,
  onModeChange, onValueModeChange, onInspect, onWindowChange, fullFromNs, fullToNs, commandMarkers,
  onHover, axes, trajectories, axisOptions, onAxesChange, boxZoom = false, onBoxZoomEnd, referenceLinked = false,
  referenceTimeNs, onReferenceTimeChange, linkedReferencePreview, onReferencePreview,
  cameraPan, onCameraPanChange, plotSettings, useSeriesValueModes = false,
  showStart = true, showEnd = true, useExplicitPlotSettings = false, onPlotSettingsChange,
  changeMarker, onClearChangeMarker, onOpenSettings, onLocateCurve, onFitAll, onCopyImage, onNotify, onLegendCurveDrag }: HistoryPlotProps) {
  const surface = useRef<HTMLElement>(null);
  const legendElement = useRef<HTMLDivElement>(null);
  const xyzClipId = `vh-xyz-clip-${useId().replaceAll(':', '')}`;
  const [surfaceSize, setSurfaceSize] = useState({ width: 0, height: 0 });
  const [legendPosition, setLegendPosition] = useState<LegendPosition>();
  const [legendSize, setLegendSize] = useState<LegendSize>();
  const [legendMeasuredSize, setLegendMeasuredSize] = useState<LegendSize>();
  const [legendDragging, setLegendDragging] = useState(false);
  const legendPointer = useRef<{
    kind: 'move' | 'resize';
    pointerId: number;
    captureTarget: Element;
    startClientX: number;
    startClientY: number;
    startPointer: LegendPosition;
    startPosition: LegendPosition;
    startSize: LegendSize;
    previousPosition?: LegendPosition;
    previousSize?: LegendSize;
    position: LegendPosition;
    size: LegendSize;
    surface: LegendSize;
    changed: boolean;
  }>();
  const suppressLegendClick = useRef(false);
  const legendCurvePointer = useRef<{ pointerId: number; startX: number; startY: number; moved: boolean; drag: LegendCurveDrag }>();
  const [legendCurveDragging, setLegendCurveDragging] = useState<string>();
  const hoverKey = useRef('');
  const lastPointer = useRef<{ x: number; y: number }>();
  const [mode, setMode] = useState<HistoryPlotType>(initialMode);
  const [activeValueMode, setActiveValueMode] = useState<HistoryValueMode>(valueMode);
  const availableAxes = useMemo(() => axisOptions?.length ? axisOptions : data.series.map(item => ({ variableId: item.variableId,
    name: item.name, unit: item.unit, isState:item.isState, reference: undefined })), [axisOptions, data.series]);
  const seriesSettings = (variableId: string) => seriesSettingsById.get(variableId);
  const visualSeriesSettings = (variableId: string) => mode === 'xyz' && plotSettings
    ? plotSettings.series[0] : seriesSettings(variableId);
  const modeForSeries = (variableId: string): HistoryValueMode => {
    if (!useSeriesValueModes) return activeValueMode;
    return seriesSettings(variableId)?.valueMode === 'raw' ? 'raw' : 'engineering';
  };
  const [xVariable, setXVariable] = useState(axes?.xId ?? availableAxes[0]?.variableId ?? '');
  const [yVariable, setYVariable] = useState(axes?.yId ?? availableAxes[1]?.variableId ?? availableAxes[0]?.variableId ?? '');
  const [zVariable, setZVariable] = useState(axes?.zId ?? availableAxes[2]?.variableId ?? '');
  const [camera, setCamera] = useState(() => initialHistoryPlotCamera(plotSettings));
  const cameraInitial = useRef(camera);
  const cameraDraft = useRef(camera);
  const cameraInitialDegrees = useRef({ azimuth: plotSettings?.view3d.azimuth ?? 45,
    elevation: plotSettings?.view3d.elevation ?? 28 });
  const cameraDegreesDraft = useRef({ ...cameraInitialDegrees.current });
  const cameraPersistEcho = useRef<{ yaw: number; pitch: number; zoom: number }>();
  const cameraPreviewFrame = useRef<number>();
  const previousXYZAxes = useRef<HistoryXYZAxisLayout[]>();
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const explicitTrajectory = (id: string) => trajectories?.find(item => item.id === id);
  const isSeriesVisible = (variableId: string) => {
    const trajectory = explicitTrajectory(variableId);
    const initialVisibility = trajectory ? trajectory.visible !== false : visualSeriesSettings(variableId)?.visible !== false;
    return visible[variableId] ?? initialVisibility;
  };
  const toggleSeries = (variableId: string) => {
    const current = isSeriesVisible(variableId);
    if (explicitTrajectory(variableId)) {
      setVisible(value => ({ ...value, [variableId]: !current }));
      return;
    }
    const setting = visualSeriesSettings(variableId);
    if (plotSettings && onPlotSettingsChange && setting) {
      const key = plotReferenceKey(setting.reference);
      onPlotSettingsChange({ ...plotSettings, series: plotSettings.series.map(item =>
        plotReferenceKey(item.reference) === key ? { ...item, visible: !current } : item) });
    } else setVisible(value => ({ ...value, [variableId]: !current }));
  };
  const updateCamera = (next: { yaw: number; pitch: number; zoom: number }, persist = true,
    exactAngles?: { azimuth: number; elevation: number }) => {
    if (cameraPreviewFrame.current !== undefined) cancelAnimationFrame(cameraPreviewFrame.current);
    cameraPreviewFrame.current = undefined;
    cameraDraft.current = next;
    setCamera(next);
    const angles = exactAngles ?? cameraDegreesDraft.current;
    cameraDegreesDraft.current = angles;
    if (persist && plotSettings && onPlotSettingsChange) {
      cameraPersistEcho.current = next;
      onPlotSettingsChange({ ...plotSettings, view3d: {
        azimuth: angles.azimuth, elevation: angles.elevation, zoom: next.zoom,
      } });
    }
  };
  const scheduleCameraPreview = (next: { yaw: number; pitch: number; zoom: number }) => {
    cameraDraft.current = next;
    if (cameraPreviewFrame.current !== undefined) return;
    cameraPreviewFrame.current = requestAnimationFrame(() => {
      cameraPreviewFrame.current = undefined;
      setCamera(cameraDraft.current);
    });
  };
  const [hover, setHover] = useState<PlotPointHit>();
  const [settledHoverKey, setSettledHoverKey] = useState<string>();
  const [selectedPoint, setSelectedPoint] = useState<PlotPointHit>();
  const [pinnedLabels, setPinnedLabels] = useState<Array<{ id: string; hit: PlotPointHit; offsetX: number; offsetY: number }>>([]);
  const [contextMenu, setContextMenu] = useState<{
    left: number; top: number; kind: 'canvas' | 'legend' | 'axis' | 'pinned';
    seriesId?: string; axis?: 'x' | 'left' | 'right' | 'y' | 'z'; pinnedId?: string;
    refLineId?: string;
    hit?: PlotPointHit; svgX: number; svgY: number;
  }>();
  const contextMenuRef = useRef<HTMLDivElement>(null);
  type Detail = { value?: string; paired?: (string | undefined)[] };
  const [details, setDetails] = useState<{ read: typeof onHover; values: Map<string, Detail> }>();
  const exactDetail = (key: string) => details?.read === onHover ? details?.values.get(key) : undefined;
  const chartPointer = useRef<PlotPointer>();
  const pinnedDrag = useRef<{ id: string; startX: number; startY: number; origX: number; origY: number }>();
  const clearHover = () => {
    if (lastPointer.current && referenceLinked && (mode === 'time' || mode === 'step')) onReferenceTimeChange?.();
    lastPointer.current = undefined;
    hoverKey.current = '';
    setHover(undefined);
  };
  const [brush, setBrush] = useState<PlotBrush>();
  const [dragVisual, setDragVisual] = useState<'idle' | 'box' | 'pan' | 'ref-x' | 'ref-y'>('idle');
  const draggingReference = useRef<{ line: PlotReferenceLine; pointerId: number; offset: number; start: number }>();
  const [referencePreview, setReferencePreview] = useState<PlotReferenceLine>();
  const referenceLabelDrag = useRef<{
    pointerId: number; lineId: string; seriesId: string;
    startX: number; startY: number; offsetX: number; offsetY: number;
  }>();
  const [referenceLabelPreview, setReferenceLabelPreview] = useState<ReferenceLabelDragPosition>();
  const [hoverRefLine, setHoverRefLine] = useState<'ref-x' | 'ref-y'>();
  const [axisRangeOverride, setAxisRangeOverride] = useState<AxisRangeOverride>();
  const [xyzPanOffset, setXyzPanOffset] = useState(() => ({ x: cameraPan?.x ?? 0, y: cameraPan?.y ?? 0 }));
  const xyzPanDraft = useRef({ x: cameraPan?.x ?? 0, y: cameraPan?.y ?? 0 });
  const xyzPanFrame = useRef<number>();
  const scheduleXyzPanPreview = (next: { x: number; y: number }) => {
    xyzPanDraft.current = next;
    if (xyzPanFrame.current !== undefined) return;
    xyzPanFrame.current = requestAnimationFrame(() => {
      xyzPanFrame.current = undefined;
      setXyzPanOffset(xyzPanDraft.current);
    });
  };
  const axisRangeDraft = useRef<AxisRangeOverride>();
  const dragStart = useRef<number>();
  const dragStartY = useRef<number>();
  const dragMode = useRef<'pending' | 'box' | 'pan' | 'panXY' | 'panXYZ'>();
  const dragRange = useRef<{ from: bigint; to: bigint }>();
  const dragAxisOrigin = useRef<{ x: NumericRange; y: NumericRange; right?: NumericRange; pan?: { x: number; y: number } }>();
  const dragHoldTimer = useRef<number>();
  const cameraDrag = useRef<{ x: number; y: number; azimuth: number; elevation: number; moved?: boolean }>();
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
  useIsomorphicLayoutEffect(() => {
    const element = legendElement.current;
    if (!element) return;
    const measure = () => {
      const width = element.offsetWidth, height = element.offsetHeight;
      setLegendMeasuredSize(current => current?.width === width && current.height === height ? current : { width, height });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [plotSettings?.showLegend]);
  const plotWidth = Math.max(240, surfaceSize.width || width || 760);
  const plotHeight = Math.max(220, surfaceSize.height || height);
  const windowStart = readNs(data.fromNs), windowEnd = readNs(data.toNs);
  const commands = useMemo(() => {
    if (!commandMarkers?.length || (mode !== 'time' && mode !== 'step') ||
        windowStart === undefined || windowEnd === undefined) return [];
    return visibleCommands(commandMarkers,windowStart,windowEnd,
      configuredBounds(plotSettings?.axes.x, [], [0,Number(windowEnd-windowStart)/1e9]));
  }, [commandMarkers,mode,windowStart,windowEnd,plotSettings?.axes.x]);
  const insets = (mode === 'time' || mode === 'step') && plotSettings?.axes.x.label
    ? { ...BASE_SVG, bottom: 56 } : historyPlotInsets(mode, plotWidth, plotHeight);
  const lanes = commandLanes(commands,plotWidth-insets.left-insets.right,plotHeight);
  const commandLegend = lanes > 0 && plotSettings?.showLegend !== false && !legendSize && !legendPosition &&
    plotSettings?.legend?.positionMode !== 'free' && plotSettings?.legend?.sizeMode !== 'manual';
  const commandLegendColumns = plotWidth >= 500 && data.series.length > 1 ? 2 : 1;
  const commandLegendHeight = !commandLegend ? 0 : plotHeight >= 320 && data.series.length > commandLegendColumns ? 69 : 42;
  const baseInsets = lanes ? {...insets, top:insets.top+lanes*22+commandLegendHeight} : insets;
  const baseInnerWidth = Math.max(mode === 'xy' ? 60 : 120, plotWidth - baseInsets.left - baseInsets.right);
  const innerHeight = Math.max(lanes ? 80 : 100, plotHeight - baseInsets.top - baseInsets.bottom);
  const series = useMemo<NormalizedHistoricalPlotSeries[]>(() =>
    data.series.map(item => ({ ...item, points: isDecodedViewport(item.points) ? item.points : item.points.map(normalizePlotPoint) })), [data.series]);
  const availableAxesKey = JSON.stringify(availableAxes.map(axis => [axis.variableId, axis.reference?.sourceId ?? '',
    axis.reference?.packetId ?? '', axis.reference?.telemetryId ?? '', axis.isState === true]));
  const seriesSettingsById = useMemo(() => new Map(availableAxes.map(axis => {
    const reference = axis.reference;
    const setting = reference && plotSettings
      ? plotSettings.series.find(candidate => plotReferenceKey(candidate.reference) === plotReferenceKey(reference))
      : plotSettings?.series.find(candidate => candidate.reference.telemetryId === axis.variableId);
    return [axis.variableId, setting] as const;
  })), [availableAxesKey, plotSettings?.series]);
  const valueModeBySeriesId = useMemo(() => new Map(availableAxes.map(axis =>
    [axis.variableId, modeForSeries(axis.variableId)] as const)), [availableAxesKey, activeValueMode, useSeriesValueModes, seriesSettingsById]);
  const seriesAxisById = useMemo(() => new Map(availableAxes.map(axis =>
    [axis.variableId, seriesSettings(axis.variableId)?.axis ?? 'left'] as const)), [availableAxesKey, seriesSettingsById]);
  const byId = useMemo(() => new Map(series.map(item => [item.variableId, item])), [series]);
  const availableAxisIds = useMemo(() => new Set(availableAxes.map(item => item.variableId)), [availableAxes]);
  const selectedX = byId.get(xVariable);
  const selectedY = byId.get(yVariable);
  const selectedZ = byId.get(zVariable);
  const timeNavigation = !!onWindowChange && (mode === 'time' || mode === 'step')
    && windowStart !== undefined && windowEnd !== undefined && windowEnd > windowStart;
  useEffect(() => {
    if (!timeNavigation && mode !== 'xy' && mode !== 'xyz') return;
    const svg = surface.current?.querySelector<SVGSVGElement>('.vh-plot-svg');
    if (!svg) return;
    // React delegates wheel events passively. Prevent page scrolling at the SVG.
    const preventScroll = (event: WheelEvent) => { if (event.deltaY) event.preventDefault(); };
    svg.addEventListener('wheel', preventScroll, { passive: false });
    return () => svg.removeEventListener('wheel', preventScroll);
  }, [timeNavigation, mode]);
  const windowDraft = useRef<{ from: bigint; to: bigint }>();
  useEffect(() => {
    windowDraft.current = windowStart !== undefined && windowEnd !== undefined
      ? { from: windowStart, to: windowEnd } : undefined;
    hoverKey.current = '';
    setHover(undefined);
    setSelectedPoint(undefined);
  }, [windowStart, windowEnd, mode]);
  useEffect(() => {
    setPinnedLabels([]);
    setContextMenu(undefined);
  }, [mode]);
  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.vh-copy-menu')) return;
      setContextMenu(undefined);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setContextMenu(undefined);
    };
    const onBlur = () => setContextMenu(undefined);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [contextMenu]);
  useIsomorphicLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;
    const rect = contextMenuRef.current.getBoundingClientRect();
    const minTop = 44;
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(minTop, window.innerHeight - rect.height - 8);
    const clampedLeft = Math.max(8, Math.min(contextMenu.left, maxLeft));
    const clampedTop = Math.max(minTop, Math.min(contextMenu.top, maxTop));
    if (Math.abs(clampedLeft - contextMenu.left) > 1 || Math.abs(clampedTop - contextMenu.top) > 1) {
      setContextMenu(prev => prev ? { ...prev, left: clampedLeft, top: clampedTop } : prev);
    }
  }, [contextMenu]);
  useEffect(() => setMode(initialMode), [initialMode]);
  useEffect(() => setActiveValueMode(valueMode), [valueMode]);
  useEffect(() => {
    const next = { x: cameraPan?.x ?? 0, y: cameraPan?.y ?? 0 };
    if (xyzPanFrame.current !== undefined) cancelAnimationFrame(xyzPanFrame.current);
    xyzPanFrame.current = undefined;
    xyzPanDraft.current = next;
    setXyzPanOffset(next);
  }, [cameraPan?.x, cameraPan?.y]);
  useEffect(() => {
    if (!plotSettings) return;
    if (cameraPreviewFrame.current !== undefined) cancelAnimationFrame(cameraPreviewFrame.current);
    cameraPreviewFrame.current = undefined;
    const next = { yaw: plotSettings.view3d.azimuth * Math.PI / 180,
      pitch: plotSettings.view3d.elevation * Math.PI / 180, zoom: plotSettings.view3d.zoom };
    const localEcho = !!cameraPersistEcho.current && sameCamera(next, cameraPersistEcho.current);
    if (!localEcho) {
      cameraInitial.current = next;
      cameraInitialDegrees.current = { azimuth: plotSettings.view3d.azimuth, elevation: plotSettings.view3d.elevation };
    }
    cameraDegreesDraft.current = { azimuth: plotSettings.view3d.azimuth, elevation: plotSettings.view3d.elevation };
    cameraPersistEcho.current = undefined;
    cameraDraft.current = next;
    setCamera(next);
  }, [plotSettings?.view3d.azimuth, plotSettings?.view3d.elevation, plotSettings?.view3d.zoom]);
  useEffect(() => () => {
    if (cameraPreviewFrame.current !== undefined) cancelAnimationFrame(cameraPreviewFrame.current);
    if (xyzPanFrame.current !== undefined) cancelAnimationFrame(xyzPanFrame.current);
  }, []);
  useEffect(() => {
    axisRangeDraft.current = undefined;
    setAxisRangeOverride(undefined);
    setXyzPanOffset({ x: 0, y: 0 });
  }, [plotSettings?.axes.x.automatic, plotSettings?.axes.x.min, plotSettings?.axes.x.max,
    plotSettings?.axes.left.automatic, plotSettings?.axes.left.min, plotSettings?.axes.left.max,
    plotSettings?.axes.right.automatic, plotSettings?.axes.right.min, plotSettings?.axes.right.max,
    plotSettings?.axes.y.automatic, plotSettings?.axes.y.min, plotSettings?.axes.y.max, mode,
    plotSettings?.axes.z.automatic, plotSettings?.axes.z.min, plotSettings?.axes.z.max]);
  useEffect(() => {
    setLegendPosition(undefined);
    setLegendSize(undefined);
  }, [plotSettings?.legend.x, plotSettings?.legend.y, plotSettings?.legend.width,
    plotSettings?.legend.height, plotSettings?.legend.positionMode, plotSettings?.legend.sizeMode]);
  const hoveredKey = hover?.key;
  const selectedKey = selectedPoint?.key;
  useEffect(() => {
    setSettledHoverKey(undefined);
    if (!hoveredKey || hoveredKey === selectedKey) return;
    const timer = window.setTimeout(() => setSettledHoverKey(hoveredKey), HISTORY_CALLOUT_HOVER_MS);
    return () => window.clearTimeout(timer);
  }, [hoveredKey, selectedKey]);
  const visibleHover = hover && hoveredKey === settledHoverKey && hoveredKey !== selectedKey ? hover : undefined;
  const detailTarget = visibleHover ?? selectedPoint;
  // Paired binary points carry numeric coordinates and a separate sample identity per axis.
  // Only resolve the samples for visible labels, never for the entire trajectory.
  const readDetail = async (hit: PlotPointHit, signal: AbortSignal): Promise<Detail> => {
    if (!onHover || hit.point.bucketProjection || hit.point.denseStateActivity) return {};
    const av = hit.point.axisValues;
    if (!av) return { value: await onHover(hit.point, hit.variableId, signal, modeForSeries(hit.variableId)).catch(() => undefined) };
    const axes = av.z ? [av.x, av.y, av.z] : [av.x, av.y];
    const trajectory = explicitTrajectory(hit.variableId) ?? byId.get(hit.variableId)?.trajectory;
    const axisModes = [trajectory?.xValueMode, trajectory?.yValueMode, trajectory?.zValueMode];
    const paired = await Promise.all(axes.map(async (axis, index) => {
      const id = axis.sampleIdentity?.telemetryId;
      if (!id || signal.aborted) return;
      const point = { receiveNs: axis.timeNs || hit.point.receiveNs, sampleIdentity: axis.sampleIdentity };
      const axisMode = axisModes[index];
      const mode = axisMode ? axisMode === 'raw' ? 'raw' : 'engineering' : modeForSeries(String(id));
      const text = await onHover(point, String(id), signal, mode).catch(() => undefined);
      return text?.split('\n')[0];
    }));
    return { paired };
  };
  const pinnedDetailKeys = JSON.stringify(pinnedLabels.map(item => item.hit.key));
  useEffect(() => {
    if (!onHover) return;
    const targets = new Map(pinnedLabels.map(item => [item.hit.key, item.hit]));
    if (detailTarget) targets.set(detailTarget.key, detailTarget);
    const request = new AbortController();
    for (const [key, hit] of targets) {
      if (exactDetail(key)) continue;
      void readDetail(hit, request.signal).then(value => {
        if (request.signal.aborted) return;
        setDetails(prev => {
          const values = new Map(prev?.read === onHover ? prev.values : []);
          for (const id of values.keys()) if (!targets.has(id)) values.delete(id);
          values.set(key, value);
          return { read: onHover, values };
        });
      });
    }
    return () => request.abort();
  }, [detailTarget?.key, pinnedDetailKeys, onHover]);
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

  const trajectoryAxisMode = (trajectory: HistoryTrajectory, axis: 'x' | 'y' | 'z'): HistoryValueMode => {
    const configured = trajectory[`${axis}ValueMode`];
    const id = trajectory[`${axis}Id`];
    return configured === 'raw' ? 'raw' : configured === 'decoded' ? 'engineering' : modeForSeries(id);
  };
  const xyzDataKey = JSON.stringify((trajectories ?? []).map(trajectory => [trajectory.id,
    trajectory.xId, trajectory.yId, trajectory.zId, trajectoryAxisMode(trajectory, 'x'),
    trajectoryAxisMode(trajectory, 'y'), trajectoryAxisMode(trajectory, 'z')]));
  const xyzRangeKey = JSON.stringify([plotSettings?.axes.x, plotSettings?.axes.y, plotSettings?.axes.z]);
  const xyzAxisOptionsKey = JSON.stringify(availableAxes.map(axis => [axis.variableId, axis.name, axis.unit, axis.isState]));
  const xyzProjectionBase = useMemo<XYZProjectionBase | undefined>(() => {
    if (mode !== 'xyz' || !trajectories?.length) return undefined;
    const pairedSeries = series.filter(item => item.points.some(point => point.axisValues?.x && point.axisValues.y && point.axisValues.z));
    const used = new Set<NormalizedHistoricalPlotSeries>();
    const stateById = new Map(availableAxes.map(axis => [axis.variableId, axis.isState === true]));
    const axisNumbers: number[][] = [[], [], []];
    const rawTracks: Array<{ series: NormalizedHistoricalPlotSeries; id: string; xId: string; yId: string; zId: string;
      isState: boolean; points: Array<{ source: HistoricalPlotPoint; x: number; y: number; z: number } | null> }> = [];
    for (const trajectory of trajectories) {
      const item = pairedSeries.find(value => !used.has(value) && value.trajectory?.id === trajectory.id)
        ?? pairedSeries.find(value => !used.has(value) && value.trajectory?.xId === trajectory.xId
          && value.trajectory?.yId === trajectory.yId && value.trajectory?.zId === trajectory.zId)
        ?? pairedSeries.find(value => !used.has(value));
      if (!item) continue;
      used.add(item);
      const isState = stateById.get(trajectory.zId) === true;
      const modes = [trajectoryAxisMode(trajectory, 'x'), trajectoryAxisMode(trajectory, 'y'), trajectoryAxisMode(trajectory, 'z')];
      const ids = [trajectory.xId, trajectory.yId, trajectory.zId];
      const points: Array<{ source: HistoricalPlotPoint; x: number; y: number; z: number } | null> = [];
      for (const point of item.points) {
        const values = point.axisValues;
        if (!validPoint(point) || !values?.z) { points.push(null); continue; }
        const x = axisNumber(values.x, modes[0]!, stateById.get(ids[0]!) === true);
        const y = axisNumber(values.y, modes[1]!, stateById.get(ids[1]!) === true);
        const z = axisNumber(values.z, modes[2]!, isState);
        if (x === undefined || y === undefined || z === undefined) { points.push(null); continue; }
        if (point.breakBefore) points.push(null);
        points.push({ source: point, x, y, z });
        axisNumbers[0]!.push(x); axisNumbers[1]!.push(y); axisNumbers[2]!.push(z);
      }
      rawTracks.push({ series: item, id: trajectory.id, xId: trajectory.xId, yId: trajectory.yId,
        zId: trajectory.zId, isState, points });
    }
    const xBounds = historyXYZBounds(plotSettings?.axes.x, axisNumbers[0]!);
    const yBounds = historyXYZBounds(plotSettings?.axes.y, axisNumbers[1]!);
    const zBounds = historyXYZBounds(plotSettings?.axes.z, axisNumbers[2]!);
    return { xBounds, yBounds, zBounds, tracks: rawTracks.map(track => ({
      seriesId: track.id, series: track.series, isState: track.isState,
      xId: track.xId, yId: track.yId, zId: track.zId,
      points: track.points.map(point => point ? { source: point.source, x: point.x, y: point.y, z: point.z } : null),
    })) };
  }, [mode, series, xyzDataKey, xyzRangeKey, xyzAxisOptionsKey, plotSettings?.series]);

  const built = useMemo<PlotBuildResult>(() => {
    const SVG = baseInsets;
    const innerWidth = baseInnerWidth;
    if (mode === 'xyz' && xyzProjectionBase) {
      const projection = createHistoryXYZProjection(innerWidth, innerHeight, camera, xyzPanOffset,
        [xyzProjectionBase.xBounds, xyzProjectionBase.yBounds, xyzProjectionBase.zBounds], { x: SVG.left, y: SVG.top });
      const project = (x: number, y: number, z: number) => projection.project(x, y, z);
      const paths = xyzProjectionBase.tracks.map((track, index) => {
        const trajectory = trajectories?.find(item => item.id === track.seriesId);
        const style = trajectory ?? explicitTrajectory(track.seriesId);
        const screenX = new Float64Array(track.points.length), screenY = new Float64Array(track.points.length);
        const singletonPoints: XYPoint[] = [];
        let path = '', prior = false, runSize = 0, runPoint: XYPoint | undefined;
        const finishRun = () => { if (runSize === 1 && runPoint) singletonPoints.push(runPoint); runSize = 0; runPoint = undefined; };
        for (let pointIndex = 0; pointIndex < track.points.length; ++pointIndex) {
          const point = track.points[pointIndex];
          if (!point) { finishRun(); prior = false; continue; }
          const screen = project(point.x, point.y, point.z);
          screenX[pointIndex] = screen.x; screenY[pointIndex] = screen.y;
          path += `${prior ? 'L' : 'M'}${screen.x},${screen.y}`;
          prior = true; runSize += 1;
          runPoint = { ...screen, source: point.source };
        }
        finishRun();
        const visible = isSeriesVisible(track.seriesId);
        const xyzEndpointMarkers: XYZEndpointMarker[] = [];
        if (visible) {
          const endpointSources = historyXYZBoundarySources(track.series.points);
          for (const [kind, source, enabled, color] of [
            ['start', endpointSources.start, showStart, '#25865d'],
            ['end', endpointSources.end, showEnd, '#c44737'],
          ] as const) {
            if (!enabled || !source) continue;
            const pointIndex = track.points.findIndex(point => point?.source === source);
            if (pointIndex < 0) continue;
            xyzEndpointMarkers.push({ id: `${track.seriesId}:${kind}`, trajectoryId: track.seriesId,
              kind, x: screenX[pointIndex]!, y: screenY[pointIndex]!, color });
          }
        }
        return { id: track.seriesId, name: style?.label || track.series.name || track.seriesId,
          unit: track.series.unit ?? '', color: style?.color ?? COLORS[index % COLORS.length],
          lineWidth: style?.lineWidth ?? 1.8, linePattern: style?.linePattern ?? 'solid',
          visible: style?.visible !== false, path: visible ? path : '',
          isolatedPath: visible ? isolatedMarkerPath(singletonPoints) : '', points: [], activityBands: [],
          xyzScreenX: screenX, xyzScreenY: screenY, xyzSourcePoints: track.points,
          xyzEndpointMarkers, isState: track.isState } as SeriesPath;
      });
      const axisName = (id: string) => availableAxes.find(axis => axis.variableId === id)?.name ?? id;
      const { gridFaces: xyzGridFaces, gridLines: xyzGridLines, frameLines: xyzFrameLines } = historyXYZCubeLines(projection, project,
        [xyzProjectionBase.xBounds, xyzProjectionBase.yBounds, xyzProjectionBase.zBounds]);
      const visibleTrajectories = (trajectories ?? []).filter(trajectory => trajectory.visible !== false);
      const titles = historyXYZAxisTitles([
        visibleTrajectories.map(trajectory => ({ id: trajectory.xId, mode: trajectoryAxisMode(trajectory, 'x') })),
        visibleTrajectories.map(trajectory => ({ id: trajectory.yId, mode: trajectoryAxisMode(trajectory, 'y') })),
        visibleTrajectories.map(trajectory => ({ id: trajectory.zId, mode: trajectoryAxisMode(trajectory, 'z') })),
      ], [plotSettings?.axes.x.label, plotSettings?.axes.y.label, plotSettings?.axes.z.label], availableAxes);
      const axes = layoutHistoryXYZAxes(projection, project,
        [xyzProjectionBase.xBounds, xyzProjectionBase.yBounds, xyzProjectionBase.zBounds],
        titles,
        { left: 3, top: 3, width: plotWidth - 6, height: plotHeight - 6 }, historyXYZTextMetrics(), previousXYZAxes.current);
      const referencePaths = historyXYZReferencePaths(plotSettings?.referenceLines,
        [xyzProjectionBase.xBounds, xyzProjectionBase.yBounds, xyzProjectionBase.zBounds], project);
      return { paths, xyzGridFaces, xyzGridLines, xyzFrameLines, axes, referencePaths,
        xBounds: [0, 1] as NumericRange, yBounds: [0, 1] as NumericRange,
        zBounds: [0, 1] as NumericRange,
        xLabel: axes[0]?.title ?? axisName(trajectories?.[0]?.xId ?? ''),
        yLabel: `${axes[1]?.title ?? 'Y'} · ${axes[2]?.title ?? 'Z'}`,
        timeAxis: false };
    }
    const explicitRange = windowStart !== undefined && windowEnd !== undefined && windowEnd > windowStart;
    let origin = explicitRange ? windowStart : 0n;
    let maxTime = origin;
    // A frozen time range already supplies both bounds. For auto-ranging, gather
    // timestamps and axis extrema in the same pass, without per-point arrays.
    const allNumeric: number[] = [], leftNumeric: number[] = [], rightNumeric: number[] = [];
    const activityExtrema: number[] = [];
    const activitySeries = new Set<NormalizedHistoricalPlotSeries>();
    let hasTime = false;
    for (const item of series) {
      const visible = isSeriesVisible(item.variableId);
      const axis = seriesAxisById.get(item.variableId) === 'right' ? rightNumeric : leftNumeric;
      const valueMode = valueModeBySeriesId.get(item.variableId) ?? activeValueMode;
      for (const point of item.points) {
        if (!explicitRange) {
          const ns = readNs(point.receiveNs);
          if (ns !== undefined) {
            if (!hasTime || ns < origin) origin = ns;
            if (!hasTime || ns > maxTime) maxTime = ns;
            hasTime = true;
          }
        }
        if (visible && validPoint(point)) {
          const value = plotPointNumber(point, valueMode, item.isState);
          if (value !== undefined) { axis.push(value); allNumeric.push(value); }
        }
        if (!point.denseStateActivity) continue;
        activitySeries.add(item);
        const minimum = numberValue(String(point.stateActivityMinimum ?? point.stateActivityMinimumExactText ?? ''));
        const maximum = numberValue(String(point.stateActivityMaximum ?? point.stateActivityMaximumExactText ?? ''));
        if (minimum !== undefined) activityExtrema.push(minimum);
        if (maximum !== undefined) activityExtrema.push(maximum);
      }
    }
    const endSeconds = explicitRange ? Math.max(1e-9, Number(windowEnd - windowStart) / 1e9)
      : origin === 0n ? 1 : Math.max(1e-9, Number(maxTime - origin) / 1e9);
    const timeBounds: [number, number] = hasTime || explicitRange
      ? [0, endSeconds] : [0, 1];
    if (timeBounds[0] === timeBounds[1]) timeBounds[1] = 1;
    const yAxis = mode === 'xy' ? plotSettings?.axes.y : plotSettings?.axes.left;
    const yBounds = configuredBounds(yAxis, [...leftNumeric, ...activityExtrema], bounds(allNumeric));
    const rightBounds = configuredBounds(plotSettings?.axes.right, rightNumeric, yBounds);

    const makeSeries = (series: NormalizedHistoricalPlotSeries, values: Array<{ point: HistoricalPlotPoint; x: number; y: number; breakBefore?: boolean } | undefined>,
      index: number, xRange = timeBounds, yRange = yBounds, insets = SVG): SeriesPath => {
      const graphRight = Math.max(insets.left + (mode === 'xy' ? 60 : 120), plotWidth - insets.right);
      const points: Array<XYPoint | null> = [];
      for (const value of values) {
        if (!value) { points.push(null); continue; }
        if (value.breakBefore) points.push(null);
        points.push({ x: scale(value.x, xRange, insets.left, graphRight),
          y: scale(value.y, yRange, insets.top, insets.top + innerHeight, true),
          source: value.point, breakBefore: points.at(-1) === null });
      }
      const plotted: XYPoint[] = [], isolatedPoints: XYPoint[] = [];
      let monotonicX = true;
      for (let i = 0; i < points.length; i++) {
        const point = points[i];
        if (!point) continue;
        if (!points[i - 1] && !points[i + 1]) isolatedPoints.push(point);
        if (plotted.length && plotted[plotted.length - 1]!.x > point.x) monotonicX = false;
        plotted.push(point);
      }
      const style = seriesSettings(series.variableId);
      return { id: series.variableId, name: style?.label || series.name, unit: series.unit ?? '',
        color: style?.color ?? COLORS[index % COLORS.length], lineWidth: style?.lineWidth ?? 1.8,
        linePattern: style?.linePattern ?? 'solid', axis: style?.axis ?? 'left', visible: style?.visible !== false,
        path: series.isolatedOnly ? '' : pathFor(points, mode === 'step' || style?.style === 'step' || series.isState,
          (mode === 'time' || mode === 'step') && points.length > 1000),
        isolatedPath: series.isolatedSamples ? '' : isolatedMarkerPath(isolatedPoints), points: plotted, monotonicX, activityBands: [],
        isState: series.isState, isolatedOnly: series.isolatedOnly,
        ...(series.isolatedSamples ? { isolatedSamples: series.isolatedSamples } : {}) };
    };

    if (mode === 'time' || mode === 'step') {
      const xRange = configuredBounds(plotSettings?.axes.x, [], timeBounds);
      // Reserve room for large values and optional axis titles without shifting ordinary single-axis plots.
      const showRightAxis = rightNumeric.length > 0 || series.some(item => seriesAxisById.get(item.variableId) === 'right');
      const left = Math.max(SVG.left, Math.ceil(tickWidth(yBounds)) + (yAxis?.label ? 37 : 13));
      const right = showRightAxis ? Math.ceil(tickWidth(rightBounds)) + (plotSettings?.axes.right.label ? 34 : 13) : SVG.right;
      const fit = Math.min(1, (plotWidth - 120) / (left + right));
      const insets = { ...SVG, left: left * fit, right: right * fit };
      const plotRight = plotWidth - insets.right;
      const paths = series.map((item, index) => {
        let prior: HistoricalPlotPoint | undefined;
        const valueMode = valueModeBySeriesId.get(item.variableId) ?? activeValueMode;
        const values = item.points.map(point => {
          const breakBefore = point.breakBefore || (prior !== undefined &&
            (prior.session !== point.session || prior.source !== point.source || prior.channel !== point.channel ||
             (prior.timeSegment ?? '') !== (point.timeSegment ?? '')));
          prior = point;
          if (point.denseStateActivity || !validPoint(point)) return undefined;
          const x = relativeTime(point.receiveNs, origin);
          const y = plotPointNumber(point, valueMode, item.isState);
          return x === undefined || y === undefined ? undefined : { point, x, y, breakBefore };
        });
        const path = makeSeries(item, values, index, xRange,
          seriesAxisById.get(item.variableId) === 'right' ? rightBounds : yBounds, insets);
        if (!activitySeries.has(item)) return path;
        path.activityBands = item.points.flatMap(point => {
          if (!point.denseStateActivity || !/^\d+$/.test(point.stateActivityFromNs ?? '')
              || !/^\d+$/.test(point.stateActivityToNs ?? '')) return [];
          const from = relativeTime(point.stateActivityFromNs!, origin), to = relativeTime(point.stateActivityToNs!, origin);
          const minimum = numberValue(String(point.stateActivityMinimum ?? point.stateActivityMinimumExactText ?? ''));
          const maximum = numberValue(String(point.stateActivityMaximum ?? point.stateActivityMaximumExactText ?? ''));
          if (from === undefined || to === undefined || minimum === undefined || maximum === undefined) return [];
          const axisRange = seriesAxisById.get(item.variableId) === 'right' ? rightBounds : yBounds;
          const x1 = scale(from, xRange, insets.left, plotRight);
          const x2 = scale(to, xRange, insets.left, plotRight);
          const y1 = scale(maximum, axisRange, SVG.top, SVG.top + innerHeight, true);
          const y2 = scale(minimum, axisRange, SVG.top, SVG.top + innerHeight, true);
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
      return { paths, axes: [], referencePaths: [], xBounds: xRange, yBounds, rightBounds,
        showRightAxis, insets,
        xLabel: plotSettings?.axes.x.label || '接收时间（起始后秒）',
        yLabel: yAxis?.label || (activeValueMode === 'raw' ? '源码值' : '工程值'), timeAxis: true, timeOrigin: origin };
    }

    if (mode === 'xy') {
      const paired = series.filter(item => item.points.some(point => point.axisValues?.x && point.axisValues.y));
      if (paired.length) {
        const xIsState = availableAxes.find(axis => axis.variableId === xVariable)?.isState === true;
        const numericAxis = (value: HistoricalPlotAxisValue, mode: HistoryValueMode, isState = false) => axisNumber(value, mode, isState);
        const xMode = valueModeBySeriesId.get(xVariable) ?? activeValueMode;
        const pairedConfig = paired.map(item => ({ item, yMode: valueModeBySeriesId.get(item.variableId) ?? activeValueMode,
          yIsState: item.isState || availableAxes.find(axis => axis.variableId === item.variableId)?.isState === true,
          axis: seriesAxisById.get(item.variableId) ?? 'left' as const }));
        const allPairs = pairedConfig.filter(config => isSeriesVisible(config.item.variableId)).flatMap(config =>
          config.item.points.flatMap(point => {
            const x = point.axisValues?.x && numericAxis(point.axisValues.x, xMode, xIsState);
            const y = point.axisValues?.y && numericAxis(point.axisValues.y, config.yMode, config.yIsState);
            return x === undefined || y === undefined ? [] : [{ point, x, y, axis: config.axis }];
          }));
        const xRange = axisRangeOverride?.x ?? configuredBounds(plotSettings?.axes.x, allPairs.map(value => value.x), bounds([0,1]));
        const leftValues = allPairs.filter(value => value.axis !== 'right').map(value => value.y);
        const rightValues = allPairs.filter(value => value.axis === 'right').map(value => value.y);
        const yRange = axisRangeOverride?.y ?? configuredBounds(plotSettings?.axes.y, leftValues, bounds(allPairs.map(value => value.y)));
        const rightRange = axisRangeOverride?.right ?? configuredBounds(plotSettings?.axes.right, rightValues, yRange);
        const showRightAxis = rightValues.length > 0 || pairedConfig.some(config => config.axis === 'right');
        const insets = historyPlotInsets('xy', plotWidth, plotHeight, { leftRange: yRange,
          rightRange: showRightAxis ? rightRange : undefined, rightTitle: Boolean(plotSettings?.axes.right.label) });
        const paths = pairedConfig.map(({item,yMode,yIsState,axis}, index) => makeSeries(item, item.points.map(point => {
          const axisValues = point.axisValues;
          if (!axisValues) return undefined;
          const x = numericAxis(axisValues.x, xMode, xIsState), y = numericAxis(axisValues.y, yMode, yIsState);
          return x === undefined || y === undefined ? undefined : { point, x, y, breakBefore: point.breakBefore };
        }), index, xRange, axis === 'right' ? rightRange : yRange, insets));
        const xName = availableAxes.find(axis => axis.variableId === xVariable);
        return { paths, axes: [], referencePaths: [], xBounds: xRange, yBounds: yRange, rightBounds: rightRange,
          showRightAxis, insets,
          xLabel: plotSettings?.axes.x.label || `${xName?.name ?? xVariable}${xName?.unit ? ` (${xName.unit})` : ''}`,
          yLabel: plotSettings?.axes.y.label || (activeValueMode === 'raw' ? '源码值' : '工程值'), timeAxis: false };
      }
    }

    if (mode === 'xy' && selectedX) {
      const xMode = valueModeBySeriesId.get(selectedX.variableId) ?? activeValueMode;
      const xValues = new Map(selectedX.points.filter(validPoint).flatMap(point => {
        const x = plotPointNumber(point, xMode, selectedX.isState);
        return x === undefined ? [] : [[sampleKey(point), { point, x }] as const];
      }));
      const ys = series.filter(item => item.variableId !== xVariable).map(item => ({ item,
        mode: valueModeBySeriesId.get(item.variableId) ?? activeValueMode,
        axis: seriesAxisById.get(item.variableId) ?? 'left' as const }));
      const yValues = ys.flatMap(({item,mode}) => item.points.flatMap(point => {
        if (!validPoint(point)) return [];
        const y = plotPointNumber(point, mode, item.isState);
        return y === undefined ? [] : [y];
      }));
      const rightValues = ys.filter(item => item.axis === 'right').flatMap(({item,mode}) => item.points.flatMap(point => {
        if (!validPoint(point)) return [];
        const value = plotPointNumber(point, mode, item.isState);
        return value === undefined ? [] : [value];
      }));
      const leftValues = ys.filter(item => item.axis !== 'right').flatMap(({item,mode}) => item.points.flatMap(point => {
        if (!validPoint(point)) return [];
        const value = plotPointNumber(point, mode, item.isState);
        return value === undefined ? [] : [value];
      }));
      const plotYBounds = axisRangeOverride?.y ?? configuredBounds(plotSettings?.axes.y, leftValues,
        bounds(yValues));
      const xRange = axisRangeOverride?.x ?? configuredBounds(plotSettings?.axes.x, [...xValues.values()].map(value => value.x), bounds([...xValues.values()].map(value => value.x)));
      const rightRange = axisRangeOverride?.right ?? configuredBounds(plotSettings?.axes.right, rightValues, plotYBounds);
      const insets = historyPlotInsets('xy', plotWidth, plotHeight, { leftRange: plotYBounds,
        rightRange: rightValues.length ? rightRange : undefined, rightTitle: Boolean(plotSettings?.axes.right.label) });
      const paths = ys.map(({item,mode,axis}, index) => makeSeries(item, item.points.map(point => {
        if (!validPoint(point)) return undefined;
        const x = xValues.get(sampleKey(point))?.x;
        const y = plotPointNumber(point, mode, item.isState);
        return x === undefined || y === undefined ? undefined : { point, x, y };
      }), index, xRange, axis === 'right' ? rightRange : plotYBounds, insets));
      return { paths, axes: [], referencePaths: [], xBounds: xRange, yBounds: plotYBounds, rightBounds: rightRange,
        showRightAxis: rightValues.length > 0, insets,
        xLabel: plotSettings?.axes.x.label || `${selectedX.name}${selectedX.unit ? ` (${selectedX.unit})` : ''}`,
        yLabel: plotSettings?.axes.y.label || (activeValueMode === 'raw' ? '源码值' : '工程值'), timeAxis: false };
    }

    const pairedTrajectories = series.filter(item => item.points.some(point => point.axisValues?.x && point.axisValues.y && point.axisValues.z));
    if (trajectories?.length) {
      const used = new Set<NormalizedHistoricalPlotSeries>();
      const tracks = trajectories.flatMap(definition => {
        const item = pairedTrajectories.find(value => !used.has(value) && value.trajectory?.id === definition.id)
          ?? pairedTrajectories.find(value => !used.has(value) && value.trajectory?.xId === definition.xId
            && value.trajectory?.yId === definition.yId && value.trajectory?.zId === definition.zId)
          ?? pairedTrajectories.find(value => !used.has(value));
        if (!item) return [];
        used.add(item);
        const native = item.trajectory;
        const resolved: HistoryTrajectory = {
          ...definition,
          id: native?.id ?? definition.id,
          xId: native?.xId ?? definition.xId,
          yId: native?.yId ?? definition.yId,
          zId: native?.zId ?? definition.zId,
          xValueMode: definition.xValueMode ?? native?.xValueMode,
          yValueMode: definition.yValueMode ?? native?.yValueMode,
          zValueMode: definition.zValueMode ?? native?.zValueMode,
          label: definition.label ?? native?.label ?? item.name ?? definition.id,
          color: definition.color ?? native?.color,
          visible: definition.visible ?? native?.visible,
          lineWidth: definition.lineWidth ?? native?.lineWidth,
          linePattern: definition.linePattern ?? native?.linePattern,
        };
        return [{ series: item, trajectory: resolved }];
      });
      const valueModeForAxis = (configured: HistoryTrajectory['xValueMode'], variableId: string): HistoryValueMode =>
        configured === 'raw' ? 'raw' : configured === 'decoded' ? 'engineering' : modeForSeries(variableId);
      const axisValue = (value: HistoricalPlotAxisValue | undefined,
                         configured: HistoryTrajectory['xValueMode'], variableId: string) => {
        if (!value) return undefined;
        const isState = availableAxes.find(axis => axis.variableId === variableId)?.isState === true;
        return axisNumber(value, valueModeForAxis(configured, variableId), isState);
      };
      const samples = tracks.flatMap(track => track.series.points.flatMap(point => {
        if (!validPoint(point)) return [];
        const values = point.axisValues;
        if (!values?.z) return [];
        const x = axisValue(values.x, track.trajectory.xValueMode, track.trajectory.xId);
        const y = axisValue(values.y, track.trajectory.yValueMode, track.trajectory.yId);
        const z = axisValue(values.z, track.trajectory.zValueMode, track.trajectory.zId);
        return x === undefined || y === undefined || z === undefined ? [] : [{ point, x, y, z }];
      }));
      const xr = axisRangeOverride?.x ?? historyXYZBounds(plotSettings?.axes.x, samples.map(value => value.x));
      const yr = axisRangeOverride?.y ?? historyXYZBounds(plotSettings?.axes.y, samples.map(value => value.y));
      const zr = axisRangeOverride?.z ?? historyXYZBounds(plotSettings?.axes.z, samples.map(value => value.z));
      const projection = createHistoryXYZProjection(innerWidth, innerHeight, camera, xyzPanOffset,
        [xr, yr, zr], { x: SVG.left, y: SVG.top });
      const project = (x: number, y: number, z: number) => projection.project(x, y, z);
      const { gridFaces: xyzGridFaces, gridLines: xyzGridLines, frameLines: xyzFrameLines } =
        historyXYZCubeLines(projection, project, [xr, yr, zr]);
      const paths = tracks.map((track, index) => {
        const points: Array<XYPoint | null> = [];
        for (const point of track.series.points) {
          const values = point.axisValues;
          if (!validPoint(point) || !values?.z) { points.push(null); continue; }
          const x = axisValue(values.x, track.trajectory.xValueMode, track.trajectory.xId);
          const y = axisValue(values.y, track.trajectory.yValueMode, track.trajectory.yId);
          const z = axisValue(values.z, track.trajectory.zValueMode, track.trajectory.zId);
          if (x === undefined || y === undefined || z === undefined) { points.push(null); continue; }
          if (point.breakBefore) points.push(null);
          points.push({ ...project(x, y, z), source: point });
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
        return { id: track.trajectory.id,
          name: track.trajectory.label ?? track.series.name ?? track.trajectory.id,
          unit: track.series.unit ?? '',
          color: track.trajectory.color ?? COLORS[index % COLORS.length],
          lineWidth: track.trajectory.lineWidth ?? 1.8,
          linePattern: track.trajectory.linePattern ?? 'solid',
          visible: track.trajectory.visible,
          path: pathFor(points, false), isolatedPath: isolatedMarkerPath(isolated),
          points: plotted, activityBands: [], isolatedSamples: undefined, isolatedOnly: false,
          isState: availableAxes.find(axis => axis.variableId === track.trajectory.zId)?.isState === true };
      });
      const axisTracks = tracks.filter(track => track.trajectory.visible !== false);
      const titles = historyXYZAxisTitles([
        axisTracks.map(track => ({ id: track.trajectory.xId,
          mode: valueModeForAxis(track.trajectory.xValueMode, track.trajectory.xId) })),
        axisTracks.map(track => ({ id: track.trajectory.yId,
          mode: valueModeForAxis(track.trajectory.yValueMode, track.trajectory.yId) })),
        axisTracks.map(track => ({ id: track.trajectory.zId,
          mode: valueModeForAxis(track.trajectory.zValueMode, track.trajectory.zId) })),
      ], [plotSettings?.axes.x.label, plotSettings?.axes.y.label, plotSettings?.axes.z.label], availableAxes);
      const axes = layoutHistoryXYZAxes(projection, project, [xr, yr, zr], titles,
        { left: 3, top: 3, width: plotWidth - 6, height: plotHeight - 6 }, historyXYZTextMetrics(), previousXYZAxes.current);
      const referencePaths = historyXYZReferencePaths(plotSettings?.referenceLines, [xr, yr, zr], project);
      return { paths, xyzGridFaces, xyzGridLines, xyzFrameLines, axes, referencePaths, xBounds: [0, 1] as [number, number],
        yBounds: [0, 1] as [number, number], zBounds: zr,
        xLabel: axes[0]?.title ?? 'X',
        yLabel: `${axes[1]?.title ?? 'Y'} · ${axes[2]?.title ?? 'Z'}`,
        timeAxis: false };
    }
    if (pairedTrajectories.length) {
      const xIsState = availableAxes.find(axis => axis.variableId === xVariable)?.isState === true;
      const yIsState = availableAxes.find(axis => axis.variableId === yVariable)?.isState === true;
      const zIsState = availableAxes.find(axis => axis.variableId === zVariable)?.isState === true;
      const numericAxis = (value: HistoricalPlotAxisValue, axisVariableId: string, isState = false) =>
        axisNumber(value, modeForSeries(axisVariableId), isState);
      const samples = pairedTrajectories.flatMap(item => item.points.flatMap(point => {
        const axes = point.axisValues;
        if (!axes?.z) return [];
        const x = numericAxis(axes.x, xVariable, xIsState), y = numericAxis(axes.y, yVariable, yIsState),
          z = numericAxis(axes.z, zVariable, zIsState);
        return x === undefined || y === undefined || z === undefined ? [] : [{ point, x, y, z }];
      }));
      const xr = historyXYZBounds(plotSettings?.axes.x, samples.map(value => value.x));
      const yr = historyXYZBounds(plotSettings?.axes.y, samples.map(value => value.y));
      const zr = historyXYZBounds(plotSettings?.axes.z, samples.map(value => value.z));
      const projection = createHistoryXYZProjection(innerWidth, innerHeight, camera, xyzPanOffset,
        [xr, yr, zr], { x: SVG.left, y: SVG.top });
      const project = (x: number, y: number, z: number) => projection.project(x, y, z);
      const { gridFaces: xyzGridFaces, gridLines: xyzGridLines, frameLines: xyzFrameLines } =
        historyXYZCubeLines(projection, project, [xr, yr, zr]);
      const titles = historyXYZAxisTitles([
        [{ id: xVariable, mode: modeForSeries(xVariable) }],
        [{ id: yVariable, mode: modeForSeries(yVariable) }],
        [{ id: zVariable, mode: modeForSeries(zVariable) }],
      ], [plotSettings?.axes.x.label, plotSettings?.axes.y.label, plotSettings?.axes.z.label], availableAxes);
      const axes = layoutHistoryXYZAxes(projection, project, [xr, yr, zr], titles,
        { left: 3, top: 3, width: plotWidth - 6, height: plotHeight - 6 }, historyXYZTextMetrics(), previousXYZAxes.current);
      const paths = pairedTrajectories.map((item, index) => {
        const points: Array<XYPoint | null> = [];
        for (const point of item.points) {
          const values = point.axisValues;
          if (!values?.z) { points.push(null); continue; }
          const x = numericAxis(values.x, xVariable, xIsState), y = numericAxis(values.y, yVariable, yIsState),
            z = numericAxis(values.z, zVariable, zIsState);
          if (x === undefined || y === undefined || z === undefined) { points.push(null); continue; }
          if (point.breakBefore) points.push(null);
          points.push({ ...project(x, y, z), source: point });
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
        const style = visualSeriesSettings(item.variableId);
        return { id: item.variableId, name: style?.label || item.name, unit: item.unit ?? '',
          color: style?.color ?? COLORS[index % COLORS.length], lineWidth: style?.lineWidth ?? 1.8,
          linePattern: style?.linePattern ?? 'solid', axis: style?.axis ?? 'left', visible: style?.visible !== false,
          path: pathFor(points, style?.style === 'step'), isolatedPath: isolatedMarkerPath(isolated), points: plotted, activityBands: [],
          isolatedSamples: undefined, isolatedOnly: false, isState: item.isState };
      });
      const referencePaths = historyXYZReferencePaths(plotSettings?.referenceLines, [xr, yr, zr], project);
      return { paths, xyzGridFaces, xyzGridLines, xyzFrameLines, axes, referencePaths,
        xBounds: [0, 1] as [number, number], yBounds: [0, 1] as [number, number],
        xLabel: plotSettings?.axes.x.label || xVariable,
        yLabel: `${plotSettings?.axes.y.label || yVariable} · ${plotSettings?.axes.z.label || zVariable}`, timeAxis: false };
    }

    const xyzSeries = [selectedX, selectedY, selectedZ].filter((item): item is NormalizedHistoricalPlotSeries => !!item);
    const joined = new Map<string, { point: HistoricalPlotPoint; values: [number, number, number] }>();
    for (let axis = 0; axis < xyzSeries.length; axis++) for (const point of xyzSeries[axis]!.points) {
      if (!validPoint(point)) continue;
      const value = plotPointNumber(point, modeForSeries(xyzSeries[axis]!.variableId), xyzSeries[axis]!.isState);
      if (value === undefined) continue;
      const key = sampleKey(point), entry = joined.get(key) ?? { point, values: [Number.NaN, Number.NaN, Number.NaN] };
      entry.values[axis] = value;
      joined.set(key, entry);
    }
    const xyzValues = [...joined.values()].filter(entry => entry.values.every(Number.isFinite));
    const xr = axisRangeOverride?.x ?? historyXYZBounds(plotSettings?.axes.x, xyzValues.map(entry => entry.values[0]));
    const yr = axisRangeOverride?.y ?? historyXYZBounds(plotSettings?.axes.y, xyzValues.map(entry => entry.values[1]));
    const zr = axisRangeOverride?.z ?? historyXYZBounds(plotSettings?.axes.z, xyzValues.map(entry => entry.values[2]));
    const projection = createHistoryXYZProjection(innerWidth, innerHeight, camera, xyzPanOffset,
      [xr, yr, zr], { x: SVG.left, y: SVG.top });
    const project = (x: number, y: number, z: number) => projection.project(x, y, z);
    const { gridFaces: xyzGridFaces, gridLines: xyzGridLines, frameLines: xyzFrameLines } =
      historyXYZCubeLines(projection, project, [xr, yr, zr]);
    const titles = historyXYZAxisTitles([
      selectedX ? [{ id: selectedX.variableId, mode: modeForSeries(selectedX.variableId) }] : [],
      selectedY ? [{ id: selectedY.variableId, mode: modeForSeries(selectedY.variableId) }] : [],
      selectedZ ? [{ id: selectedZ.variableId, mode: modeForSeries(selectedZ.variableId) }] : [],
    ], [plotSettings?.axes.x.label, plotSettings?.axes.y.label, plotSettings?.axes.z.label], availableAxes);
    const axes = layoutHistoryXYZAxes(projection, project, [xr, yr, zr], titles,
      { left: 3, top: 3, width: plotWidth - 6, height: plotHeight - 6 }, historyXYZTextMetrics(), previousXYZAxes.current);
    const xyzPoints = xyzValues.map(entry => {
      return { source: entry.point, ...project(entry.values[0], entry.values[1], entry.values[2]) };
    });
    const xyzPath = pathFor(xyzPoints.map(point => point), false);
    const plotPath: SeriesPath[] = xyzSeries.length === 3 ? [{ id: 'xyz', name: xyzSeries.map(series => series.name).join(' · '),
      unit: '', color: visualSeriesSettings('xyz')?.color ?? COLORS[0]!, lineWidth: visualSeriesSettings('xyz')?.lineWidth ?? 1.8,
      linePattern: visualSeriesSettings('xyz')?.linePattern ?? 'solid', visible: visualSeriesSettings('xyz')?.visible !== false,
      path: xyzPath,
      isolatedPath: xyzPoints.length === 1 ? isolatedMarkerPath(xyzPoints) : '', points: xyzPoints, activityBands: [],
      isolatedSamples: undefined, isolatedOnly: false }] : [];
    return { paths: plotPath, xyzGridFaces, xyzGridLines, xyzFrameLines, axes,
      referencePaths: historyXYZReferencePaths(plotSettings?.referenceLines, [xr, yr, zr], project),
      xBounds: [0, 1] as [number, number], yBounds: [0, 1] as [number, number], zBounds: zr,
      xLabel: `X · ${selectedX?.name ?? '—'}`, yLabel: `Y · ${selectedY?.name ?? '—'} · Z · ${selectedZ?.name ?? '—'}`, timeAxis: false };
  }, [series, mode, activeValueMode, xVariable, yVariable, zVariable, baseInnerWidth, innerHeight, baseInsets.top, plotWidth, plotHeight, selectedX, selectedY, selectedZ, windowStart, windowEnd, camera,
    plotSettings, useSeriesValueModes, availableAxes, visible, trajectories, axisRangeOverride, xyzPanOffset]);

  useIsomorphicLayoutEffect(() => {
    previousXYZAxes.current = mode === 'xyz' ? built.axes : undefined;
  }, [mode, built.axes]);

  const SVG = built.insets ?? baseInsets;
  const innerWidth = Math.max(mode === 'xy' ? 60 : 120, plotWidth - SVG.left - SVG.right);
  const commandLabels = useMemo(() => layoutCommandMarkers(commands, lanes, plotWidth, SVG.left, SVG.left+innerWidth),
    [commands,lanes,plotWidth,SVG.left,innerWidth]);
  const isolatedImages = useMemo(() => {
    if ((mode !== 'time' && mode !== 'step') || windowStart === undefined || windowEnd === undefined)
      return { left: '', right: '' };
    const layers = (axis: 'left' | 'right') => built.paths.flatMap(series => {
      const samples = series.isolatedSamples;
      return samples && series.axis === axis && isSeriesVisible(series.id) ? [{ samples, color: series.color, mode: valueModeBySeriesId.get(series.id) }] : [];
    });
    return {
      left: isolatedHistoryImage(layers('left'), windowStart, windowEnd, built.yBounds, innerWidth, innerHeight,
        activeValueMode === 'raw' ? 'raw' : 'decoded'),
      right: built.showRightAxis ? isolatedHistoryImage(layers('right'), windowStart, windowEnd,
        built.rightBounds ?? built.yBounds, innerWidth, innerHeight, activeValueMode === 'raw' ? 'raw' : 'decoded') : '',
    };
  }, [built.paths, built.yBounds, built.rightBounds, built.showRightAxis, mode, windowStart, windowEnd,
    innerWidth, innerHeight, visible, activeValueMode, plotSettings, valueModeBySeriesId]);

  useEffect(() => {
    const pointer = lastPointer.current;
    const svg = surface.current?.querySelector<SVGSVGElement>('.vh-plot-svg');
    if (!pointer || !svg || chartPointer.current || draggingReference.current || referenceLabelDrag.current) return;
    const target = document.elementFromPoint(pointer.x, pointer.y);
    if (!target || target.closest('.vh-plot-svg') !== svg || target.closest('.vh-reference-readout')) return;
    hoverKey.current = '';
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
  const pointY = (event: { clientY: number; currentTarget: SVGSVGElement }) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return (event.clientY - rect.top) / Math.max(rect.height, 1) * plotHeight;
  };
  const pointX = (event: { clientX: number; currentTarget: SVGSVGElement }) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return (event.clientX - rect.left) / Math.max(rect.width, 1) * plotWidth;
  };
  const setAxisPreview = (next: AxisRangeOverride) => {
    axisRangeDraft.current = next;
    setAxisRangeOverride(next);
  };
  const commitAxisPreview = (next: AxisRangeOverride | undefined, resetTimeX = false) => {
    if (next && plotSettings && onPlotSettingsChange) {
      const axisRange = (axis: keyof PlotSettings['axes'], range?: NumericRange) => range
        ? { ...plotSettings.axes[axis], automatic: false, min: range[0], max: range[1] }
        : plotSettings.axes[axis];
      onPlotSettingsChange({ ...plotSettings, axes: { ...plotSettings.axes,
        x: resetTimeX ? { ...plotSettings.axes.x, automatic: true, min: undefined, max: undefined } : axisRange('x', next.x),
        left: axisRange('left', next.left), right: axisRange('right', next.right),
        y: axisRange('y', next.y), z: axisRange('z', next.z) } });
    }
    axisRangeDraft.current = undefined;
    setAxisRangeOverride(undefined);
  };
  const panXYAt = (endX: number, endY: number) => {
    const startX = dragStart.current, startY = dragStartY.current, origin = dragAxisOrigin.current;
    if (startX === undefined || startY === undefined || !origin) return;
    const dx = endX - startX, dy = endY - startY;
    const right = origin.right ? panRange(origin.right, -dy, innerHeight) : undefined;
    setAxisPreview({ x: panRange(origin.x, dx, innerWidth), y: panRange(origin.y, -dy, innerHeight),
      ...(right ? { right } : {}) });
  };
  const panXYZAt = (endX: number, endY: number) => {
    const startX = dragStart.current, startY = dragStartY.current, origin = dragAxisOrigin.current;
    if (startX === undefined || startY === undefined || !origin) return;
    const base = origin.pan ?? xyzPanDraft.current;
    const next = { x: base.x + (endX - startX) / innerWidth, y: base.y + (endY - startY) / innerHeight };
    scheduleXyzPanPreview(next);
  };
  const commitPlotBox = ({ fromX, toX, fromY, toY, timeOnly }: PlotBrush & { timeOnly?: boolean }) => {
    const origin = dragAxisOrigin.current;
    if (!origin) return;
    const x = rangeFromPixelBox(origin.x, fromX, toX, SVG.left, innerWidth);
    const y = rangeFromPixelBox(origin.y, fromY, toY, SVG.top, innerHeight, true);
    const right = origin.right ? rangeFromPixelBox(origin.right, fromY, toY, SVG.top, innerHeight, true) : undefined;
    if (mode === 'xy') {
      commitAxisPreview({ x, y, right });
    } else if (dragRange.current) {
      const range = dragRange.current, span = range.to - range.from;
      const min = range.from + span * timeFactor(Math.min(fromX, toX)) / 1_000_000n;
      const max = range.from + span * timeFactor(Math.max(fromX, toX)) / 1_000_000n;
      if (max > min) {
        commitAxisPreview(timeOnly ? {} : { left: y, right }, true);
        publishWindow(min, max);
      }
    }
  };
  const stopHoldTimer = () => {
    if (dragHoldTimer.current !== undefined) window.clearTimeout(dragHoldTimer.current);
    dragHoldTimer.current = undefined;
  };
  const endChartPointer = (cancelled = false) => {
    const pointer = chartPointer.current;
    if (!pointer) return;
    chartPointer.current = undefined;
    stopHoldTimer();
    if (cancelled && cameraDrag.current) {
      const { azimuth, elevation } = cameraDrag.current;
      const next = { yaw: azimuth * Math.PI / 180, pitch: elevation * Math.PI / 180, zoom: cameraDraft.current.zoom };
      if (cameraPreviewFrame.current !== undefined) cancelAnimationFrame(cameraPreviewFrame.current);
      cameraPreviewFrame.current = undefined;
      cameraDegreesDraft.current = { azimuth, elevation };
      cameraDraft.current = next;
      setCamera(next);
    }
    if (cancelled && dragMode.current === 'panXYZ') {
      if (xyzPanFrame.current !== undefined) cancelAnimationFrame(xyzPanFrame.current);
      xyzPanFrame.current = undefined;
      xyzPanDraft.current = dragAxisOrigin.current?.pan ?? { x: 0, y: 0 };
      setXyzPanOffset(xyzPanDraft.current);
    }
    cameraDrag.current = undefined;
    dragStart.current = undefined;
    dragStartY.current = undefined;
    dragMode.current = undefined;
    dragRange.current = undefined;
    dragAxisOrigin.current = undefined;
    axisRangeDraft.current = undefined;
    setAxisRangeOverride(undefined);
    setBrush(undefined);
    setDragVisual('idle');
    if (pointer.target.hasPointerCapture(pointer.id)) pointer.target.releasePointerCapture(pointer.id);
    if (pointer.tool) onBoxZoomEnd?.();
  };
  const boxTo = (x: number, y: number): PlotBrush => ({
    fromX: dragStart.current ?? x,
    fromY: dragStartY.current ?? y,
    toX: Math.max(SVG.left, Math.min(SVG.left + innerWidth, x)),
    toY: Math.max(SVG.top, Math.min(SVG.top + innerHeight, y)),
  });
  const isInsidePlot = (x: number, y: number) => x >= SVG.left && x <= SVG.left + innerWidth
    && y >= SVG.top && y <= SVG.top + innerHeight;
  const armBox = () => {
    stopHoldTimer();
    dragMode.current = 'box';
    setDragVisual('box');
  };
  const previewBox = (svg: SVGSVGElement, clientX: number, clientY: number) => {
    const rect = svg.getBoundingClientRect();
    const sx = rect.width / plotWidth, sy = rect.height / plotHeight;
    if (!sx || !sy) return;
    const next = historyZoomBox(boxTo((clientX - rect.left) / sx, (clientY - rect.top) / sy), sx, sy,
      timeNavigation ? { top: SVG.top, height: innerHeight } : undefined);
    setBrush(next);
    return next;
  };
  const updateBoxGesture = (event: React.PointerEvent<SVGSVGElement>, pointer: PlotPointer) => {
    const moved = Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y);
    const elapsed = event.timeStamp - pointer.pressedAt;
    if (dragMode.current === 'pending' && historyBoxGesture(moved, elapsed, pointer.tool) === 'box') armBox();
    if (dragMode.current !== 'box') return;
    return previewBox(event.currentTarget, event.clientX, event.clientY);
  };
  const commitXYWheel = (event: React.WheelEvent<SVGSVGElement>) => {
    if (!plotSettings || !onPlotSettingsChange || !event.deltaY) return false;
    const factor = pairedWheelFactor(event.nativeEvent);
    const xFraction = Math.min(1, Math.max(0, (pointX(event) - SVG.left) / innerWidth));
    if (!event.ctrlKey) {
      const x = zoomRange(built.xBounds, factor, xFraction);
      commitAxisPreview({ x });
      return true;
    }
    const yFraction = 1 - Math.min(1, Math.max(0, (pointY(event) - SVG.top) / innerHeight));
    const y = zoomRange(built.yBounds, factor, yFraction);
    const right = built.showRightAxis ? zoomRange(built.rightBounds ?? built.yBounds, factor, yFraction) : undefined;
    commitAxisPreview({ y, ...(right ? { right } : {}) });
    return true;
  };
  const timeFactor = (x: number) => BigInt(Math.round(Math.min(1, Math.max(0, (x - SVG.left) / innerWidth)) * 1_000_000));
  const chooseMode = (next: HistoryPlotType) => {
    setMode(next);
    onModeChange?.(next);
  };
  const showTimeTicks = built.timeAxis && plotSettings?.axes.x.automatic !== false;
  const xTicks = useMemo(() => horizontalTicks(built.xBounds, innerWidth,
    value => showTimeTicks ? timeTickLabel(value, windowStart, windowEnd) : labelTick(value)),
    [built.xBounds, innerWidth, showTimeTicks, windowStart, windowEnd]);
  const yTicks = niceTicks(built.yBounds,5);
  const rightTicks = niceTicks(built.rightBounds ?? built.yBounds,5);
  const referenceTime = referenceLinked && (mode === 'time' || mode === 'step') ? readNs(referenceTimeNs) : undefined;
  const referenceOffset = referenceTime !== undefined && windowStart !== undefined
    && windowEnd !== undefined && referenceTime >= windowStart && referenceTime <= windowEnd
    ? relativeTime(referenceTime.toString(), windowStart) : undefined;
  const referenceX = referenceOffset === undefined ? undefined
    : scale(referenceOffset, built.xBounds, SVG.left, SVG.left + innerWidth);

  const changeMarkerTime = (mode === 'time' || mode === 'step') && changeMarker ? readNs(changeMarker.timeNs) : undefined;
  const changeMarkerOffset = changeMarkerTime !== undefined && windowStart !== undefined
    && windowEnd !== undefined && changeMarkerTime >= windowStart && changeMarkerTime <= windowEnd
    ? relativeTime(changeMarkerTime.toString(), windowStart) : undefined;
  const changeMarkerX = changeMarkerOffset === undefined ? undefined
    : scale(changeMarkerOffset, built.xBounds, SVG.left, SVG.left + innerWidth);

  const savedLegend = plotSettings?.legend;
  const trajectoryLegend = mode === 'xyz' && Boolean(trajectories?.length);
  const useSavedLegend = savedLegend && (useExplicitPlotSettings || savedLegend.positionMode === 'free'
    || savedLegend.sizeMode === 'manual');
  const automaticXYZLegend = trajectoryLegend && !legendSize && (!useSavedLegend
    || (savedLegend.positionMode === 'right' && savedLegend.sizeMode !== 'manual' && savedLegend.y === 4));
  const manualLegendSize = savedLegend?.sizeMode === 'manual' || Boolean(legendSize);
  const legendWidth = useSavedLegend ? plotWidth * savedLegend.width / 100 : plotWidth - 24;
  const legendColumnsMode: '1' | '2' | 'manual' = commandLegend ? (commandLegendColumns === 2 ? '2' : '1') : manualLegendSize ? 'manual'
    : built.paths.length <= 4 || plotWidth < 540 || legendWidth < 360 || trajectoryLegend ? '1' : '2';
  const previewPosition = legendPosition ? fitLegendPosition(legendPosition,
    legendSize ?? legendMeasuredSize ?? { width: 0, height: 0 },
    { width: surfaceSize.width || plotWidth, height: surfaceSize.height || plotHeight }) : undefined;
  const legendInset = (percentage: number, pixels: number | undefined) => pixels === undefined
    ? `${percentage}%` : `clamp(0px, ${percentage}%, calc(100% - ${pixels}px))`;
  const legendStyle: React.CSSProperties = {
    ...(useSavedLegend ? {
      left: savedLegend.positionMode === 'right' ? 'auto' : legendInset(savedLegend.x, legendMeasuredSize?.width),
      right: savedLegend.positionMode === 'right' ? '4%' : 'auto',
      top: legendInset(savedLegend.y, legendMeasuredSize?.height),
      ...(savedLegend.sizeMode === 'manual' ? {
        width: `${savedLegend.width}%`, height: `${savedLegend.height}%`, maxHeight: `${savedLegend.height}%`,
      } : { width: 'max-content', height: 'auto', maxWidth: `${savedLegend.width}%`, maxHeight: `${savedLegend.height}%` }),
    } : { width: 'max-content', height: 'auto' }),
    ...(automaticXYZLegend ? {
      left: 'auto', right: SVG.right + 3.3, top: SVG.top + 3.3, width: 'max-content',
      maxWidth: innerWidth, height: 'auto',
    } : {}),
    ...(previewPosition ? {
      left: `${previewPosition.left}px`, top: `${previewPosition.top}px`,
      right: 'auto',
    } : {}),
    ...(legendSize ? { width: `${legendSize.width}px`, height: `${legendSize.height}px`, maxHeight: `${legendSize.height}px` } : {}),
  };
  if (commandLegend) {
    Object.assign(legendStyle, {top:3, left:6, right:'auto', maxWidth:'calc(100% - 125px)', maxHeight:commandLegendHeight-6});
  } else if (lanes) {
    legendStyle.top = `max(${SVG.top}px, ${legendStyle.top ?? '8px'})`;
    legendStyle.maxHeight = `min(${legendStyle.maxHeight ?? '260px'}, calc(100% - ${SVG.top}px))`;
  }
  const legendPointerAt = (clientX: number, clientY: number) => {
    const element = surface.current;
    const bounds = element?.getBoundingClientRect();
    if (!element || !bounds || bounds.width <= 0 || bounds.height <= 0) return undefined;
    const size = { width: element.clientWidth || bounds.width, height: element.clientHeight || bounds.height };
    const scaleX = size.width / bounds.width, scaleY = size.height / bounds.height;
    return { position: { left: (clientX - bounds.left) * scaleX, top: (clientY - bounds.top) * scaleY }, size };
  };
  const startLegendPointer = (kind: 'move' | 'resize', event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || legendPointer.current || legendCurvePointer.current) return;
    if (kind === 'move' && (event.target as Element | null)?.closest('.vh-plot-legend-resize')) return;
    const box = legendElement.current;
    const pointer = legendPointerAt(event.clientX, event.clientY);
    if (!box || !pointer) return;
    const position = { left: box.offsetLeft, top: box.offsetTop };
    const size = { width: box.offsetWidth, height: box.offsetHeight };
    const entry = (event.target as Element | null)?.closest('[data-legend-series-id]');
    // Like VTM, an Alt press on an entry is a whole-legend gesture even
    // if released without movement. It never toggles the entry.
    suppressLegendClick.current = Boolean(entry);
    const captureTarget = event.currentTarget;
    legendPointer.current = {
      kind, pointerId: event.pointerId, captureTarget,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startPointer: pointer.position,
      startPosition: position,
      startSize: size,
      previousPosition: legendPosition,
      previousSize: legendSize,
      position, size, surface: pointer.size,
      changed: false,
    };
    captureTarget.setPointerCapture(event.pointerId);
    if (kind === 'resize') event.preventDefault();
    event.stopPropagation();
  };
  const startLegendCurve = (event: React.PointerEvent<HTMLButtonElement>, series: SeriesPath) => {
    if (event.button !== 0 || event.altKey || !event.isPrimary) return;
    event.stopPropagation();
    if (legendPointer.current || legendCurvePointer.current) return;
    suppressLegendClick.current = false;
    legendCurvePointer.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false,
      drag: { variableId: series.id, name: series.name, color: series.color, x: event.clientX, y: event.clientY } };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveLegendCurve = (event: React.PointerEvent<HTMLButtonElement>) => {
    const press = legendCurvePointer.current;
    if (!press || event.pointerId !== press.pointerId) return;
    event.stopPropagation();
    if (!press.moved) {
      if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) < PLOT_ITEM_DRAG_THRESHOLD) return;
      press.moved = true;
      setLegendCurveDragging(press.drag.variableId);
    }
    press.drag = { ...press.drag, x: event.clientX, y: event.clientY };
    suppressLegendClick.current = true;
    onLegendCurveDrag?.('move', press.drag);
  };
  const endLegendCurve = (event: React.PointerEvent<HTMLButtonElement>, cancelled = false) => {
    const press = legendCurvePointer.current;
    if (!press || event.pointerId !== press.pointerId) return;
    event.stopPropagation();
    legendCurvePointer.current = undefined;
    setLegendCurveDragging(undefined);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (press.moved) {
      onLegendCurveDrag?.(cancelled ? 'cancel' : 'drop', { ...press.drag, x: event.clientX, y: event.clientY });
    }
    const box = event.currentTarget.getBoundingClientRect();
    if (press.moved || cancelled || event.clientX < box.left || event.clientX > box.right
        || event.clientY < box.top || event.clientY > box.bottom) {
      suppressLegendClick.current = true;
      window.setTimeout(() => { suppressLegendClick.current = false; }, 0);
    }
  };
  const moveLegendPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = legendPointer.current;
    if (!start || start.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const pointer = legendPointerAt(event.clientX, event.clientY);
    if (!pointer) return;
    const dx = pointer.position.left - start.startPointer.left;
    const dy = pointer.position.top - start.startPointer.top;
    if (!start.changed) {
      if (Math.hypot(event.clientX - start.startClientX, event.clientY - start.startClientY) < PLOT_ITEM_DRAG_THRESHOLD) return;
      start.changed = true;
      suppressLegendClick.current = true;
      setLegendDragging(true);
    }
    start.surface = pointer.size;
    if (start.kind === 'move') {
      const box = legendElement.current;
      const size = box ? { width: box.offsetWidth, height: box.offsetHeight } : start.startSize;
      start.position = fitLegendPosition({
        left: start.startPosition.left + dx, top: start.startPosition.top + dy,
      }, size, start.surface);
    } else {
      start.position = fitLegendPosition(start.startPosition, { width: 110, height: 32 }, start.surface);
      start.size = {
        width: Math.min(start.surface.width - start.position.left, Math.max(110, start.startSize.width + dx)),
        height: Math.min(start.surface.height - start.position.top, Math.max(32, start.startSize.height + dy)),
      };
      setLegendSize(start.size);
    }
    setLegendPosition(start.position);
  };
  const endLegendPointer = (event: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    const draft = legendPointer.current;
    if (!draft || draft.pointerId !== event.pointerId) return;
    event.stopPropagation();
    if (!cancelled) moveLegendPointer(event);
    legendPointer.current = undefined;
    if (draft.captureTarget.hasPointerCapture(event.pointerId)) draft.captureTarget.releasePointerCapture(event.pointerId);
    setLegendDragging(false);
    if (suppressLegendClick.current) window.setTimeout(() => { suppressLegendClick.current = false; }, 0);
    if (!draft.changed) return;
    if (cancelled) {
      setLegendPosition(draft.previousPosition);
      setLegendSize(draft.previousSize);
      return;
    }
    if (plotSettings && onPlotSettingsChange) {
      onPlotSettingsChange({ ...plotSettings, legend: { ...plotSettings.legend,
        x: draft.position.left / draft.surface.width * 100,
        y: draft.position.top / draft.surface.height * 100,
        positionMode: 'free',
        ...(draft.kind === 'resize' ? {
          width: draft.size.width / draft.surface.width * 100,
          height: draft.size.height / draft.surface.height * 100,
          sizeMode: 'manual',
        } : {}),
      } });
      setLegendPosition(undefined);
      setLegendSize(undefined);
    }
  };

  const resetLegendLayout = () => {
    setLegendPosition(undefined);
    setLegendSize(undefined);
    if (plotSettings && onPlotSettingsChange) {
      onPlotSettingsChange({ ...plotSettings, showLegend: true, legend: { ...plotSettings.legend, positionMode: 'right', sizeMode: 'auto', x: 76, y: 4 } });
    }
  };
  const setAllSeriesVisibility = (nextVisible: boolean) => {
    if (trajectories?.length) {
      const nextMap: Record<string, boolean> = {};
      for (const pathItem of built.paths) nextMap[pathItem.id] = nextVisible;
      setVisible(prev => ({ ...prev, ...nextMap }));
      return;
    }
    if (plotSettings && onPlotSettingsChange) {
      onPlotSettingsChange({ ...plotSettings, series: plotSettings.series.map(item => ({ ...item, visible: nextVisible })) });
    } else {
      const nextMap: Record<string, boolean> = {};
      for (const pathItem of built.paths) nextMap[pathItem.id] = nextVisible;
      setVisible(prev => ({ ...prev, ...nextMap }));
    }
  };
  const telemetryNumber = (id: string, sampleId?: unknown) => historyTelemetryId(
    availableAxes.find(axis => axis.variableId === id)?.reference?.telemetryId || seriesSettings(id)?.reference.telemetryId,
    sampleId, id);
  const calloutParts = (hit: PlotPointHit, detail = exactDetail(hit.key)) => {
    const seriesMeta = built.paths.find(item => item.id === hit.variableId);
    const name = seriesMeta?.name ?? hit.variableId;
    const av = hit.point.axisValues;
    const telemetryId = av ? undefined : telemetryNumber(hit.variableId, hit.point.sampleIdentity?.telemetryId);
    const mode = modeForSeries(hit.variableId);
    const unit = mode !== 'raw' && seriesMeta?.unit && seriesMeta.unit.toLocaleLowerCase() !== 'code' ? seriesMeta.unit : '';
    const color = seriesMeta?.color ?? '#0b57d0';
    const [exactValue, exactTime] = detail?.value?.split('\n') ?? [];
    const timeText = exactTime || formatReceiveTime(hit.point.receiveNs, 3);
    const reading = hit.point.denseStateActivity ? denseStateActivityText(hit.point)
      : exactValue || historyReading(hit.point, mode);
    const formatted = formatCalloutValue((hit.point.bucketProjection ? '≈ ' : '') + reading, 20, mode === 'raw');
    const trajectory = explicitTrajectory(hit.variableId) ?? byId.get(hit.variableId)?.trajectory;
    const ids = [trajectory?.xId || xVariable, trajectory?.yId || (av?.z ? yVariable : hit.variableId), trajectory?.zId || zVariable];
    const axes = av ? (av.z ? [av.x, av.y, av.z] : [av.x, av.y]) : undefined;
    const pairedIds = axes?.map((axis, i) => telemetryNumber(String(axis.sampleIdentity?.telemetryId || ids[i] || '')));
    const paired = axes?.map((axis, i) => {
      const exact = detail?.paired?.[i];
      if (exact && exact !== '无值') return exact;
      const axisMode = [trajectory?.xValueMode, trajectory?.yValueMode, trajectory?.zValueMode][i] || modeForSeries(ids[i]!);
      return historyReading({ ...axis, engineering: axis.engineering || axis.value }, axisMode);
    });
    return { name, telemetryId, unit, color, timeText, pairedIds, paired,
      valueText: formatted.display, fullValueText: formatted.full, valueTruncated: formatted.truncated };
  };
  const copyHitTimeAndValue = async (hit: PlotPointHit) => {
    const detail = exactDetail(hit.key) ?? await readDetail(hit, new AbortController().signal);
    const info = calloutParts(hit, detail);
    let text = formatCompactCalloutText(info.name, info.telemetryId, info.timeText, info.fullValueText, info.unit);
    if (info.paired) {
      const rows = info.paired.map((value, i) => 'XYZ'[i] + (info.pairedIds?.[i] ? ' ' + info.pairedIds[i] : '') + ': ' + value);
      text = info.name + '\n' + info.timeText + '\n' + rows.join('\n');
    }
    try {
      await navigator.clipboard?.writeText(text);
      onNotify?.('已复制数据点时间和值。');
    } catch {
      onNotify?.('无法访问剪贴板。');
    }
  };
  const referenceRange = (axis: PlotReferenceLine['axis']) => axis === 'x' ? built.xBounds
    : axis === 'right' ? built.rightBounds ?? built.yBounds : built.yBounds;
  const referenceCoordinate = (line: PlotReferenceLine) => {
    if (!historyReferenceApplies(line, mode)) return undefined;
    const vertical = line.axis === 'x';
    const timeNs = vertical && built.timeOrigin !== undefined ? readNs(line.timeNs) : undefined;
    const value = timeNs !== undefined && built.timeOrigin !== undefined
      ? Number(timeNs - built.timeOrigin) / 1e9 : line.value;
    const range = referenceRange(line.axis);
    if (!Number.isFinite(value) || value < range[0] || value > range[1]) return undefined;
    return vertical ? scale(value, range, SVG.left, SVG.left + innerWidth)
      : scale(value, range, SVG.top, SVG.top + innerHeight, true);
  };
  const referenceAtCoordinate = (line: PlotReferenceLine, coordinate: number): PlotReferenceLine => {
    const [min, max] = referenceRange(line.axis);
    const vertical = line.axis === 'x';
    const [start, size] = vertical ? [SVG.left, innerWidth] : [SVG.top, innerHeight];
    const ratio = Math.min(1, Math.max(0, (coordinate - start) / Math.max(size, 1)));
    const value = min + (vertical ? ratio : 1 - ratio) * (max - min);
    if (!Number.isFinite(value)) return line;
    const offsetNs = Math.round(value * 1e9);
    const timeNs = vertical && built.timeOrigin !== undefined && Number.isFinite(offsetNs)
      ? (built.timeOrigin + BigInt(offsetNs)).toString() : undefined;
    const axisName = vertical ? 'X' : line.axis === 'right' ? '右轴' : 'Y';
    const label = timeNs ? formatReceiveTime(timeNs, 3).slice(11) : `${axisName} = ${labelTick(value)}`;
    return { ...line, value, timeNs, label };
  };
  const addReferenceAtSvgX = (svgX: number) => {
    if (!plotSettings || !onPlotSettingsChange || mode === 'xyz') return;
    const line = referenceAtCoordinate({
      id: globalThis.crypto?.randomUUID?.() ?? `ref-${Date.now()}-${plotSettings.referenceLines.length}`,
      axis: 'x', value: 0, label: '', plotType: mode,
    }, svgX);
    onPlotSettingsChange({
      ...plotSettings,
      referenceLines: [...plotSettings.referenceLines, line],
    });
    onNotify?.(`已添加辅助线（${line.label}）。`);
  };
  const hitReferenceLineAtSvg = (svgX: number, svgY: number) => {
    if (!plotSettings?.referenceLines.length || mode === 'xyz') return undefined;
    if (svgX < SVG.left || svgX > SVG.left + innerWidth || svgY < SVG.top || svgY > SVG.top + innerHeight) return undefined;
    for (let index = plotSettings.referenceLines.length - 1; index >= 0; --index) {
      const line = plotSettings.referenceLines[index]!;
      const coordinate = referenceCoordinate(line);
      if (coordinate === undefined) continue;
      const pointerCoordinate = line.axis === 'x' ? svgX : svgY;
      if (Math.abs(pointerCoordinate - coordinate) <= 8) return { line, coordinate, pointerCoordinate };
    }
    return undefined;
  };
  const resetReferenceDrag = () => {
    if (draggingReference.current?.line.axis === 'x') onReferencePreview?.();
    draggingReference.current = undefined;
    setReferencePreview(undefined);
    setDragVisual('idle');
  };
  const referenceLabelWidth = Math.min(230, innerWidth);
  const referenceLabelSize = { width: referenceLabelWidth, height: REFERENCE_LABEL_HEIGHT };
  const referencePlotSize = { width: innerWidth, height: innerHeight };
  const referenceLabelPoint = (event: React.PointerEvent<SVGGElement>) => {
    const svg = event.currentTarget.ownerSVGElement;
    return svg ? {
      x: pointX({ clientX: event.clientX, currentTarget: svg }),
      y: pointY({ clientY: event.clientY, currentTarget: svg }),
    } : undefined;
  };
  const startReferenceLabel = (event: React.PointerEvent<SVGGElement>, lineId: string, seriesId: string, x: number, y: number) => {
    if (event.button !== 0 || !onPlotSettingsChange) return;
    event.stopPropagation();
    if (referenceLabelDrag.current || draggingReference.current || chartPointer.current) return;
    const point = referenceLabelPoint(event);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    referenceLabelDrag.current = { pointerId: event.pointerId, lineId, seriesId,
      startX: event.clientX, startY: event.clientY, offsetX: point.x - x, offsetY: point.y - y };
    clearHover();
    event.preventDefault();
  };
  const nextReferenceLabelPosition = (event: React.PointerEvent<SVGGElement>): ReferenceLabelDragPosition | undefined => {
    const drag = referenceLabelDrag.current;
    if (!drag || event.pointerId !== drag.pointerId
        || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < PLOT_ITEM_DRAG_THRESHOLD) return;
    const point = referenceLabelPoint(event);
    if (!point) return;
    const fitted = fitLegendPosition({
      left: point.x - drag.offsetX - SVG.left,
      top: point.y - drag.offsetY - SVG.top,
    }, referenceLabelSize, referencePlotSize);
    return { lineId: drag.lineId, seriesId: drag.seriesId,
      position: { x: fitted.left / innerWidth, y: fitted.top / innerHeight } };
  };
  const moveReferenceLabel = (event: React.PointerEvent<SVGGElement>) => {
    event.stopPropagation();
    const next = nextReferenceLabelPosition(event);
    if (next) setReferenceLabelPreview(next);
  };
  const finishReferenceLabel = (event: React.PointerEvent<SVGGElement>, cancelled = false) => {
    if (referenceLabelDrag.current?.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const next = cancelled ? undefined : nextReferenceLabelPosition(event);
    referenceLabelDrag.current = undefined;
    setReferenceLabelPreview(undefined);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!next || !plotSettings || !onPlotSettingsChange
        || !plotSettings.referenceLines.some(line => line.id === next.lineId)) return;
    onPlotSettingsChange({ ...plotSettings, referenceLines: plotSettings.referenceLines.map(line =>
      line.id === next.lineId
        ? { ...line, labelPositions: { ...line.labelPositions, [next.seriesId]: next.position } } : line) });
  };
  const referenceCurveReadouts = (coordinate: number, line: PlotReferenceLine) => {
    const offsetNs = Math.round(line.value * 1e9);
    const atNs = built.timeOrigin === undefined ? undefined
      : readNs(line.timeNs) ?? (Number.isFinite(offsetNs) ? built.timeOrigin + BigInt(offsetNs) : undefined);
    return built.paths.filter(path => isSeriesVisible(path.id)).map(path => {
      const modeForValue = modeForSeries(path.id);
      const state = mode === 'step' || path.isState || seriesSettings(path.id)?.style === 'step';
      const activity = path.activityBands.find(band => band.x <= coordinate && coordinate <= band.x + band.width);
      const candidate = historyReferenceSample(path.points, coordinate, path.monotonicX !== false, Boolean(state));
      let anchor = activity?.anchor ?? candidate;
      if (atNs !== undefined && built.timeOrigin !== undefined && path.isolatedSamples?.count && !activity) {
        const samples = path.isolatedSamples;
        const index = nearestIsolatedIndex(samples, atNs);
        if (index >= 0) {
          const isolatedX = Number(samples.originNs - built.timeOrigin) + samples.timeOffsetsNs[index]!;
          const screenX = scale(isolatedX / 1e9, built.xBounds, SVG.left, SVG.left + innerWidth);
          if (Math.abs(screenX - coordinate) <= 8 && (!candidate || Math.abs(screenX - coordinate) < Math.abs(candidate.x - coordinate))) {
            const values = modeForValue === 'raw' ? samples.raw : samples.engineering;
            if (Number.isFinite(values[index])) {
              const range = path.axis === 'right' ? built.rightBounds ?? built.yBounds : built.yBounds;
              anchor = { x: screenX, y: scale(values[index]!, range, SVG.top, SVG.top + innerHeight, true),
                source: samples.pointAt(index) };
            }
          }
        }
      }
      const sample = anchor?.source;
      const telemetryId = telemetryNumber(path.id, sample?.sampleIdentity?.telemetryId);
      const name = telemetryId && telemetryId !== path.name ? `${path.name} (${telemetryId})` : path.name;
      const axisValue = sample?.axisValues?.y;
      const raw = axisValue?.raw ?? sample?.raw;
      const engineering = axisValue?.engineering ?? sample?.engineering ?? sample?.display;
      const enumeration = sample && !sample.axisValues ? historyStateText(sample) : undefined;
      const numberText = modeForValue === 'raw' || path.isState ? raw ?? engineering : engineering;
      const unit = sample && modeForValue !== 'raw' && !path.isState && path.unit.toLowerCase() !== 'code' ? path.unit : '';
      const exactValue = sample?.denseStateActivity ? denseStateActivityText(sample) : sample
        ? String(numberText ?? axisValue?.value ?? '无值') : '缺失或位于数据断点';
      const reading = formatCalloutValue(sample?.bucketProjection ? `≈ ${exactValue}` : exactValue, 25, modeForValue === 'raw' || path.isState);
      const decorate = (text: string) => (enumeration && !sample?.denseStateActivity
        ? (sample?.bucketProjection ? '≈ ' : '') + enumeration : text) + (unit ? ' ' + unit : '');
      const timeText = sample ? formatReceiveTime(axisValue?.timeNs ?? sample.receiveNs, 3) : '—';
      return { id: path.id, name, heading: referenceHeading(path.name, telemetryId, referenceLabelWidth - 16),
        color: path.color, anchor, timeText, value: decorate(reading.display), exactValue: decorate(reading.full) };
    });
  };
  const fitPlotLocally = () => {
    if (onFitAll) { onFitAll(); return; }
    if (mode === 'xyz') {
      xyzPanDraft.current = { x: 0, y: 0 }; setXyzPanOffset(xyzPanDraft.current); onCameraPanChange?.(xyzPanDraft.current);
      cameraDegreesDraft.current = cameraInitialDegrees.current;
      updateCamera(cameraInitial.current, true, cameraInitialDegrees.current); return;
    }
    if (mode === 'xy') {
      if (plotSettings && onPlotSettingsChange) onPlotSettingsChange({ ...plotSettings, axes: {
        ...plotSettings.axes,
        x: { ...plotSettings.axes.x, automatic: true, min: undefined, max: undefined },
        y: { ...plotSettings.axes.y, automatic: true, min: undefined, max: undefined },
        right: { ...plotSettings.axes.right, automatic: true, min: undefined, max: undefined },
      } });
      return;
    }
    const lower = readNs(fullFromNs), upper = readNs(fullToNs);
    if (timeNavigation && lower !== undefined && upper !== undefined) {
      if (plotSettings && onPlotSettingsChange) onPlotSettingsChange({ ...plotSettings, axes: {
        ...plotSettings.axes,
        x: { ...plotSettings.axes.x, automatic: true, min: undefined, max: undefined },
        left: { ...plotSettings.axes.left, automatic: true, min: undefined, max: undefined },
        right: { ...plotSettings.axes.right, automatic: true, min: undefined, max: undefined },
      } });
      publishWindow(lower, upper);
    }
  };
  const hitTestAtClient = (svgEl: SVGSVGElement, clientX: number, clientY: number): PlotPointHit | undefined => {
    const rect = svgEl.getBoundingClientRect();
    const scaleX = rect.width / Math.max(plotWidth, 1);
    const scaleY = rect.height / Math.max(plotHeight, 1);
    const cursorX = (clientX - rect.left) / Math.max(rect.width, 1) * plotWidth;
    const cursorY = (clientY - rect.top) / Math.max(rect.height, 1) * plotHeight;
    if (cursorX < SVG.left || cursorX > SVG.left + innerWidth
        || cursorY < SVG.top || cursorY > SVG.top + innerHeight || !built.paths.length) {
      return undefined;
    }
    let nearest: { point: XYPoint; seriesId: string; distance: number; xyzIndex?: number } | undefined;
    for (const series of built.paths) {
      const isolated = series.isolatedSamples;
      if (!isSeriesVisible(series.id) || (!series.points.length && !isolated?.count && !series.xyzSourcePoints?.length)) continue;
      if (mode === 'xyz' && series.xyzScreenX && series.xyzScreenY && series.xyzSourcePoints) {
        for (let index = 0; index < series.xyzSourcePoints.length; ++index) {
          const source = series.xyzSourcePoints[index]?.source;
          if (!source) continue;
          const x = series.xyzScreenX[index]!, y = series.xyzScreenY[index]!;
          if (x < SVG.left || x > SVG.left + innerWidth || y < SVG.top || y > SVG.top + innerHeight) continue;
          const dxCss = (x - cursorX) * scaleX, dyCss = (y - cursorY) * scaleY;
          if (!isWithinHoverRadius(dxCss, dyCss)) continue;
          const distance = Math.hypot(dxCss, dyCss);
          if (!nearest || distance < nearest.distance) nearest = { point: { source, x, y }, seriesId: series.id, distance, xyzIndex: index };
        }
        continue;
      }
      const range = windowDraft.current;
      if (isolated && (mode === 'time' || mode === 'step') && range && isolated.count > 0) {
        const originNs = windowStart ?? range.from;
        const originOffsetNs = Number(isolated.originNs - originNs);
        const yRange = series.axis === 'right' ? built.rightBounds ?? built.yBounds : built.yBounds;
        const useRaw = modeForSeries(series.id) === 'raw';
        const isolatedY = useRaw ? isolated.raw : isolated.engineering;
        const targetNs = range.from + (range.to - range.from) * timeFactor(cursorX) / 1_000_000n;
        const center = nearestIsolatedIndex(isolated, targetNs);
        const testIsolated = (sampleIndex: number): boolean => {
          const xValue = (originOffsetNs + isolated.timeOffsetsNs[sampleIndex]!) / 1_000_000_000;
          const screenX = scale(xValue, built.xBounds, SVG.left, SVG.left + innerWidth);
          const dxCss = (screenX - cursorX) * scaleX;
          if (Math.abs(dxCss) > PLOT_HOVER_MAX_DISTANCE_PX) return false;
          const yValue = isolatedY[sampleIndex]!;
          if (!Number.isFinite(yValue)) return true;
          const screenY = scale(yValue, yRange, SVG.top, SVG.top + innerHeight, true);
          const dyCss = (screenY - cursorY) * scaleY;
          if (!isWithinHoverRadius(dxCss, dyCss)) return true;
          const distance = Math.hypot(dxCss, dyCss);
          if (!nearest || distance < nearest.distance) {
            nearest = { point: { source: isolated.pointAt(sampleIndex), x: screenX, y: screenY }, seriesId: series.id, distance };
          }
          return true;
        };
        for (let sampleIndex = center; sampleIndex >= 0; --sampleIndex) {
          if (!testIsolated(sampleIndex)) break;
        }
        for (let sampleIndex = center + 1; sampleIndex < isolated.count; ++sampleIndex) {
          if (!testIsolated(sampleIndex)) break;
        }
        if (series.isolatedOnly) continue;
      }
      const candidate = findNearestTimeSeriesPoint(
        series.points, cursorX, cursorY, scaleX, scaleY,
        { monotonicX: (mode === 'time' || mode === 'step') && series.monotonicX !== false },
      );
      if (candidate && (!nearest || candidate.distance < nearest.distance)) {
        nearest = { point: candidate.point, seriesId: series.id, distance: candidate.distance };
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
        if (cursorX < band.x || cursorX > band.x + band.width) continue;
        const dyBand = cursorY < band.y ? band.y - cursorY : cursorY > band.y + band.height ? cursorY - (band.y + band.height) : 0;
        const dyCss = dyBand * scaleY;
        if (dyCss > PLOT_HOVER_MAX_DISTANCE_PX) continue;
        if (!nearest || dyCss <= nearest.distance) nearest = { point: band.anchor, seriesId: series.id, distance: dyCss };
      }
    }
    if (!nearest) return undefined;
    return {
      point: nearest.point.source,
      variableId: nearest.seriesId,
      screenX: nearest.point.x,
      screenY: nearest.point.y,
      xyzIndex: nearest.xyzIndex,
      key: JSON.stringify([nearest.seriesId, sampleKey(nearest.point.source)]),
    };
  };
  // Retained hits keep the sample identity. Their original pixels go stale after zoom, resize or rotation.
  const currentAnchor = (hit: PlotPointHit): PlotPoint2D | undefined => {
    const path = built.paths.find(item => item.id === hit.variableId);
    if (!path || !isSeriesVisible(path.id)) return;
    if (hit.xyzIndex !== undefined) {
      const i = hit.xyzIndex, source = path.xyzSourcePoints?.[i]?.source;
      if (!source || (source !== hit.point && sampleKey(source) !== sampleKey(hit.point))) return;
      const x = path.xyzScreenX?.[i], y = path.xyzScreenY?.[i];
      if (x !== undefined && y !== undefined && isInsidePlot(x, y)) return { x, y };
      return;
    }
    if (hit.point.denseStateActivity) {
      const key = sampleKey(hit.point);
      return path.activityBands.find(band => sampleKey(band.anchor.source) === key)?.anchor;
    }
    if (built.timeOrigin !== undefined) {
      const x = relativeTime(hit.point.receiveNs, built.timeOrigin);
      const y = plotPointNumber(hit.point, modeForSeries(path.id), path.isState);
      const range = path.axis === 'right' ? built.rightBounds ?? built.yBounds : built.yBounds;
      if (x === undefined || y === undefined || x < built.xBounds[0] || x > built.xBounds[1]
          || y < range[0] || y > range[1]) return;
      return { x: scale(x, built.xBounds, SVG.left, SVG.left + innerWidth),
        y: scale(y, range, SVG.top, SVG.top + innerHeight, true) };
    }
    const point = path.points.find(item => item.source === hit.point);
    if (point && isInsidePlot(point.x, point.y)) return point;
  };
  const selectedAnchor = selectedPoint && currentAnchor(selectedPoint);
  const updateHoverAt = (svg: SVGSVGElement, clientX: number, clientY: number) => {
    lastPointer.current = { x: clientX, y: clientY };
    const x = pointX({ currentTarget: svg, clientX }), y = pointY({ currentTarget: svg, clientY });
    const referenceHit = onPlotSettingsChange ? hitReferenceLineAtSvg(x, y) : undefined;
    setHoverRefLine(referenceHit ? (referenceHit.line.axis === 'x' ? 'ref-x' : 'ref-y') : undefined);
    if (!isInsidePlot(x, y)) { clearHover(); return; }
    const hit = hitTestAtClient(svg, clientX, clientY);
    if (referenceLinked && built.timeOrigin !== undefined && (mode === 'time' || mode === 'step')) {
      const timeNs = hit?.point.receiveNs ?? referenceAtCoordinate({ id: '', axis: 'x', value: 0, label: '' }, x).timeNs;
      onReferenceTimeChange?.(timeNs);
    }
    if ((hit?.key ?? '') === hoverKey.current) return;
    hoverKey.current = hit?.key ?? '';
    setHover(hit);
  };
  const restoreHoverAt = (svg: SVGSVGElement, clientX: number, clientY: number) => {
    const target = document.elementFromPoint(clientX, clientY);
    if (target?.closest('.vh-plot-svg') === svg && !target.closest('.vh-reference-readout')) updateHoverAt(svg, clientX, clientY);
  };
  const cancelPointer = (id: number) => {
    if (draggingReference.current?.pointerId === id) {
      resetReferenceDrag();
      setHoverRefLine(undefined);
      const target = surface.current?.querySelector<SVGSVGElement>('.vh-plot-svg');
      if (target?.hasPointerCapture(id)) target.releasePointerCapture(id);
    }
    if (chartPointer.current?.id === id) endChartPointer(true);
  };
  const handleGestureInterrupt = useRef<(event: KeyboardEvent | FocusEvent) => void>();
  handleGestureInterrupt.current = event => {
    if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'Escape') return;
    const pointer = chartPointer.current, reference = draggingReference.current;
    if (pointer) {
      cancelPointer(pointer.id);
      const position = lastPointer.current;
      if (event.type === 'keydown' && position) restoreHoverAt(pointer.target, position.x, position.y);
    }
    if (reference) cancelPointer(reference.pointerId);
    if (boxZoom && !pointer?.tool) onBoxZoomEnd?.();
  };
  useEffect(() => {
    const interrupt = (event: KeyboardEvent | FocusEvent) => handleGestureInterrupt.current?.(event);
    window.addEventListener('keydown', interrupt);
    window.addEventListener('blur', interrupt);
    return () => {
      window.removeEventListener('keydown', interrupt);
      window.removeEventListener('blur', interrupt);
      stopHoldTimer();
    };
  }, []);
  useEffect(() => {
    if (chartPointer.current) endChartPointer(true);
  }, [mode, windowStart, windowEnd, plotWidth, plotHeight]);
  useEffect(() => {
    if (!boxZoom && chartPointer.current?.tool) endChartPointer(true);
  }, [boxZoom]);
  const handleContextMenu = (event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault();
    const svgEl = surface.current?.querySelector<SVGSVGElement>('.vh-plot-svg');
    const svgBounds = svgEl?.getBoundingClientRect();
    if (!svgBounds) return;
    const target = event.target as Element | null;
    const menuWidth = 210;
    const menuHeight = 290;
    const left = Math.max(8, Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8)));
    const top = Math.max(44, Math.min(event.clientY, Math.max(44, window.innerHeight - menuHeight - 8)));
    const svgX = (event.clientX - svgBounds.left) / Math.max(svgBounds.width, 1) * plotWidth;
    const svgY = (event.clientY - svgBounds.top) / Math.max(svgBounds.height, 1) * plotHeight;
    const pinnedEl = target?.closest('[data-pinned-id]');
    if (pinnedEl) {
      const pinnedId = pinnedEl.getAttribute('data-pinned-id') ?? undefined;
      const item = pinnedLabels.find(label => label.id === pinnedId);
      setContextMenu({ left, top, kind: 'pinned', pinnedId, hit: item?.hit, svgX, svgY });
      return;
    }
    const legendEl = target?.closest('.vh-plot-legend');
    if (legendEl) {
      const seriesEl = target?.closest('[data-legend-series-id]');
      const seriesId = seriesEl?.getAttribute('data-legend-series-id') ?? undefined;
      setContextMenu({ left, top, kind: 'legend', seriesId, svgX, svgY });
      return;
    }
    if (mode !== 'xyz' && target?.closest('.vh-plot-svg')) {
      if (svgY > SVG.top + innerHeight && svgX >= SVG.left - 12 && svgX <= SVG.left + innerWidth + 12) {
        setContextMenu({ left, top, kind: 'axis', axis: 'x', svgX, svgY });
        return;
      }
      if (svgX < SVG.left && svgY >= SVG.top - 10 && svgY <= SVG.top + innerHeight + 10) {
        setContextMenu({ left, top, kind: 'axis', axis: mode === 'xy' ? 'y' : 'left', svgX, svgY });
        return;
      }
      if (built.showRightAxis && svgX > SVG.left + innerWidth && svgY >= SVG.top - 10 && svgY <= SVG.top + innerHeight + 10) {
        setContextMenu({ left, top, kind: 'axis', axis: 'right', svgX, svgY });
        return;
      }
    }
    const refLineId = hitReferenceLineAtSvg(svgX, svgY)?.line.id;
    setContextMenu({ left, top, kind: 'canvas', refLineId, hit: hover ?? selectedPoint, svgX, svgY });
  };

  return <section ref={surface} className="vh-plot" aria-label={title} onContextMenu={handleContextMenu}>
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
      {mode === 'xyz' && !trajectories?.length && <div className="vh-plot-xyz">
        <label>X<select aria-label="XYZ X 轴变量" value={xVariable} onChange={event => updateAxis('xId',event.target.value)}>{availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}</select></label>
        <label>Y<select aria-label="XYZ Y 轴变量" value={yVariable} onChange={event => updateAxis('yId',event.target.value)}>{availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}</select></label>
        <label>Z<select aria-label="XYZ Z 轴变量" value={zVariable} onChange={event => updateAxis('zId',event.target.value)}>{availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}</select></label>
      </div>}
      <span>{data.series.length} 个变量</span>
    </header>}
    <svg className="vh-plot-svg" viewBox={`0 0 ${plotWidth} ${plotHeight}`} role="img" aria-label={title}
      data-drag-visual={dragVisual !== 'idle' ? dragVisual : hoverRefLine ?? (boxZoom && mode !== 'xyz' ? 'box' : '')}
      data-plot-client-width={plotWidth} data-plot-client-height={plotHeight}
      data-plot-rect-left={SVG.left} data-plot-rect-top={SVG.top}
      data-plot-rect-width={innerWidth} data-plot-rect-height={innerHeight}
      data-xyz-camera-yaw={mode === 'xyz' ? camera.yaw : ''}
      data-xyz-camera-pitch={mode === 'xyz' ? camera.pitch : ''}
      data-xyz-camera-zoom={mode === 'xyz' ? camera.zoom : ''}
      data-rendered-axis-x-min={String(built.xBounds[0])} data-rendered-axis-x-max={String(built.xBounds[1])}
      data-rendered-axis-y-min={String(built.yBounds[0])} data-rendered-axis-y-max={String(built.yBounds[1])}
      data-rendered-axis-right-min={built.rightBounds ? String(built.rightBounds[0]) : ''}
      data-rendered-axis-right-max={built.rightBounds ? String(built.rightBounds[1]) : ''}
      data-rendered-axis-z-min={built.zBounds ? String(built.zBounds[0]) : ''}
      data-rendered-axis-z-max={built.zBounds ? String(built.zBounds[1]) : ''}
      onWheel={event => {
        if (chartPointer.current || draggingReference.current || referenceLabelDrag.current) return;
        if (mode === 'xyz' && event.deltaY) {
          updateCamera({ ...camera, zoom: Math.max(.1, Math.min(20, camera.zoom * pairedWheelFactor(event.nativeEvent))) });
          return;
        }
        if (mode === 'xy' && event.deltaY) {
          commitXYWheel(event);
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
      onPointerLeave={event => {
        if (chartPointer.current?.id === event.pointerId || draggingReference.current?.pointerId === event.pointerId) return;
        setHoverRefLine(undefined);
        clearHover();
      }}
      onPointerMove={event => {
        const referenceDrag = draggingReference.current;
        if (referenceDrag) {
          if (event.pointerId !== referenceDrag.pointerId || !(event.buttons & 1)) return;
          const coordinate = referenceDrag.line.axis === 'x' ? pointX(event) : pointY(event);
          const next = referenceAtCoordinate(referenceDrag.line, coordinate - referenceDrag.offset);
          setReferencePreview(next);
          if (referenceLinked && next.timeNs) onReferencePreview?.(next);
          return;
        }
        const pointer = chartPointer.current;
        if (!pointer) {
          if (!event.buttons) updateHoverAt(event.currentTarget, event.clientX, event.clientY);
          return;
        }
        if (pointer.id !== event.pointerId) return;
        if (!(event.buttons & (pointer.button === 0 ? 1 : 4))) {
          if (event.nativeEvent.isTrusted) cancelPointer(pointer.id);
          return;
        }
        lastPointer.current = { x: event.clientX, y: event.clientY };
        const orbit = cameraDrag.current;
        if (orbit) {
          const dx = event.clientX - orbit.x, dy = event.clientY - orbit.y;
          if (Math.hypot(dx, dy) < 5 && !orbit.moved) return;
          orbit.moved = true;
          const angles = rotateHistoryPlotView3D(orbit.azimuth, orbit.elevation, dx, dy);
          cameraDegreesDraft.current = angles;
          scheduleCameraPreview({ yaw: angles.azimuth * Math.PI / 180,
            pitch: angles.elevation * Math.PI / 180, zoom: cameraDraft.current.zoom });
          return;
        }
        if (dragMode.current === 'panXYZ') {
          panXYZAt(pointX(event), pointY(event));
        } else if (dragMode.current === 'panXY') {
          panXYAt(pointX(event), pointY(event));
        } else if (dragMode.current === 'pending' || dragMode.current === 'box') {
          updateBoxGesture(event, pointer);
        }
      }}
      onPointerDown={event => {
        if (chartPointer.current || draggingReference.current || referenceLabelDrag.current || !event.isPrimary
            || (event.button !== 0 && event.button !== 1)) return;
        const x = pointX(event), y = pointY(event);
        if (event.button === 0) {
          const referenceHit = onPlotSettingsChange ? hitReferenceLineAtSvg(x, y) : undefined;
          if (referenceHit) {
            const { line, coordinate, pointerCoordinate } = referenceHit;
            event.currentTarget.setPointerCapture(event.pointerId);
            draggingReference.current = { line, pointerId: event.pointerId, offset: pointerCoordinate - coordinate, start: pointerCoordinate };
            setDragVisual(line.axis === 'x' ? 'ref-x' : 'ref-y');
            clearHover();
            event.preventDefault();
            return;
          }
        }
        if (!isInsidePlot(x, y)) return;
        const canBox = mode === 'xy' || timeNavigation;
        if (event.button === 1 && !canBox && mode !== 'xyz') return;
        const pointer: PlotPointer = {
          id: event.pointerId, button: event.button, target: event.currentTarget,
          x: event.clientX, y: event.clientY, pressedAt: event.timeStamp,
          tool: event.button === 0 && canBox && boxZoom,
        };
        chartPointer.current = pointer;
        clearHover();
        lastPointer.current = { x: event.clientX, y: event.clientY };
        setHoverRefLine(undefined);
        if (mode === 'xyz' && event.button === 0 && !event.shiftKey) {
          const angles = { azimuth: plotSettings?.view3d.azimuth ?? camera.yaw * 180 / Math.PI,
            elevation: plotSettings?.view3d.elevation ?? camera.pitch * 180 / Math.PI };
          cameraDegreesDraft.current = angles;
          cameraDrag.current = { x: event.clientX, y: event.clientY, ...angles };
        } else if (canBox || mode === 'xyz') {
          dragStart.current = x;
          dragStartY.current = y;
          dragRange.current = timeNavigation ? windowDraft.current : undefined;
          dragAxisOrigin.current = { x: built.xBounds, y: built.yBounds,
            right: built.showRightAxis ? built.rightBounds ?? built.yBounds : undefined,
            pan: mode === 'xyz' ? xyzPanDraft.current : undefined };
          if (mode === 'xyz' || event.button === 1) {
            dragMode.current = mode === 'xyz' ? 'panXYZ' : mode === 'xy' ? 'panXY' : 'pan';
            setDragVisual('pan');
          } else if (pointer.tool) {
            armBox();
          } else {
            dragMode.current = 'pending';
            dragHoldTimer.current = window.setTimeout(() => {
              if (chartPointer.current !== pointer) return;
              armBox();
              const last = lastPointer.current;
              if (last) previewBox(pointer.target, last.x, last.y);
            }, HISTORY_BOX_HOLD_MS);
          }
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
      }}
      onPointerUp={event => {
        const referenceDrag = draggingReference.current;
        if (referenceDrag) {
          if (event.pointerId !== referenceDrag.pointerId || (event.buttons & 1)) return;
          const coordinate = referenceDrag.line.axis === 'x' ? pointX(event) : pointY(event);
          resetReferenceDrag();
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          const currentLine = plotSettings?.referenceLines.find(line => line.id === referenceDrag.line.id
            && line.axis === referenceDrag.line.axis);
          if (currentLine && plotSettings && onPlotSettingsChange && Math.abs(coordinate - referenceDrag.start) >= .5) {
            const next = referenceAtCoordinate(currentLine, coordinate - referenceDrag.offset);
            onPlotSettingsChange({ ...plotSettings,
              referenceLines: plotSettings.referenceLines.map(line => line === currentLine ? next : line) });
          }
          restoreHoverAt(event.currentTarget, event.clientX, event.clientY);
          return;
        }
        const pointer = chartPointer.current;
        if (!pointer || pointer.id !== event.pointerId || (event.buttons & (pointer.button === 0 ? 1 : 4))) return;
        const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
        const moved = Math.hypot(dx, dy);
        // Only clicks need the nearest sample. Avoid scanning large series before starting a drag.
        const clicked = pointer.button === 0 && !pointer.tool
          && isHistorySampleClick(moved, event.timeStamp - pointer.pressedAt);
        const selectPoint = () => setSelectedPoint(hitTestAtClient(pointer.target, pointer.x, pointer.y));
        const selection = updateBoxGesture(event, pointer);
        const x = pointX(event), y = pointY(event);
        const orbit = cameraDrag.current;
        if (orbit) {
          if (orbit.moved || moved >= 5) {
            const angles = rotateHistoryPlotView3D(orbit.azimuth, orbit.elevation, dx, dy);
            updateCamera({ yaw: angles.azimuth * Math.PI / 180, pitch: angles.elevation * Math.PI / 180,
              zoom: cameraDraft.current.zoom }, true, angles);
          } else if (clicked) selectPoint();
        } else if (selection) {
          commitPlotBox(selection);
        } else if (dragMode.current === 'panXY') {
          if (moved >= 5) {
            panXYAt(x, y);
            commitAxisPreview(axisRangeDraft.current);
          }
        } else if (dragMode.current === 'panXYZ') {
          if (moved >= 5) {
            panXYZAt(x, y);
            onCameraPanChange?.(xyzPanDraft.current);
          }
        } else if (dragMode.current === 'pan' && dragRange.current && dragAxisOrigin.current && moved >= 5) {
          const range = dragRange.current, origin = dragAxisOrigin.current;
          const delta = (range.to - range.from) * BigInt(Math.round(((dragStart.current ?? x) - x) / innerWidth * 1_000_000)) / 1_000_000n;
          const dy = y - (dragStartY.current ?? y);
          if (Math.abs(dy) > .5) {
            commitAxisPreview({ left: panRange(origin.y, -dy, innerHeight),
              right: origin.right ? panRange(origin.right, -dy, innerHeight) : undefined }, delta !== 0n);
          }
          if (delta !== 0n) publishWindow(range.from + delta, range.to + delta, true);
        } else if (clicked) {
          selectPoint();
        }
        endChartPointer();
        restoreHoverAt(event.currentTarget, event.clientX, event.clientY);
      }}
      onLostPointerCapture={event => {
        if (event.target === event.currentTarget) cancelPointer(event.pointerId);
      }}
      onPointerCancel={event => {
        if (event.target === event.currentTarget) cancelPointer(event.pointerId);
      }}
      onDoubleClick={event => {
        if (boxZoom) onBoxZoomEnd?.();
        const clickTarget = hitTestAtClient(event.currentTarget, event.clientX, event.clientY) ?? hover ?? selectedPoint;
        if (clickTarget) {
          const rect = event.currentTarget.getBoundingClientRect();
          const scaleX = rect.width / Math.max(plotWidth, 1);
          const scaleY = rect.height / Math.max(plotHeight, 1);
          const cx = pointX(event), cy = pointY(event);
          if (isWithinHoverRadius((clickTarget.screenX - cx) * scaleX, (clickTarget.screenY - cy) * scaleY)) {
            onInspect?.(clickTarget.point, clickTarget.variableId);
            return;
          }
        }
        hoverKey.current = '';
        setHover(undefined);
        setSelectedPoint(undefined);
        fitPlotLocally();
      }}>
      <rect x="0" y="0" width={plotWidth} height={plotHeight} fill="var(--vh-plot-bg, #ffffff)"/>
      <CommandBand labels={commandLabels} top={SVG.top} height={innerHeight} offset={commandLegendHeight}/>
      <defs><clipPath id={xyzClipId} clipPathUnits="userSpaceOnUse">
        <rect className="vh-xyz-plot-clip" data-xyz-plot-clip="true" x={SVG.left} y={SVG.top}
          width={innerWidth} height={innerHeight}/>
      </clipPath></defs>
      {mode !== 'xyz' && xTicks.map((tick, index) => {
        const x = scale(tick.value, built.xBounds, SVG.left, SVG.left + innerWidth);
        return <g key={index}><line x1={x} y1={SVG.top} x2={x} y2={SVG.top + innerHeight} stroke="var(--vh-plot-grid, #e5e9ef)" strokeDasharray="4 4"/>
          <text className="vh-plot-tick-x" x={x} y={SVG.top + innerHeight + 19}
            textAnchor={index === 0 ? 'start' : index === xTicks.length - 1 ? 'end' : 'middle'}>{tick.text}</text></g>;
      })}
      {mode !== 'xyz' && yTicks.map((tick, index) => {
        const y = scale(tick, built.yBounds, SVG.top, SVG.top + innerHeight, true);
        return <g key={index}><line x1={SVG.left} y1={y} x2={SVG.left + innerWidth} y2={y} stroke="var(--vh-plot-grid, #e5e9ef)" strokeDasharray="4 4"/>
          <text className="vh-plot-tick-y" x={SVG.left - 7} y={y + 4} textAnchor="end">{labelTick(tick)}</text></g>;
      })}
      {mode !== 'xyz' && built.showRightAxis && rightTicks.map((tick, index) => {
        const y = scale(tick, built.rightBounds ?? built.yBounds, SVG.top, SVG.top + innerHeight, true);
        return <text key={`right-${index}`} className="vh-plot-tick-right" x={SVG.left + innerWidth + 7}
          y={y + 4} textAnchor="start">{labelTick(tick)}</text>;
      })}
      {mode === 'xyz' && built.xyzGridFaces?.map(face => <polygon key={face.id} className="vh-xyz-grid-face"
        data-xyz-grid-face={face.id}
        points={face.points.map(point => `${point.x},${point.y}`).join(' ')}
        fill="var(--vh-xyz-frame-color)" fillOpacity={face.opacity} stroke="none" pointerEvents="none"/>)}
      {mode === 'xyz' && built.xyzGridLines?.map(line => <line key={line.id} className="vh-xyz-grid-line"
        data-xyz-grid-line={line.id}
        x1={line.start.x} y1={line.start.y} x2={line.end.x} y2={line.end.y}
        stroke="var(--vh-xyz-frame-color)" strokeOpacity={55 / 255} strokeWidth="1" pointerEvents="none"/>)}
      {mode === 'xyz' && built.xyzFrameLines?.map(line => <line key={line.id} className="vh-xyz-frame-line"
        data-xyz-frame-edge={line.id} data-xyz-frame-rear={line.rearEdge}
        x1={line.start.x} y1={line.start.y} x2={line.end.x} y2={line.end.y}
        stroke="var(--vh-xyz-frame-color)" strokeOpacity={(line.rearEdge ? 55 : 103) / 255}
        strokeWidth="1" pointerEvents="none"/>)}
      {mode === 'xyz' ? built.axes.map(axis => <g key={axis.id} data-xyz-axis={axis.id} data-xyz-axis-edge={axis.edgeIndex}>
        {axis.drawAxis && <line data-xyz-axis-line={axis.id} x1={axis.start.x} y1={axis.start.y}
          x2={axis.end.x} y2={axis.end.y} stroke={axis.color} strokeWidth="1.3" pointerEvents="none"/>}
        {axis.titleLabel && <text className="vh-xyz-axis-title" data-xyz-title={axis.id} data-xyz-title-text={axis.title}
          data-xyz-title-bounds={`${axis.titleLabel.bounds.x},${axis.titleLabel.bounds.y},${axis.titleLabel.bounds.width},${axis.titleLabel.bounds.height}`}
          x={axis.titleLabel.x} y={axis.titleLabel.y} textAnchor="middle" dominantBaseline="central"
          style={{ fill: axis.color }}>{axis.title}</text>}
        {axis.ticks.map(tick => <g key={tick.id} data-xyz-tick-value={String(tick.value)} data-xyz-tick-text={tick.text}>
          <line className="vh-xyz-axis-tick" x1={tick.markStart.x} y1={tick.markStart.y}
            x2={tick.markEnd.x} y2={tick.markEnd.y} stroke={axis.color} strokeWidth="1" pointerEvents="none"/>
          {tick.label && <text className="vh-xyz-axis-tick-label" data-xyz-tick-label={tick.text}
            x={tick.label.x} y={tick.label.y} textAnchor="middle" dominantBaseline="central"
            style={{ fill: axis.color }}>{tick.text}</text>}
        </g>)}
      </g>) : <g>
        <line x1={SVG.left} y1={SVG.top} x2={SVG.left} y2={SVG.top + innerHeight} stroke="var(--vh-plot-axis, #778395)"/>
        <line x1={SVG.left} y1={SVG.top + innerHeight} x2={SVG.left + innerWidth} y2={SVG.top + innerHeight} stroke="var(--vh-plot-axis, #778395)"/>
      </g>}
      {mode === 'xyz' && built.referencePaths.map(line => <g key={line.id} data-reference-line-id={line.id}>
        <path d={line.path} fill="#c35c24" fillOpacity=".08" stroke="#c35c24" strokeDasharray="5 4" pointerEvents="none"/>
        {line.label && <text x={SVG.left + 5} y={SVG.top + 13}>{line.label}</text>}
      </g>)}
      {built.paths.map(series => series.activityBands.length > 0 && isSeriesVisible(series.id) && <path key={`${series.id}:activity`}
        className="vh-state-activity" data-band-count={series.activityBands.length}
        d={activityBandPath(series.activityBands)} fill={series.color} fillOpacity=".24" stroke="none"/>)}
      {isolatedImages.left && <image className="vh-isolated-point-layer" href={isolatedImages.left} x={SVG.left} y={SVG.top}
        width={innerWidth} height={innerHeight} preserveAspectRatio="none" pointerEvents="none"/>}
      {isolatedImages.right && <image className="vh-isolated-point-layer" href={isolatedImages.right} x={SVG.left} y={SVG.top}
        width={innerWidth} height={innerHeight} preserveAspectRatio="none" pointerEvents="none"/>}
      <g clipPath={mode === 'xyz' ? `url(#${xyzClipId})` : undefined}>
        {built.paths.map((series, index) => <path key={series.id} data-series-id={series.id} d={isSeriesVisible(series.id) ? series.path : ''}
          fill="none" stroke={series.color || COLORS[index % COLORS.length]} strokeWidth={series.lineWidth ?? 1.8}
          strokeDasharray={dashForPattern(series.linePattern)} vectorEffect="non-scaling-stroke"/>)}
        {built.paths.map((series, index) => <path key={`${series.id}:isolated`}
          className="vh-isolated-samples" data-sample-count={series.points.length}
          d={isSeriesVisible(series.id) ? series.isolatedPath : ''} fill={series.color || COLORS[index % COLORS.length]} stroke="none"/>)}
        {mode === 'xyz' && built.paths.flatMap(series => isSeriesVisible(series.id)
          ? (series.xyzEndpointMarkers ?? []).map(marker => <circle key={marker.id} className="vh-xyz-endpoint"
            data-xyz-endpoint={marker.kind} data-xyz-trajectory-id={marker.trajectoryId}
            cx={marker.x} cy={marker.y} r="3.5" fill={marker.color} stroke="none" pointerEvents="none"/>)
          : [])}
        {hover && <g className="vh-plot-hover" data-xyz-hover-point={mode === 'xyz' ? 'true' : 'false'}>
          <circle cx={hover.screenX} cy={hover.screenY} r="4.5" fill="var(--vh-plot-bg, #ffffff)" stroke="#0b57d0" strokeWidth="2" pointerEvents="none"/></g>}
        {selectedAnchor && <circle className="vh-plot-selected" cx={selectedAnchor.x} cy={selectedAnchor.y}
          r="4.5" fill="#0b57d0" stroke="#ffffff" strokeWidth="1.5" pointerEvents="none"/>}
      </g>
      {changeMarkerX !== undefined && <line className="vh-change-marker-line" x1={changeMarkerX} y1={SVG.top}
        x2={changeMarkerX} y2={SVG.top + innerHeight} stroke="#d97706" strokeWidth="1.5" strokeDasharray="5 3" pointerEvents="none"/>}
      {referenceX !== undefined && <line className="vh-reference-line" x1={referenceX} y1={SVG.top}
        x2={referenceX} y2={SVG.top + innerHeight} stroke="#c35c24" strokeDasharray="3 3" pointerEvents="none"/>}
      {brush && <rect data-plot-zoom-brush="true" pointerEvents="none"
        className={mode === 'xy' ? 'vh-xy-zoom-brush' : undefined}
        x={Math.min(brush.fromX, brush.toX)} y={Math.min(brush.fromY, brush.toY)}
        width={Math.abs(brush.toX - brush.fromX)} height={Math.abs(brush.toY - brush.fromY)}
        fill="#3977c5" fillOpacity=".14" stroke="#2563eb" strokeDasharray="4 3"/>}
      {mode === 'xy' && <g><text className="vh-plot-axis-title-x" x={SVG.left + innerWidth / 2}
        y={plotHeight - 4} textAnchor="middle">{built.xLabel}</text>
        <text className="vh-plot-axis-title-y" x="14" y={SVG.top + innerHeight / 2}
          textAnchor="middle" transform={`rotate(-90 14 ${SVG.top + innerHeight / 2})`}>{built.yLabel}</text></g>}
      {(mode === 'time' || mode === 'step') && plotSettings?.axes.x.label && <text x={SVG.left + innerWidth / 2}
        y={plotHeight - 4} textAnchor="middle">{plotSettings.axes.x.label}</text>}
      {(mode === 'time' || mode === 'step') && plotSettings?.axes.left.label && <text x="14"
        y={SVG.top + innerHeight / 2} textAnchor="middle" transform={`rotate(-90 14 ${SVG.top + innerHeight / 2})`}>{plotSettings.axes.left.label}</text>}
      {(mode === 'time' || mode === 'step') && built.showRightAxis && plotSettings?.axes.right.label && <text
        x={plotWidth - 15} y={SVG.top + innerHeight / 2} textAnchor="middle"
        transform={`rotate(90 ${plotWidth - 15} ${SVG.top + innerHeight / 2})`}>{plotSettings.axes.right.label}</text>}
      {mode === 'xy' && built.showRightAxis && plotSettings?.axes.right.label && <text
        x={plotWidth - 15} y={SVG.top + innerHeight / 2} textAnchor="middle"
        transform={`rotate(90 ${plotWidth - 15} ${SVG.top + innerHeight / 2})`}>{plotSettings.axes.right.label}</text>}
      {(mode === 'time' || mode === 'step' || mode === 'xy') && plotSettings?.referenceLines.map(saved => {
        const preview = referencePreview ?? linkedReferencePreview;
        const line = preview?.id === saved.id ? { ...preview, labelPositions: saved.labelPositions } : saved;
        const isX = line.axis === 'x';
        const coordinate = referenceCoordinate(line);
        if (coordinate === undefined) return null;
        const right = SVG.left + innerWidth;
        const labelText = line.label || (line.axis === 'right' ? '右轴' : isX ? 'X' : 'Y') + ' = ' + labelTick(line.value);
        const closeToRight = coordinate > right - tickTextWidth(labelText) - 8 && coordinate > SVG.left + innerWidth / 2;
        const readouts = isX && !line.recordBoundary ? referenceCurveReadouts(coordinate, line) : [];
        const labelLeft = closeToRight || (line.recordBoundary === 'start' && coordinate > SVG.left + tickTextWidth(labelText) + 8);
        const cardWidth = referenceLabelWidth;
        const cardLeft = coordinate + cardWidth + 8 <= right ? coordinate + 8
          : Math.max(SVG.left, coordinate - cardWidth - 8);
        const maxRows = Math.max(0, Math.floor((innerHeight - 18) / REFERENCE_LABEL_STEP));
        const positioned = readouts.map((entry, index) => {
          const preview = referenceLabelPreview?.lineId === line.id && referenceLabelPreview.seriesId === entry.id
            ? referenceLabelPreview.position : undefined;
          const positions = line.labelPositions;
          const savedPosition = positions && Object.hasOwn(positions, entry.id) ? positions[entry.id] : undefined;
          const manual = preview ?? savedPosition;
          if (!manual) {
            const y = SVG.top + 16 + index * REFERENCE_LABEL_STEP;
            const anchor = entry.anchor;
            let x = cardLeft;
            if (anchor && anchor.y >= y - 4 && anchor.y <= y + REFERENCE_LABEL_HEIGHT + 4
                && anchor.x >= x - 4 && anchor.x <= x + cardWidth + 4) {
              if (anchor.x + 12 + cardWidth <= right) x = anchor.x + 12;
              else if (anchor.x - 12 - cardWidth >= SVG.left) x = anchor.x - 12 - cardWidth;
            }
            return { entry, visible: index < maxRows, x, y };
          }
          const fitted = fitLegendPosition({ left: manual.x * innerWidth, top: manual.y * innerHeight },
            referenceLabelSize, referencePlotSize);
          return { entry, visible: true, x: SVG.left + fitted.left, y: SVG.top + fitted.top };
        });
        const hiddenReadouts = positioned.filter(item => !item.visible);
        const shorten = (value: string) => fitPlotText(value, cardWidth - 16);
        return <g key={line.id} data-reference-line-id={line.id} data-reference-axis={line.axis}>
          <line x1={isX ? coordinate : SVG.left} y1={isX ? SVG.top : coordinate}
            x2={isX ? coordinate : right} y2={isX ? SVG.top + innerHeight : coordinate}
            stroke="#c35c24" strokeDasharray="5 4" pointerEvents="none"/>
          <text className="vh-reference-coordinate" x={isX ? coordinate + (labelLeft ? -4 : 4) : SVG.left + 5}
            y={isX ? (line.recordBoundary ? SVG.top + innerHeight - 7 : SVG.top + 12) : Math.max(SVG.top + 12, coordinate - 4)}
            textAnchor={isX && labelLeft ? 'end' : 'start'} pointerEvents="none">{labelText}</text>
          {positioned.map(({ entry, visible, x, y }) => visible && entry.anchor &&
            <PlotSampleLeader key={entry.id} seriesId={entry.id} color={entry.color} anchor={entry.anchor}
              x={x} y={y} width={cardWidth} height={REFERENCE_LABEL_HEIGHT}/>)}
          {positioned.filter(item => item.visible).map(({ entry, x, y }) => <g className="vh-reference-readout" key={entry.id}
            data-reference-series-id={entry.id} data-readout-dragging={referenceLabelPreview?.lineId === line.id
              && referenceLabelPreview.seriesId === entry.id || undefined}
            transform={`translate(${x} ${y})`}
            onPointerEnter={clearHover} onPointerDown={event => startReferenceLabel(event, line.id, entry.id, x, y)}
            onPointerMove={moveReferenceLabel} onPointerUp={event => finishReferenceLabel(event)}
            onPointerCancel={event => finishReferenceLabel(event, true)}
            onLostPointerCapture={event => finishReferenceLabel(event, true)}>
            <title>{`${entry.name}\n${entry.timeText}\n${entry.exactValue}`}</title>
            <rect width={cardWidth} height={REFERENCE_LABEL_HEIGHT} rx="3" className="vh-reference-readout-bg"/>
            <path d="M 1 4 V 41" stroke={entry.color} strokeWidth="2"/>
            <text x="7" y="14" className="vh-reference-series-name">{entry.heading}</text>
            <text x="7" y="30" className="vh-reference-time">{shorten(entry.timeText)}</text>
            <text x="7" y="49" className="vh-reference-value">{shorten(entry.value)}</text>
          </g>)}
          {hiddenReadouts.length > 0 && <text className="vh-reference-coordinate" x={cardLeft + 4} y={SVG.top + innerHeight - 2}>
            <title>{hiddenReadouts.map(({ entry }) => `${entry.name}  ${entry.timeText}  ${entry.exactValue}`).join('\n')}</title>
            另有 {hiddenReadouts.length} 条曲线
          </text>}
        </g>;
      })}
    </svg>
    {!showControls && !onOpenSettings && mode === 'xy' && <div className="vh-plot-axes">
      <label>X 轴<select aria-label="XY X 轴变量" value={xVariable} onChange={event => updateAxis('xId',event.target.value)}>
        {availableAxes.map(option => <option key={option.variableId} value={option.variableId}>{option.name}</option>)}
      </select></label>
      <span>Y 轴 {series.filter(item => item.variableId !== xVariable).map(item => item.name).join('、') || '—'}</span>
    </div>}
    {!showControls && !onOpenSettings && mode === 'xyz' && !trajectories?.length && <div className="vh-plot-axes">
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
    {plotSettings?.showLegend !== false && <div ref={legendElement}
      className={(trajectoryLegend ? 'vh-plot-legend vh-trajectory-legend' : 'vh-plot-legend') + (legendDragging ? ' is-dragging' : '')}
      style={legendStyle} data-legend-size={manualLegendSize ? 'manual' : 'auto'} aria-label="历史图例"
      title="拖动上沿或空白处移动图例框。按住 Alt 也可从条目处移动图例框。"
      onPointerDown={event => startLegendPointer('move', event)}
      onPointerMove={event => { if (legendPointer.current) moveLegendPointer(event); }}
      onPointerUp={event => { if (legendPointer.current) endLegendPointer(event); }}
      onPointerCancel={event => endLegendPointer(event, true)}
      onLostPointerCapture={event => endLegendPointer(event, true)}>
      <div className="vh-plot-legend-head" data-legend-grip="true" aria-hidden="true" title="拖动图例框"/>
      <div className="vh-plot-legend-items" data-columns={legendColumnsMode}>{built.paths.map((series, index) => {
        const trajectory = trajectoryLegend ? trajectories?.find(track => track.id === series.id) : undefined;
        const id = telemetryNumber(series.id);
        const legendName = id && id !== series.name ? series.name + ' (' + id + ')' : series.name;
        const original = byId.get(series.id)?.inputPointCount;
        const displayed = series.isolatedSamples?.count;
        const overview = original && displayed && original > displayed
          ? '概览显示 ' + displayed + ' / ' + original + ' 点，放大可查看局部细节。\n' : '';
        return <button key={series.id} data-legend-series-id={series.id} data-curve-transfer={!!onLegendCurveDrag}
      data-curve-dragging={legendCurveDragging === series.id || undefined}
      title={(trajectory ? [trajectory.label || '三维轨迹', trajectory.xId, trajectory.yId, trajectory.zId].join(' · ')
        : [legendName, series.unit].filter(Boolean).join(' ')) + '\n' + overview + (onLegendCurveDrag ? '点击显隐曲线，拖到兼容子图可移动曲线，按 Alt 拖动图例框' : '点击显隐曲线，按 Alt 拖动图例框')}
      aria-pressed={isSeriesVisible(series.id)} onClick={() => { if (!suppressLegendClick.current) toggleSeries(series.id); }}
      onPointerDown={event => startLegendCurve(event, series)} onPointerMove={moveLegendCurve}
      onPointerUp={event => endLegendCurve(event)} onPointerCancel={event => endLegendCurve(event, true)}
      onLostPointerCapture={event => endLegendCurve(event, true)}>
      <i style={{ background: series.color || COLORS[index % COLORS.length], height: Math.max(1, series.lineWidth ?? 1.8),
        borderTop: series.linePattern === 'solid' ? undefined : `${Math.max(1, series.lineWidth ?? 1.8)}px dashed ${series.color || COLORS[index % COLORS.length]}` }}/><span>{trajectory ? trajectory.label || '三维轨迹' : legendName}</span>
      {trajectory ? <small>{[trajectory.xId, trajectory.yId, trajectory.zId].map(id => telemetryNumber(id)).join(' / ')}</small>
        : series.unit && series.unit.toLocaleLowerCase() !== 'code' && <small>({series.unit})</small>}
    </button>;
      })}</div>
      <div className="vh-plot-legend-resize" role="separator" aria-label="调整图例大小"
        onPointerDown={event => startLegendPointer('resize', event)} onPointerMove={moveLegendPointer}
        onPointerUp={endLegendPointer} onPointerCancel={event => endLegendPointer(event, true)}/>
    </div>}
    {changeMarkerX !== undefined && changeMarker && <div className="vh-change-badge"
      title={`状态变化定位：${changeMarker.beforeText || '—'} → ${changeMarker.afterText || '—'}`}
      style={{
        left: Math.min(Math.max(SVG.left + 4, changeMarkerX * ((surfaceSize.width || plotWidth) / Math.max(plotWidth, 1)) + 6), Math.max(SVG.left + 4, (surfaceSize.width || plotWidth) - 180)),
        top: (SVG.top + 6) * ((surfaceSize.height || plotHeight) / Math.max(plotHeight, 1)),
      }}>
      <span>{changeMarker.beforeText || '—'} → {changeMarker.afterText || '—'}</span>
      {onClearChangeMarker && <button type="button" aria-label="清除变化定位标记" onClick={onClearChangeMarker}>×</button>}
    </div>}
    {(() => {
      const scaleSurfaceX = (surfaceSize.width || plotWidth) / Math.max(plotWidth, 1);
      const scaleSurfaceY = (surfaceSize.height || plotHeight) / Math.max(plotHeight, 1);
      const containerW = surfaceSize.width || plotWidth;
      const containerH = surfaceSize.height || plotHeight;
      const renderCallout = (hit: PlotPointHit, variant: 'hover' | 'selected' | 'pinned', opts?: { id?: string; offsetX?: number; offsetY?: number }) => {
        const info = calloutParts(hit);
        const position = variant === 'hover' ? { x: hit.screenX, y: hit.screenY }
          : variant === 'selected' ? selectedAnchor : currentAnchor(hit);
        if (!position) return null;
        const anchor = { x: position.x * scaleSurfaceX, y: position.y * scaleSurfaceY };
        return <PlotPointCallout key={opts?.id ?? `callout-${variant}`}
          anchor={anchor} color={info.color} seriesId={hit.variableId}
          containerW={containerW} containerH={containerH} offsetX={opts?.offsetX} offsetY={opts?.offsetY}
          className={`vh-plot-callout is-${variant}`}
          data-pinned-id={opts?.id}
          title={variant === 'hover' ? undefined : '双击查看完整样本，右键打开操作菜单'}
          onPointerDown={variant === 'pinned' && opts?.id ? event => {
            if (event.button !== 0) return;
            event.stopPropagation();
            pinnedDrag.current = { id: opts.id!, startX: event.clientX, startY: event.clientY, origX: opts.offsetX ?? 0, origY: opts.offsetY ?? 0 };
            event.currentTarget.setPointerCapture(event.pointerId);
          } : undefined}
          onPointerMove={variant === 'pinned' ? event => {
            const drag = pinnedDrag.current;
            if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
            setPinnedLabels(prev => prev.map(item => item.id === drag.id ? { ...item, offsetX: drag.origX + dx, offsetY: drag.origY + dy } : item));
          } : undefined}
          onPointerUp={variant === 'pinned' ? event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            pinnedDrag.current = undefined;
          } : undefined}
          onPointerCancel={variant === 'pinned' ? () => { pinnedDrag.current = undefined; } : undefined}
          onDoubleClick={variant !== 'hover' ? event => { event.stopPropagation(); onInspect?.(hit.point, hit.variableId); } : undefined}>
          <PlotCalloutContent {...info} referenceValue={hit.point.referenceValue}/>
        </PlotPointCallout>;
      };
      const pinnedKeys = new Set(pinnedLabels.map(item => item.hit.key));
      const activeVariant = visibleHover ? 'hover' : 'selected';
      return <>
        {pinnedLabels.map(item => renderCallout(item.hit, 'pinned', { id: item.id, offsetX: item.offsetX, offsetY: item.offsetY }))}
        {detailTarget && !pinnedKeys.has(detailTarget.key) && renderCallout(detailTarget, activeVariant)}
      </>;
    })()}
    {contextMenu && <div ref={contextMenuRef} className="vh-copy-menu" role="menu" style={{ left: contextMenu.left, top: contextMenu.top }}>
      {contextMenu.kind === 'legend' && <>
        {contextMenu.seriesId && (mode === 'time' || mode === 'step') && onLocateCurve && <button role="menuitem" onClick={() => {
          onLocateCurve(contextMenu.seriesId!); setContextMenu(undefined);
        }}>定位此曲线变化…</button>}
        {contextMenu.seriesId && <button role="menuitem" onClick={() => {
          toggleSeries(contextMenu.seriesId!); setContextMenu(undefined);
        }}>{isSeriesVisible(contextMenu.seriesId) ? '隐藏此曲线' : '显示此曲线'}</button>}
        <button role="menuitem" onClick={() => { setAllSeriesVisibility(true); setContextMenu(undefined); }}>显示该子图全部曲线</button>
        <button role="menuitem" onClick={() => { setAllSeriesVisibility(false); setContextMenu(undefined); }}>隐藏该子图全部曲线</button>
        <hr/>
        <button role="menuitem" disabled={!plotSettings || !onPlotSettingsChange} onClick={() => {
          if (plotSettings && onPlotSettingsChange) onPlotSettingsChange({ ...plotSettings, showLegend: false });
          setContextMenu(undefined);
        }}>隐藏图例</button>
        <button role="menuitem" onClick={() => { resetLegendLayout(); setContextMenu(undefined); }}>恢复默认图例位置和大小</button>
      </>}
      {contextMenu.kind === 'axis' && <>
        <button role="menuitem" onClick={() => {
          if (contextMenu.axis === 'x' && (mode === 'time' || mode === 'step')) fitPlotLocally();
          else if (contextMenu.axis && plotSettings && onPlotSettingsChange) {
            onPlotSettingsChange({ ...plotSettings, axes: { ...plotSettings.axes,
              [contextMenu.axis]: { ...plotSettings.axes[contextMenu.axis], automatic: true, min: undefined, max: undefined },
            } });
          }
          setContextMenu(undefined);
        }}>自动范围</button>
        {onOpenSettings && <button role="menuitem" onClick={() => { onOpenSettings('axes'); setContextMenu(undefined); }}>设置坐标轴范围…</button>}
      </>}
      {contextMenu.kind === 'pinned' && contextMenu.hit && <>
        <button role="menuitem" onClick={() => { void copyHitTimeAndValue(contextMenu.hit!); setContextMenu(undefined); }}>复制时间和值</button>
        <button role="menuitem" onClick={() => { onInspect?.(contextMenu.hit!.point, contextMenu.hit!.variableId); setContextMenu(undefined); }}>查看样本详情…</button>
        <hr/>
        <button role="menuitem" onClick={() => {
          setPinnedLabels(prev => prev.filter(item => item.id !== contextMenu.pinnedId));
          setContextMenu(undefined);
        }}>删除此标签</button>
        <button role="menuitem" onClick={() => { setPinnedLabels([]); setContextMenu(undefined); }}>清空数据标签</button>
      </>}
      {contextMenu.kind === 'canvas' && <>
        {changeMarker && onClearChangeMarker && <>
          <button role="menuitem" onClick={() => { onClearChangeMarker(); setContextMenu(undefined); }}>删除状态变化标签</button>
          <hr/>
        </>}
        {contextMenu.hit && <>
          <button role="menuitem" onClick={() => {
            const hit = contextMenu.hit!;
            setPinnedLabels(prev => prev.some(item => item.hit.key === hit.key)
              ? prev : [...prev, { id: `pin-${Date.now()}-${prev.length}`, hit, offsetX: 0, offsetY: 0 }]);
            setContextMenu(undefined);
          }}>固定数据标签</button>
          <button role="menuitem" onClick={() => { void copyHitTimeAndValue(contextMenu.hit!); setContextMenu(undefined); }}>复制时间和值</button>
          <button role="menuitem" onClick={() => { onInspect?.(contextMenu.hit!.point, contextMenu.hit!.variableId); setContextMenu(undefined); }}>查看样本详情…</button>
          {selectedPoint && <button role="menuitem" onClick={() => { setSelectedPoint(undefined); setContextMenu(undefined); }}>清除选中</button>}
          <hr/>
        </>}
        {pinnedLabels.length > 0 && <button role="menuitem" onClick={() => { setPinnedLabels([]); setContextMenu(undefined); }}>清空数据标签</button>}
        <button role="menuitem" disabled={mode === 'xyz' || !plotSettings || !onPlotSettingsChange} onClick={() => {
          addReferenceAtSvgX(contextMenu.svgX); setContextMenu(undefined);
        }}>添加辅助线</button>
        {contextMenu.refLineId && plotSettings && onPlotSettingsChange && <button role="menuitem" onClick={() => {
          onPlotSettingsChange({
            ...plotSettings,
            referenceLines: plotSettings.referenceLines.filter(line => line.id !== contextMenu.refLineId),
          });
          setContextMenu(undefined);
        }}>删除此辅助线</button>}
        {plotSettings?.referenceLines.some(line => historyReferenceApplies(line, mode)) && <button role="menuitem" onClick={() => {
          if (plotSettings && onPlotSettingsChange) onPlotSettingsChange({ ...plotSettings,
            referenceLines: plotSettings.referenceLines.filter(line => !historyReferenceApplies(line, mode)) });
          setContextMenu(undefined);
        }}>清除全部辅助线</button>}
        <hr/>
        <button role="menuitem" disabled={!plotSettings || !onPlotSettingsChange} onClick={() => {
          if (plotSettings && onPlotSettingsChange) onPlotSettingsChange({ ...plotSettings, showLegend: !(plotSettings.showLegend !== false) });
          setContextMenu(undefined);
        }}>{plotSettings?.showLegend !== false ? '隐藏图例' : '显示图例'}</button>
        <button role="menuitem" onClick={() => { resetLegendLayout(); setContextMenu(undefined); }}>恢复默认图例位置和大小</button>
        <button role="menuitem" onClick={() => { fitPlotLocally(); setContextMenu(undefined); }}>适应全图</button>
        {onOpenSettings && <button role="menuitem" onClick={() => { onOpenSettings('curves'); setContextMenu(undefined); }}>曲线设置…</button>}
        {onCopyImage && <button role="menuitem" onClick={() => { onCopyImage(); setContextMenu(undefined); }}>复制整个图窗（Ctrl+C）</button>}
      </>}
    </div>}
    {!built.paths.length && <p className="vh-plot-empty">{series.length === 0 ? '当前子图尚未选择曲线，可在上方「曲线」菜单中勾选。' : '当前范围没有可绘制的有效样本。'}</p>}
  </section>;
}

/** Rasterize the current chart for an offline DOCX report. */
export async function captureHistoryPlotPng(svg: SVGSVGElement, pixelRatio = 2,
  format: 'image/png' | 'image/jpeg' = 'image/png', fullLegend = false): Promise<Uint8Array> {
  const canvas = await captureHistoryPlotCanvas(svg, pixelRatio, fullLegend);
  const blob = await historyCanvasBlob(canvas, format);
  return new Uint8Array(await blob.arrayBuffer());
}

export function historyCanvasBlob(canvas: HTMLCanvasElement, format: 'image/png' | 'image/jpeg' = 'image/png') {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(value =>
    value ? resolve(value) : reject(new Error('历史图图片生成失败。')), format));
}

/** Share the SVG and legend renderer with figure copy without encoding every panel twice. */
export async function captureHistoryPlotCanvas(svg: SVGSVGElement, pixelRatio = 2, fullLegend = false) {
  const scale = Math.max(1, Math.min(pixelRatio, 3));
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) throw new Error('历史图尚未完成布局，无法导出。');
  const clone = svg.cloneNode(true) as SVGSVGElement;
  // XMLSerializer supplies the SVG namespace; a second xmlns can break image decoding.
  clone.setAttribute('width', String(rect.width)); clone.setAttribute('height', String(rect.height));
  // Resolve the DSH theme and fonts before the SVG leaves its document.
  const originals = svg.querySelectorAll<SVGElement>('*'), children = clone.querySelectorAll<SVGElement>('*');
  originals.forEach((element, i) => {
    const style = getComputedStyle(element);
    for (const name of ['stroke','stroke-width','stroke-dasharray','fill','fill-opacity','opacity','font-family','font-size','font-weight','text-anchor'])
      children[i]!.style.setProperty(name, style.getPropertyValue(name));
  });
  const plot = svg.closest('.vh-plot');
  const legend = plot?.querySelector<HTMLElement>('.vh-plot-legend');
  const entries = Array.from(legend?.querySelectorAll<HTMLButtonElement>('.vh-plot-legend-items button') ?? []);
  const box = legend?.getBoundingClientRect();
  const background = legend ? getComputedStyle(legend).backgroundColor : '#ffffff';
  const first = entries[0]?.getBoundingClientRect();
  const lineHeight = Math.ceil(first?.height ?? 22);
  // Full export needs enough space for the longest name, including labels truncated in the viewport.
  const entryWidth = fullLegend ? entries.reduce((widest, node) =>
    Math.max(widest, node.scrollWidth + 10, tickTextWidth(node.textContent ?? '') + 40), 90) : 0;
  const columns = entryWidth ? Math.max(1, Math.floor(rect.width / entryWidth)) : 1;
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
    const backgroundColor = plot && getComputedStyle(plot).backgroundColor;
    ctx.fillStyle = backgroundColor && backgroundColor !== 'rgba(0, 0, 0, 0)'
      ? backgroundColor : getComputedStyle(svg).getPropertyValue('--vh-bg').trim() || '#fff';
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
        const label = (entry.textContent ?? '').trim();
        const space = Math.max(1, (fullLegend ? width / columns : item.width) - 30);
        ctx.fillText(label, left + 23, mid, space);
      });
      ctx.restore();
    }
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}
