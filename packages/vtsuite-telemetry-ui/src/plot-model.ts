import type { Reference } from './controller.js';

export type PlotType = 'time' | 'step' | 'xy' | 'xyz';
export type PlotAxis = 'x' | 'left' | 'right' | 'y' | 'z';
export type SeriesStyle = 'line' | 'step';
export interface PlotSample { time: number; values: Record<string, number> }
export interface AxisRange { automatic: boolean; min?: number; max?: number }
export interface PlotSeries {
  reference: Reference;
  color: string;
  visible: boolean;
  axis: 'left' | 'right';
  style: SeriesStyle;
}
export interface PlotReferenceLine { id: string; axis: PlotAxis; value: number; label: string }
export interface View3DSpec { azimuth: number; elevation: number; zoom: number }
export interface PlotSettings {
  type: PlotType;
  references: Reference[];
  axes: Record<PlotAxis, AxisRange>;
  series: PlotSeries[];
  view3d: View3DSpec;
  referenceLines: PlotReferenceLine[];
  showLegend: boolean;
}
export interface PlotTemplate {
  id: string;
  name: string;
  type: PlotType;
  references: Reference[];
  axes: Record<PlotAxis, AxisRange>;
  options: {
    series: PlotSeries[];
    view3d: View3DSpec;
    referenceLines: PlotReferenceLine[];
    showLegend: boolean;
  };
}
export interface PlotPoint { x: number; y: number }
export interface PlotPoint3D { x: number; y: number; z: number }
export interface ScreenPoint { x: number; y: number }

export const PLOT_COLORS = ['#36b7d3', '#f0ad4e', '#b986ee', '#62c58c', '#ed8177', '#8ca7f0', '#d6ca61', '#58c6bd'];
export const plotReferenceKey = (reference: Reference) => JSON.stringify([reference.sourceId, reference.packetId, reference.telemetryId]);
export const emptyAxis = (): AxisRange => ({ automatic: true });
/** selectedOptions is in DOM order; keep previous click order and append new selections. */
export function retainPlotSelectionOrder(previous: string[], selectedOptions: string[], visibleOptions: string[] = [...previous,...selectedOptions]): string[] {
  const selected=new Set(selectedOptions),visible=new Set(visibleOptions),ordered=previous.filter(key=>!visible.has(key)||selected.has(key)),seen=new Set(ordered);
  for(const key of selectedOptions)if(!seen.has(key)){ordered.push(key);seen.add(key);}return ordered;
}

export function defaultPlotSettings(type: PlotType, references: Reference[]): PlotSettings {
  return {
    type,
    references: references.map(reference => ({ ...reference })),
    axes: { x: emptyAxis(), left: emptyAxis(), right: emptyAxis(), y: emptyAxis(), z: emptyAxis() },
    series: references.map((reference, index) => ({
      reference: { ...reference }, color: PLOT_COLORS[index % PLOT_COLORS.length], visible: true,
      axis: 'left', style: type === 'step' ? 'step' : 'line',
    })),
    view3d: { azimuth: 45, elevation: 28, zoom: 1 },
    referenceLines: [], showLegend: true,
  };
}

const isPlotType = (value: unknown): value is PlotType => value === 'time' || value === 'step' || value === 'xy' || value === 'xyz';
const finiteRangeSpec = (value: unknown): value is AxisRange => Boolean(value && typeof value === 'object'
  && typeof (value as AxisRange).automatic === 'boolean'
  && ((value as AxisRange).min === undefined || Number.isFinite((value as AxisRange).min))
  && ((value as AxisRange).max === undefined || Number.isFinite((value as AxisRange).max)));
const validReference = (value: unknown): value is Reference => Boolean(value && typeof value === 'object'
  && typeof (value as Reference).sourceId === 'string'
  && typeof (value as Reference).packetId === 'string'
  && typeof (value as Reference).telemetryId === 'string'
  && (value as Reference).telemetryId.length > 0);
const validSelection = (type: PlotType, references: unknown[]): references is Reference[] => {
  const valid = references.filter(validReference);
  if (valid.length !== references.length) return false;
  const keys = valid.map(reference => plotReferenceKey(reference));
  if (new Set(keys).size !== keys.length) return false;
  return type === 'time' || type === 'step' ? references.length > 0
    : type === 'xy' ? references.length >= 2 : references.length === 3;
};

export function createPlotTemplate(name: string, settings: PlotSettings, id = createTemplateId()): PlotTemplate {
  const cleanName = name.trim();
  if (!cleanName) throw new Error('模板名称不能为空。');
  if (!isPlotType(settings.type) || !validSelection(settings.type, settings.references))
    throw new Error('图表模板必须包含有效类型和遥测引用。');
  const options = {
    series: settings.series.map(series => ({ ...series, reference: { ...series.reference } })),
    view3d: { ...settings.view3d },
    referenceLines: settings.referenceLines.map(line => ({ ...line })),
    showLegend: settings.showLegend,
  };
  const axes = Object.fromEntries((['x', 'left', 'right', 'y', 'z'] as const)
    .map(axis => [axis, { ...settings.axes[axis] }])) as Record<PlotAxis, AxisRange>;
  return { id, name: cleanName, type: settings.type,
    references: settings.references.map(reference => ({ ...reference })), axes, options };
}

export function settingsFromTemplate(template: unknown): PlotSettings | undefined {
  if (!template || typeof template !== 'object') return undefined;
  const value = template as Partial<PlotTemplate>;
  if (typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !value.name.trim() || !isPlotType(value.type)
    || !Array.isArray(value.references) || !validSelection(value.type, value.references)) return undefined;
  const base = defaultPlotSettings(value.type, value.references);
  const suppliedAxes = value.axes;
  if (suppliedAxes && (['x', 'left', 'right', 'y', 'z'] as const).every(axis => finiteRangeSpec(suppliedAxes[axis]))) {
    base.axes = Object.fromEntries((['x', 'left', 'right', 'y', 'z'] as const)
      .map(axis => [axis, { ...suppliedAxes[axis] }])) as Record<PlotAxis, AxisRange>;
  }
  const options = value.options;
  if (options && Array.isArray(options.series)) {
    base.series = value.references.map((reference, index) => {
      const saved = options.series!.find(item => validReference(item?.reference)
        && plotReferenceKey(item.reference) === plotReferenceKey(reference));
      if (!saved || typeof saved.color !== 'string' || typeof saved.visible !== 'boolean'
        || (saved.axis !== 'left' && saved.axis !== 'right')
        || (saved.style !== 'line' && saved.style !== 'step')) return base.series[index]!;
      return { ...saved, reference: { ...reference } };
    });
  }
  if (options?.view3d && Number.isFinite(options.view3d.azimuth) && Number.isFinite(options.view3d.elevation)
    && Number.isFinite(options.view3d.zoom) && options.view3d.zoom > 0) base.view3d = { ...options.view3d };
  if (Array.isArray(options?.referenceLines)) base.referenceLines = options.referenceLines.filter(line => line
    && typeof line.id === 'string' && Number.isFinite(line.value)
    && ['x', 'left', 'right', 'y', 'z'].includes(line.axis) && typeof line.label === 'string').map(line => ({ ...line }));
  if (typeof options?.showLegend === 'boolean') base.showLegend = options.showLegend;
  return base;
}

export function restorePlotSettings(value: unknown, references: Reference[], type: PlotType): PlotSettings {
  if (value && typeof value === 'object') {
    const session = value as Partial<PlotSettings>;
    const restored = settingsFromTemplate({
      id: 'session', name: 'session', type: session.type, references: session.references, axes: session.axes,
      options: { series: session.series, view3d: session.view3d, referenceLines: session.referenceLines, showLegend: session.showLegend },
    });
    if (restored) return restored;
  }
  return defaultPlotSettings(type, references);
}

function createTemplateId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `plot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function finiteExtent(values: number[], fallback: [number, number] = [0, 1]): [number, number] {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return [...fallback];
  let min = Math.min(...finite), max = Math.max(...finite);
  if (min === max) {
    const pad = Math.max(Math.abs(min) * 0.05, 1);
    min -= pad;
    max += pad;
  } else {
    const pad = (max - min) * 0.04;
    min -= pad;
    max += pad;
  }
  return [min, max];
}

export function resolveRange(setting: AxisRange, values: number[], fallback: [number, number] = [0, 1]): [number, number] {
  if (setting.automatic) return finiteExtent(values, fallback);
  let min = Number.isFinite(setting.min) ? Number(setting.min) : fallback[0];
  let max = Number.isFinite(setting.max) ? Number(setting.max) : fallback[1];
  if (min === max) {
    const pad = Math.max(Math.abs(min) * 0.05, 1);
    min -= pad;
    max += pad;
  }
  if (min > max) [min, max] = [max, min];
  return [min, max];
}

export function panRange(range: [number, number], pixels: number, width: number): [number, number] {
  if (!Number.isFinite(pixels) || !Number.isFinite(width) || width <= 0) return [...range];
  const shift = -pixels / width * (range[1] - range[0]);
  return [range[0] + shift, range[1] + shift];
}

export function zoomRange(range: [number, number], factor: number, anchor = 0.5): [number, number] {
  if (!Number.isFinite(factor) || factor <= 0 || range[0] >= range[1]) return [...range];
  const span = Math.max((range[1] - range[0]) / factor, Number.EPSILON);
  const safeAnchor = Math.min(1, Math.max(0, anchor));
  const valueAtAnchor = range[0] + (range[1] - range[0]) * safeAnchor;
  return [valueAtAnchor - span * safeAnchor, valueAtAnchor + span * (1 - safeAnchor)];
}

export function niceTicks(range: [number, number], count = 6): number[] {
  const span = range[1] - range[0];
  if (!Number.isFinite(span) || span <= 0 || count < 2) return [];
  const rough = span / (count - 1), power = 10 ** Math.floor(Math.log10(rough)), fraction = rough / power;
  const step = (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * power;
  const first = Math.ceil(range[0] / step) * step;
  const result: number[] = [];
  for (let value = first; value <= range[1] + step * 1e-9 && result.length < 100; value += step) result.push(Number(value.toPrecision(14)));
  return result;
}

export function scalePoint(value: number, range: [number, number], extent: [number, number], invert = false): number {
  const ratio = (value - range[0]) / Math.max(range[1] - range[0], Number.EPSILON);
  const bounded = Math.min(1, Math.max(0, ratio));
  return invert ? extent[1] - bounded * (extent[1] - extent[0]) : extent[0] + bounded * (extent[1] - extent[0]);
}

export function linePath(points: (PlotPoint | null)[], style: SeriesStyle = 'line'): string {
  let result = '', previous: PlotPoint | null = null;
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) { previous = null; continue; }
    if (!previous) result += `M${point.x},${point.y}`;
    else if (style === 'step') result += `H${point.x}V${point.y}`;
    else result += `L${point.x},${point.y}`;
    previous = point;
  }
  return result;
}

export function project3D(points: (PlotPoint3D | null)[], ranges: { x: [number, number]; y: [number, number]; z: [number, number] }, view: View3DSpec, extent: { x: number; y: number; width: number; height: number }): (ScreenPoint | null)[] {
  const azimuth = view.azimuth * Math.PI / 180, elevation = Math.min(89, Math.max(-89, view.elevation)) * Math.PI / 180;
  const ca = Math.cos(azimuth), sa = Math.sin(azimuth), ce = Math.cos(elevation), se = Math.sin(elevation);
  const zoom = Math.min(10, Math.max(0.15, view.zoom));
  const scale = Math.min(extent.width, extent.height) * 0.72 * zoom;
  return points.map(point => {
    if (!point || ![point.x, point.y, point.z].every(Number.isFinite)) return null;
    const x = (point.x - ranges.x[0]) / (ranges.x[1] - ranges.x[0]) - 0.5;
    const y = (point.y - ranges.y[0]) / (ranges.y[1] - ranges.y[0]) - 0.5;
    const z = (point.z - ranges.z[0]) / (ranges.z[1] - ranges.z[0]) - 0.5;
    const rotatedX = x * ca - y * sa;
    const rotatedY = x * sa + y * ca;
    const projectedY = rotatedY * ce - z * se;
    return { x: extent.x + extent.width / 2 + rotatedX * scale, y: extent.y + extent.height / 2 - projectedY * scale };
  });
}
