import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { historyRawText } from './history-raw.js';
import { useHistoryTableWidths } from './history-table-widths.js';
import { historyReading, historyEnum } from './history-readings.js';
import { AxisBindings, type AxisBinding } from './history-axis-bindings.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatCalloutValue, historyReferenceApplies, HistoryPlot, historyPlotInsets, captureHistoryPlotPng, type HistoricalPlotPoint, type HistoricalPlotSeries, type HistoryPlotType, type HistoricalPlotAxes, type HistoryPlotProps } from './history-plot.js';
import { copyHistoryFigure, isFigureCopyShortcut } from './history-figure-copy.js';
import { decodeHistoryViewport } from './history-viewport.js';
import { FigureMenu, FigureSplitTool, FigureTool, useDismissibleDetails } from './figure-tools.js';
import { HistoryDialog } from './history-dialog.js';
import type { HistoryTrajectory } from './history-trajectory.js';
import { historyTabKey, formatReceiveTime, type HistoryController, type HistoryColumn, type HistoryQueryTab, type HistoryRow, type Json } from './controller.js';
import { selectionToTsv, updateClipboardSelection, type ClipboardCell } from './history-copy.js';
import {
  defaultPlotSettings, exportVtmPlotTemplate, importVtmPlotTemplate, plotReferenceKey, restorePlotSettings,
  type PlotSettings,
} from '../../vtsuite-telemetry-ui/src/plot-model.js';
import type { Reference } from '../../vtsuite-telemetry-ui/src/controller.js';

export const layouts = ['1×1', '2×1', '1×2', '2×2', '3×2'] as const;
export interface HistoryFigurePanel {
  id?: string;
  title?: string;
  type: HistoryPlotType;
  ids: string[];
  settings?: PlotSettings;
  settingsOrigin?: 'template' | 'edited' | 'workspace';
  seriesValueModes?: boolean;
  toleranceNs?: string;
  trajectories?: HistoryTrajectory[];
  valueModes?: Record<string, 'raw' | 'decoded'>;
  selectedTrajectoryId?: string;
  panX?: number;
  panY?: number;
  showStart?: boolean;
  showEnd?: boolean;
}
export interface HistoryFigure {
  layout: `${number}×${number}`;
  scriptSource?: string;
  panels: (HistoryFigurePanel & HistoricalPlotAxes)[];
}
type Range = { fromNs: string; toNs: string };
type ReferenceLine = PlotSettings['referenceLines'][number];
const timePanel = (panel: HistoryFigurePanel) => panel.type === 'time' || panel.type === 'step';
const timeLine = (line: ReferenceLine) => line.axis === 'x' && historyReferenceApplies(line, 'time');

export function historyPanelRange(tab: HistoryQueryTab, index: number): Range {
  return tab.panelWindows?.[index] ?? { fromNs: tab.plotFromNs ?? tab.fromNs, toNs: tab.plotToNs ?? tab.toNs };
}

export function historyWindowChange(tab: HistoryQueryTab, index: number, range: Range): Partial<HistoryQueryTab> {
  return { plotFromNs: range.fromNs, plotToNs: range.toNs, activePlotPanel: index,
    panelWindows: tab.panelWindows && (tab.figure?.panels ?? [undefined]).map((_, i) =>
      i === index ? range : historyPanelRange(tab, i)) };
}

// Reset the window and configured axes together. Linked peers share time, never value scales.
export function fitHistoryPanel(tab: HistoryQueryTab, figure: HistoryFigure, index: number): Partial<HistoryQueryTab> {
  const target = figure.panels[index]!;
  const time = timePanel(target);
  const panels = figure.panels.map((panel, i) => {
    const peer = i !== index;
    if (peer && (!time || tab.panelWindows || !timePanel(panel) || panel.settings?.axes.x.automatic !== false)) return panel;
    const settings = settingsForPanel(panel, tab.columns);
    const axes = { ...settings.axes };
    const reset: (keyof PlotSettings['axes'])[] = peer ? ['x'] : time ? ['x', 'left', 'right']
      : panel.type === 'xy' ? ['x', 'y', 'right'] : ['x', 'y', 'z'];
    for (const axis of reset) axes[axis] = { ...axes[axis], automatic: true, min: undefined, max: undefined };
    const next = { ...panel, settings: { ...settings, axes } };
    if (panel.type === 'xyz') {
      next.settings.view3d = defaultPlotSettings('xyz', []).view3d;
      next.panX = next.panY = 0;
    }
    return next;
  });
  return { figure: { ...figure, panels }, activePlotPanel: index,
    ...(time && historyWindowChange(tab, index, { fromNs: tab.fromNs, toNs: tab.toNs })) };
}

// A vertical guide has one absolute time, even when panels show different windows.
// Its label layout and all value-axis guides belong to the individual panel.
export function linkHistoryReferences(figure: HistoryFigure, tab: HistoryQueryTab, source: number,
  previous: ReferenceLine[] = []): HistoryFigure {
  if (figure.panels.filter(timePanel).length < 2) return figure;
  const shared = new Map<string, ReferenceLine>();
  const removed = new Set(previous.filter(timeLine).map(line => line.id));
  const collect = (panel: HistoryFigurePanel, index: number) => {
    if (!timePanel(panel)) return;
    for (const line of panel.settings?.referenceLines ?? []) {
      if (!timeLine(line)) continue;
      const offset = Math.round(line.value * 1e9);
      const timeNs = line.timeNs ?? (Number.isFinite(offset)
        ? (BigInt(historyPanelRange(tab, index).fromNs) + BigInt(offset)).toString() : undefined);
      shared.set(line.id, { ...line, timeNs, plotType: panel.type });
      if (index === source) removed.delete(line.id);
    }
  };
  figure.panels.forEach((panel, index) => { if (index !== source) collect(panel, index); });
  if (figure.panels[source]) collect(figure.panels[source]!, source);
  for (const id of removed) shared.delete(id);
  if (!shared.size && !removed.size) return figure;
  return { ...figure, panels: figure.panels.map(panel => {
    if (!timePanel(panel)) return panel;
    const settings = panel.settings ?? settingsForPanel(panel, tab.columns);
    const local = new Map(settings.referenceLines.map(line => [line.id, line]));
    const referenceLines = settings.referenceLines.filter(line => !timeLine(line));
    for (const line of shared.values()) {
      referenceLines.push({ ...line, labelPositions: local.get(line.id)?.labelPositions });
    }
    return { ...panel, settings: { ...settings, referenceLines } };
  }) };
}

export function historyHoverValueMode(tabMode: HistoryQueryTab['valueMode'], plotType: HistoryPlotType,
  seriesId: string, telemetryId: string | undefined,
  modes: ReadonlyMap<string, 'raw' | 'decoded'>): HistoryQueryTab['valueMode'] {
  if (tabMode === 'both') return 'both';
  const modeId = plotType === 'xyz' ? seriesId : plotType === 'xy' ? telemetryId ?? seriesId : '';
  const mode = modes.get(modeId);
  return mode === 'raw' ? 'raw' : mode === 'decoded' ? 'engineering'
    : tabMode === 'raw' ? 'raw' : 'engineering';
}

export function resizeFigure(config: HistoryFigure, layout: HistoryFigure['layout'], ids: string[]): HistoryFigure {
  const [rows, columns] = layout.split('×').map(Number) as [number, number];
  const count = Math.max(1, rows * columns);
  const existing = config.panels.slice(0, count);
  const used = new Set(existing.flatMap(panel => panel.ids));
  const unassigned = ids.filter(id => !used.has(id));
  let cursor = 0;
  return {
    layout,
    panels: Array.from({ length: count }, (_, index) => {
      if (existing[index]) return existing[index]!;
      const nextId = unassigned[cursor++];
      return { id: `panel-${index + 1}`, type: 'time', ids: nextId ? [nextId] : [] };
    }),
  };
}

function referenceForColumn(column: HistoryQueryTab['columns'][number]): Reference {
  return { sourceId: String(column.referenceSourceId ?? ''), packetId: String(column.packetId ?? ''),
    telemetryId: String(column.telemetryId ?? '').trim() || column.id };
}

function columnForReference(reference: Reference, columns: HistoryQueryTab['columns']) {
  return columns.find(column => plotReferenceKey(referenceForColumn(column)) === plotReferenceKey(reference));
}

function panelReferenceIds(panel: HistoryFigure['panels'][number]) {
  if (panel.type === 'xy') {
    const xId = panel.xId ?? panel.ids[0] ?? '';
    return [xId, ...panel.ids.filter(id => id !== xId)];
  }
  if (panel.type === 'xyz') {
    if (panel.trajectories !== undefined)
      return [...new Set(panel.trajectories.flatMap(trajectory => [trajectory.xId, trajectory.yId, trajectory.zId]).filter(Boolean))];
    return [panel.xId ?? panel.ids[0] ?? '', panel.yId ?? panel.ids[1] ?? '', panel.zId ?? panel.ids[2] ?? ''].filter(Boolean);
  }
  return panel.ids;
}

function trajectoryAxisIds(trajectories: HistoryTrajectory[]) {
  return [...new Set(trajectories.flatMap(trajectory => [trajectory.xId, trajectory.yId, trajectory.zId]).filter(Boolean))];
}

function normalizeTrajectoryLinePattern(value: unknown): HistoryTrajectory['linePattern'] {
  const pattern = String(value ?? '').toLocaleLowerCase().replaceAll('_', '-');
  return pattern === 'dash' || pattern === 'dash-dot' || pattern === 'dot' ? pattern : 'solid';
}

function resolveTemplateColumn(telemetryId: string, columns: HistoryQueryTab['columns'], reference?: Reference) {
  const matches = columns.filter(column => {
    if (reference) return plotReferenceKey(referenceForColumn(column)) === plotReferenceKey(reference);
    return String(column.telemetryId ?? column.id) === telemetryId || column.id === telemetryId;
  });
  const unique = [...new Map(matches.map(column => [column.id, column])).values()];
  if (unique.length === 1) return unique[0]!;
  if (!unique.length) throw new Error(`当前历史查询中找不到 XYZ 轨迹遥测 ${telemetryId}。`);
  throw new Error(`XYZ 轨迹遥测 ${telemetryId} 在当前查询中有多个来源，请在 VTSuite 模板中保存精确来源绑定后再导入。`);
}

function templateReference(value: unknown): Reference | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const reference = value as Json;
  if (typeof reference.telemetryId !== 'string') return undefined;
  return { sourceId: String(reference.sourceId ?? ''), packetId: String(reference.packetId ?? ''), telemetryId: reference.telemetryId };
}

function templateTrajectories(rawPanel: Json, columns: HistoryQueryTab['columns']): HistoryTrajectory[] | undefined {
  if (!Array.isArray(rawPanel.trajectories3d)) return undefined;
  const preserved = Array.isArray(rawPanel.vtsuiteSettings?.trajectories)
    ? rawPanel.vtsuiteSettings.trajectories as Json[] : [];
  return rawPanel.trajectories3d.map((raw: Json, index: number) => {
    const id = String(raw.id ?? (index === 0 && rawPanel.id ? rawPanel.id : `trajectory-${index + 1}`));
    const saved = preserved.find(item => String(item.id ?? '') === id) ?? preserved[index] ?? {};
    const resolve = (axis: 'x' | 'y' | 'z') => {
      const telemetryId = String(raw[`${axis}TelemetryId`] ?? '');
      const reference = templateReference(saved[`${axis}Reference`]);
      return resolveTemplateColumn(telemetryId, columns, reference).id;
    };
    const mode = (axis: 'x' | 'y' | 'z') => {
      const value = raw[`${axis}ValueMode`] ?? saved[`${axis}ValueMode`];
      return value === 'raw' || value === 'decoded' ? value : undefined;
    };
    const lineWidth = Number(raw.lineWidth ?? saved.lineWidth);
    const label = raw.label ?? saved.label;
    const color = raw.color ?? saved.color;
    return {
      id, xId: resolve('x'), yId: resolve('y'), zId: resolve('z'),
      ...(mode('x') ? { xValueMode: mode('x') } : {}),
      ...(mode('y') ? { yValueMode: mode('y') } : {}),
      ...(mode('z') ? { zValueMode: mode('z') } : {}),
      ...(typeof label === 'string' ? { label } : {}),
      ...(typeof color === 'string' ? { color } : {}),
      visible: raw.visible ?? saved.visible ?? true,
      ...(Number.isFinite(lineWidth) ? { lineWidth: Math.max(.1, Math.min(30, lineWidth)) } : {}),
      linePattern: normalizeTrajectoryLinePattern(raw.linePattern ?? saved.linePattern),
    };
  });
}

function trajectoriesForPanel(panel: HistoryFigure['panels'][number], settings: PlotSettings,
  columns: HistoryQueryTab['columns'], defaultValueMode: 'raw' | 'decoded' = 'decoded'): HistoryTrajectory[] {
  if (panel.type !== 'xyz') return [];
  const ids = [panel.xId ?? panel.ids[0], panel.yId ?? panel.ids[1], panel.zId ?? panel.ids[2]];
  const seriesFor = (id: string) => {
    const column = columns.find(value => value.id === id);
    if (!column) return undefined;
    const reference = referenceForColumn(column);
    return settings.series.find(item => plotReferenceKey(item.reference) === plotReferenceKey(reference));
  };
  const mode = (id: string) => panel.seriesValueModes ? seriesFor(id)?.valueMode ?? defaultValueMode : defaultValueMode;
  if (panel.trajectories !== undefined) return panel.trajectories.map(item => ({
    ...item, xValueMode: item.xValueMode ?? mode(item.xId), yValueMode: item.yValueMode ?? mode(item.yId),
    zValueMode: item.zValueMode ?? mode(item.zId),
  }));
  if (ids.some(id => !id)) return [];
  const first = seriesFor(ids[0]!);
  return [{ id: panel.id ?? 'trajectory-1', xId: ids[0]!, yId: ids[1]!, zId: ids[2]!,
    xValueMode: mode(ids[0]!), yValueMode: mode(ids[1]!), zValueMode: mode(ids[2]!),
    ...(first?.label ? { label: first.label } : {}), ...(first?.color ? { color: first.color } : {}),
    visible: first?.visible ?? true, lineWidth: first?.lineWidth ?? 1.8,
    linePattern: first?.linePattern ?? 'solid' }];
}

function settingsForPanel(panel: HistoryFigure['panels'][number], columns: HistoryQueryTab['columns']): PlotSettings {
  const bindings = new Map(panelReferenceIds(panel).flatMap(id => {
    const column = columns.find(item => item.id === id);
    if (!column) return [];
    const reference = referenceForColumn(column);
    return [[plotReferenceKey(reference), { reference, id }] as const];
  }));
  const references = [...bindings.values()].map(value => value.reference);
  const defaults = defaultPlotSettings(panel.type, references);
  const legacyColors = ['#0070c0', '#ed7d31', '#70ad47', '#a55eea', '#009999', '#c0504d'];
  const saved = panel.settings && restorePlotSettings(panel.settings, panel.settings.references ?? references, panel.settings.type ?? panel.type);
  const byReference = new Map(saved?.series.map(series => [plotReferenceKey(series.reference), series]));
  return { ...defaults, ...saved, type: panel.type, references,
    ...(saved && saved.type !== panel.type ? {
      referenceLines: saved.referenceLines.map(line => ({ ...line, plotType: line.plotType ?? saved.type })),
    } : {}),
    series: defaults.series.map((series, index) => {
      const key = plotReferenceKey(series.reference);
      const existing = byReference.get(key);
      const binding = bindings.get(key);
      const style = existing ?? { ...series, color: legacyColors[index % legacyColors.length], lineWidth: 1.8 };
      return { ...style, reference: series.reference,
        valueMode: (binding && panel.valueModes?.[binding.id]) ?? style.valueMode };
    }) };
}

// Visibility is independent of variable membership and the saved legend layout.
// The toolbar may also bring an unassigned variable into the active panel.
export function historyCurveVisibility(panel: HistoryFigurePanel, columns: HistoryColumn[], visible: boolean,
  id?: string, includeUnassigned = false, defaultMode: 'raw' | 'decoded' = 'decoded'): Partial<HistoryFigurePanel> {
  if (panel.type === 'xyz') {
    const trajectories = trajectoriesForPanel(panel, settingsForPanel(panel, columns), columns, defaultMode);
    return { trajectories: trajectories.map(track => !id || track.id === id ? { ...track, visible } : track) };
  }
  const ids = visible && includeUnassigned && timePanel(panel)
    ? [...new Set([...panel.ids, ...(id ? [id] : columns.map(column => column.id))])] : panel.ids;
  const settings = settingsForPanel({ ...panel, ids }, columns);
  const column = id && columns.find(item => item.id === id);
  const key = column && plotReferenceKey(referenceForColumn(column));
  return { ids, settings: { ...settings, series: settings.series.map((series, index) => {
    if ((settings.type === 'xy' && index === 0) || (id && plotReferenceKey(series.reference) !== key)) return series;
    return { ...series, visible };
  }) } };
}

function CurveSelection({ count, total, change }: { count: number; total: number; change(value: boolean): void }) {
  return <div className="vh-curve-selection">
    <span>已选 {count} / {total}</span>
    <button type="button" className="vh-btn small" aria-disabled={count === total} onClick={()=>{if(count < total) change(true)}}>全选</button>
    <button type="button" className="vh-btn small" aria-disabled={!count} onClick={()=>{if(count) change(false)}}>全不选</button>
  </div>;
}

// XY uses the first reference as the shared X in exported templates and
// sends all remaining IDs as Y channels. Keep both representations aligned.
export function rebindHistoryXY(panel: HistoryFigure['panels'][number], columns: HistoryQueryTab['columns'],
  rows: AxisBinding[]): HistoryFigure['panels'][number] {
  const ids = rows.map(row => row.id);
  if (ids.length < 2 || new Set(ids).size !== ids.length) return panel;
  const next = { ...panel, ids, xId: ids[0], yId: ids[1], valueModes: undefined, seriesValueModes: true,
    settingsOrigin: panel.settingsOrigin === 'template' ? 'template' as const : 'edited' as const };
  const settings = settingsForPanel(next, columns);
  if (settings.series.length !== rows.length) return panel;
  const previous = settingsForPanel(panel, columns).series;
  const previousIds = panelReferenceIds(panel);
  // A replacement keeps the curve's style, without inheriting an old label.
  settings.series = settings.series.map((series, i) => {
    const prior = previous[i];
    const changed = prior && previousIds[i] !== ids[i] && (i === 0 || previousIds.indexOf(ids[i]!) <= 0);
    return { ...(changed ? { ...prior, label: undefined, reference: series.reference } : series), valueMode: rows[i]!.mode };
  });
  return { ...next, settings };
}

function changePlotType(panel: HistoryFigure['panels'][number], type: HistoryPlotType, available: string[]) {
  const minimum = type === 'xy' ? 2 : type === 'xyz' ? 3 : 0;
  const ids = panel.ids.length >= minimum ? panel.ids : available;
  if (type === 'xy') {
    const xId = panel.xId && ids.includes(panel.xId) ? panel.xId : ids[0];
    return { type, ids, xId, yId: ids.find(id => id !== xId) };
  }
  if (type === 'xyz') {
    if (panel.trajectories?.length) return { type, ids: trajectoryAxisIds(panel.trajectories) };
    const existing = [panel.xId, panel.yId, panel.zId].filter((id): id is string => !!id && ids.includes(id));
    const ordered = [...new Set([...existing, ...ids])];
    return { type, ids, xId: ordered[0], yId: ordered[1], zId: ordered[2], trajectories: undefined };
  }
  return { type, ids };
}

function acceptsCurve(config: HistoryFigure, from: number, to: number, id?: string) {
  const source = config.panels[from];
  const destination = config.panels[to];
  return from !== to && source && destination && source.type === destination.type
    && (source.type === 'time' || source.type === 'step')
    && (id === undefined || (source.ids.includes(id) && !destination.ids.includes(id)));
}

function canReferenceCurve(config: HistoryFigure, from: number, to: number, id: string) {
  const source = config.panels[from];
  const destination = config.panels[to];
  if (from === to || !source || !destination || source.type === 'xyz' || destination.type === 'xyz') return false;
  if (source.type === 'xy' && id === (source.xId ?? source.ids[0])) return false;
  if (destination.type === 'xy' && !(destination.xId ?? destination.ids[0])) return false;
  return source.ids.includes(id) && !panelReferenceIds(destination).includes(id);
}

export function moveHistoryFigureCurve(config: HistoryFigure, columns: HistoryQueryTab['columns'], id: string,
  from: number, to: number, defaultMode: 'raw' | 'decoded'): HistoryFigure {
  return acceptsCurve(config, from, to, id) ? assignHistoryFigureCurve(config, columns, id, from, to, defaultMode, 'move') : config;
}

export function referenceHistoryFigureCurve(config: HistoryFigure, columns: HistoryQueryTab['columns'], id: string,
  from: number, to: number, defaultMode: 'raw' | 'decoded'): HistoryFigure {
  return canReferenceCurve(config, from, to, id) ? assignHistoryFigureCurve(config, columns, id, from, to, defaultMode, 'reference') : config;
}

function assignHistoryFigureCurve(config: HistoryFigure, columns: HistoryQueryTab['columns'], id: string,
  from: number, to: number, defaultMode: 'raw' | 'decoded', action: 'move' | 'reference'): HistoryFigure {
  const column = columns.find(item => item.id === id);
  if (!column) return config;
  const source = config.panels[from]!;
  const destination = config.panels[to]!;
  const key = plotReferenceKey(referenceForColumn(column));
  const sourceSettings = settingsForPanel(source, columns);
  const destinationSettings = settingsForPanel(destination, columns);
  const sourceSeries = sourceSettings.series.find(series => plotReferenceKey(series.reference) === key);
  if (!sourceSeries || destinationSettings.references.some(reference => plotReferenceKey(reference) === key)) return config;
  const valueMode = source.valueModes?.[id] ?? (source.seriesValueModes ? sourceSeries.valueMode : defaultMode);
  const destinationModes = { ...destination.valueModes };
  delete destinationModes[id];
  const nextDestination = { ...destination, ids: [...destination.ids, id],
    seriesValueModes: destination.seriesValueModes === true || valueMode !== defaultMode,
    ...(destination.valueModes ? { valueModes: destinationModes } : {}) };
  nextDestination.settings = settingsForPanel({ ...nextDestination, settings: {
    ...destinationSettings,
    references: [...destinationSettings.references, sourceSeries.reference],
    series: [...destinationSettings.series.map(series => destination.seriesValueModes ? series : { ...series, valueMode: defaultMode }),
      { ...sourceSeries, valueMode }],
  } }, columns);
  const panels = config.panels.slice();
  panels[to] = nextDestination;
  if (action === 'move') {
    const previousModes = { ...source.valueModes };
    delete previousModes[id];
    const nextSource = { ...source, ids: source.ids.filter(value => value !== id),
      ...(source.valueModes ? { valueModes: previousModes } : {}) };
    nextSource.settings = settingsForPanel({ ...nextSource, settings: sourceSettings }, columns);
    panels[from] = nextSource;
  }
  return { ...config, panels };
}

export function historyFigureFromVtmTemplate(document: Json, columns: HistoryQueryTab['columns']): HistoryFigure {
  const definitions = columns.map(column => ({
    id: String(column.telemetryId ?? column.id), telemetryId: String(column.telemetryId ?? column.id),
    sourceId: String(column.referenceSourceId ?? ''), packetId: String(column.packetId ?? ''),
    name: column.name, unit: column.unit, aliases: [column.id, String(column.telemetryId ?? column.id)],
  }));
  const imported = importVtmPlotTemplate(document, definitions);
  const layout = `${imported.layout.rows}×${imported.layout.columns}` as HistoryFigure['layout'];
  const {rows,columns: gridColumns} = imported.layout;
  if (!Number.isInteger(rows) || !Number.isInteger(gridColumns) || rows < 1 || gridColumns < 1
      || rows * gridColumns > 36 || imported.panels.length > rows * gridColumns)
    throw new Error('VTM 绘图模板需要有效的行、列，且最多可容纳 36 个子图。');
  const templatePanels = (document.compiledSpec?.panels ?? []) as Json[];
  const figure: HistoryFigure = { layout, panels: imported.panels.map((item, index) => {
    const rawPanel = templatePanels[index] ?? {};
    const referenceIds = item.settings.references.map(reference => {
      const column = columns.find(value => String(value.telemetryId ?? value.id) === reference.telemetryId
        && String(value.referenceSourceId ?? '') === reference.sourceId
        && String(value.packetId ?? '') === reference.packetId);
      if (!column) throw new Error(`当前历史查询中找不到绘图变量 ${reference.telemetryId}。`);
      return column.id;
    });
    const trajectories = item.settings.type === 'xyz' ? templateTrajectories(rawPanel, columns) : undefined;
    const ids = trajectories === undefined ? referenceIds : trajectoryAxisIds(trajectories);
    const firstTrajectory = trajectories?.[0];
    const axisIds = item.settings.type === 'xy' ? { xId: referenceIds[0] }
      : item.settings.type === 'xyz' ? { xId: firstTrajectory?.xId ?? referenceIds[0],
        yId: firstTrajectory?.yId ?? referenceIds[1], zId: firstTrajectory?.zId ?? referenceIds[2] } : {};
    const title = typeof rawPanel.title === 'string' ? rawPanel.title.trim() : '';
    return { id: item.id, type: item.settings.type, ids, settings: item.settings, ...(title ? { title } : {}),
      settingsOrigin: 'template' as const, seriesValueModes: true,
      ...(trajectories !== undefined ? { trajectories, selectedTrajectoryId: firstTrajectory?.id } : {}),
      ...(item.settings.type === 'xyz' ? { panX: Number.isFinite(Number(rawPanel.view3d?.panX)) ? Number(rawPanel.view3d?.panX) : 0,
        panY: Number.isFinite(Number(rawPanel.view3d?.panY)) ? Number(rawPanel.view3d?.panY) : 0,
        showStart: rawPanel.view3d?.showStart !== false, showEnd: rawPanel.view3d?.showEnd !== false } : {}),
      ...axisIds, toleranceNs: String(rawPanel.toleranceNs ?? '0') };
  }) };
  return resizeFigure(figure, layout, columns.map(column => column.id));
}

export function historyFigureVtmTemplate(config: HistoryFigure, columns: HistoryQueryTab['columns'],
  workbenchValueMode: PlotSettings['series'][number]['valueMode'], name = '历史绘图') {
  const [rows, columnCount] = config.layout.split('×').map(Number) as [number, number];
  const panels = config.panels.map((panel, index) => {
    const settings = settingsForPanel(panel, columns);
    if (!panel.seriesValueModes)
      settings.series = settings.series.map(series => ({ ...series, valueMode: workbenchValueMode }));
    return { id: panel.id ?? `panel-${index + 1}`, settings };
  });
  const template = exportVtmPlotTemplate(name, panels, { rows, columns: columnCount });
  template.compiledSpec.panels.forEach((item, index) => {
    const panel = config.panels[index];
    item.title = panel?.title ?? '';
    item.toleranceNs = panel?.toleranceNs ?? '0';
    if (panel?.type === 'xyz') {
      item.view3d.panX = panel.panX ?? 0;
      item.view3d.panY = panel.panY ?? 0;
      item.view3d.showStart = panel.showStart ?? true;
      item.view3d.showEnd = panel.showEnd ?? true;
    }
    if (panel?.type !== 'xyz') return;
    const settings = settingsForPanel(panel, columns);
    const trajectories = trajectoriesForPanel(panel, settings, columns, workbenchValueMode);
    const exactTrajectoryBindings = trajectories.map(trajectory => {
      const reference = (id: string) => {
        const column = columns.find(value => value.id === id);
        if (!column) throw new Error(`当前历史查询中找不到 XYZ 轨迹变量 ${id}。`);
        return referenceForColumn(column);
      };
      const xReference = reference(trajectory.xId), yReference = reference(trajectory.yId), zReference = reference(trajectory.zId);
      const linePattern = trajectory.linePattern ?? 'solid';
      return { ...trajectory, xReference, yReference, zReference, linePattern };
    });
    item.trajectories3d = exactTrajectoryBindings.map(trajectory => ({
      id: trajectory.id,
      xTelemetryId: trajectory.xReference.telemetryId,
      yTelemetryId: trajectory.yReference.telemetryId,
      zTelemetryId: trajectory.zReference.telemetryId,
      label: trajectory.label ?? '', color: trajectory.color ?? settings.series[0]?.color,
      visible: trajectory.visible ?? true,
      xValueMode: trajectory.xValueMode, yValueMode: trajectory.yValueMode, zValueMode: trajectory.zValueMode,
      lineWidth: trajectory.lineWidth ?? settings.series[0]?.lineWidth ?? 2.5,
      linePattern: trajectory.linePattern.toLocaleUpperCase().replaceAll('-', '_'),
    }));
    (item.vtsuiteSettings as Json).trajectories = exactTrajectoryBindings;
  });
  return template;
}

function download(data: Blob, name: string) {
  const url = URL.createObjectURL(data), link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function captureHistoryFigures() {
  const charts = Array.from(document.querySelectorAll<SVGSVGElement>('.vh-figure-grid .vh-plot-svg'));
  return Promise.all(charts.filter(chart => chart.clientWidth > 0).map(async chart => {
    const bytes = await captureHistoryPlotPng(chart);
    let value = '';
    for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(value);
  }));
}

export function formatChangeCellValue(cell?: Json, mode: string = 'engineering', column?: HistoryColumn): string {
  if (!cell) return '';
  const raw = historyRawText(cell, column);
  const decoded = cell.display ?? cell.display_value ?? cell.engineering ?? cell.engineering_value
    ?? cell.new_value ?? cell.old_value ?? cell.value;
  if (mode === 'raw') return raw;
  if (mode === 'both') {
    return [raw, decoded].filter(value => value != null && value !== '').map(String).join(' / ');
  }
  return decoded == null ? '' : String(decoded);
}

export function HistoryFigures({ tab, controller, onSample, onExport, onReport, onReplay }: {
  tab: HistoryQueryTab; controller: HistoryController; onSample(sample: Json): void;
  onExport?(): void; onReport?(): void; onReplay?(fromNs: string): void;
}) {
  const ids = useMemo(() => tab.columns.map(column => column.id), [tab.columns]);
  const axisOptions = useMemo(() => tab.columns.map(column => ({
    variableId: column.id, name: column.name, unit: column.unit,
    isState: column.isState === true || column.state === true, reference: referenceForColumn(column),
  })), [tab.columns]);
  const referenceLinked = tab.referenceLinked ?? true;
  const zoomLinked = !tab.panelWindows;
  const active = tab.figure?.panels[tab.activePlotPanel ?? 0] ? tab.activePlotPanel ?? 0 : 0;
  const config = useMemo<HistoryFigure>(() => {
    const figure: HistoryFigure = tab.figure ?? { layout: '1×1', panels: [{ type: tab.plotType, ids }] };
    // Seed editable time references only before the first figure edit.
    if (!tab.figure && tab.eventMarkers?.length && timePanel(figure.panels[0]!)) {
      const panel = figure.panels[0]!;
      const settings = settingsForPanel(panel, tab.columns);
      const interval = tab.eventMarkers.length > 1;
      settings.referenceLines = tab.eventMarkers.map((timeNs, index) => ({
        id: 'record-' + index, axis: 'x', timeNs, plotType: panel.type,
        value: Number(BigInt(timeNs) - BigInt(tab.fromNs)) / 1e9,
        recordBoundary: interval ? (index ? 'end' : 'start') : 'instant',
        label: interval ? (index ? '结束' : '开始') : '事件',
      }));
      panel.settings = settings;
    }
    return referenceLinked ? linkHistoryReferences(figure, tab, active) : figure;
  }, [tab.figure, tab.eventMarkers, tab.columns, tab.plotType, ids, referenceLinked, active, tab.panelWindows, tab.plotFromNs, tab.fromNs]);
  const canLink = config.panels.filter(timePanel).length > 1;
  const panelSettings = useMemo(() => config.panels.map(value => settingsForPanel(value, tab.columns)), [config, tab.columns]);
  const [editing, setEditing] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'curves' | 'axes'>('curves');
  const [customLayoutOpen, setCustomLayoutOpen] = useState(false);
  const [customRows, setCustomRows] = useState(() => Number(config.layout.split('×')[0]) || 1);
  const [customCols, setCustomCols] = useState(() => Number(config.layout.split('×')[1]) || 1);
  const [boxZoom, setBoxZoom] = useState(false);
  const [referencePreview, setReferencePreview] = useState<ReferenceLine>();
  const [locatorOpen, setLocatorOpen] = useState(false);
  const [referenceTimeNs, setReferenceTimeNs] = useState<string>();
  const [view, setView] = useState<{ index: number; range: Range }>();
  const [variable, setVariable] = useState('');
  const [thresholdsByVar, setThresholdsByVar] = useState<Record<string, string>>({});
  const [located, setLocated] = useState<Json>();
  const [locatorInfo, setLocatorInfo] = useState('');
  const [locating, setLocating] = useState(false);
  const search = useRef<AbortController>();
  const grid = useRef<HTMLDivElement>(null);
  const curveDragPreview = useRef<HTMLDivElement>(null);
  const curveDropTarget = useRef<HTMLElement>();
  const templateInput = useRef<HTMLInputElement>(null);
  const curveMenuRef = useRef<HTMLDetailsElement>(null);
  const curveMenuDismissProps = useDismissibleDetails(curveMenuRef);
  useEffect(() => () => search.current?.abort(), []);
  const range = historyPanelRange(tab, active);
  useEffect(() => { setReferenceTimeNs(undefined); setReferencePreview(undefined); }, [referenceLinked, canLink, tab.queryId]);
  const panel = config.panels[active] ?? config.panels[0]!;
  const linkDisabled = !canLink || !timePanel(panel);
  const boxDisabled = panel.type === 'xyz';
  useEffect(() => { if (boxDisabled) setBoxZoom(false); }, [boxDisabled]);
  const currentSettings = panelSettings[active]!;
  const notifyInfo = useCallback((notice: string) => controller.patch({ notice, error: '' }), [controller]);
  const notifyError = useCallback((error: string) => controller.patch({ error }), [controller]);
  const copyFigure = useCallback(async () => {
    if (!grid.current) return;
    try {
      await copyHistoryFigure(grid.current);
      notifyInfo('已复制整个图窗及图例。');
    } catch (error) { notifyError(error instanceof Error ? error.message : String(error)); }
  }, [notifyError, notifyInfo]);
  useEffect(() => {
    const element = grid.current;
    const scope = element?.closest<HTMLElement>('.vh-result-pane, .vh-floating-result') ??
      element?.closest<HTMLElement>('.vh-figures');
    if (!element || !scope) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isFigureCopyShortcut(event, element)) return;
      event.preventDefault();
      event.stopPropagation();
      void copyFigure();
    };
    scope.addEventListener('keydown', onKeyDown);
    return () => scope.removeEventListener('keydown', onKeyDown);
  }, [copyFigure]);
  const exportImage = async (format: 'png' | 'jpg', fullLegend = false) => {
    const svg = grid.current?.querySelectorAll<HTMLElement>('.vh-figure-panel')[active]?.querySelector<SVGSVGElement>('svg.vh-plot-svg');
    if (!svg) { notifyError('当前子图没有可导出的图形。'); return; }
    try {
      const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
      const bytes = await captureHistoryPlotPng(svg, 2, mime, fullLegend);
      download(new Blob([new Uint8Array(bytes)], { type: mime }), `历史绘图-子图${active+1}.${format}`);
    } catch (error) { notifyError(error instanceof Error ? error.message : String(error)); }
  };
  const tabRef = historyTabKey(tab);
  const setActive = (index: number) => {
    const window = historyPanelRange(tab, index);
    controller.updateTab(tabRef, { activePlotPanel: index,
      ...(tab.panelWindows && { plotFromNs: window.fromNs, plotToNs: window.toNs }) });
  };
  const activatePanel = (index: number) => {
    if (active === index) return;
    setActive(index);
    setLocated(undefined);
    setLocatorInfo('');
  };
  const moveCurve = (from: number, to: number, id: string) => {
    const figure = moveHistoryFigureCurve(config, tab.columns, id, from, to, tab.valueMode === 'raw' ? 'raw' : 'decoded');
    if (figure === config) return;
    controller.updateTab(tabRef, { figure });
    setActive(to);
    setLocated(undefined);
    setLocatorInfo('');
  };
  const referenceCurve = (id: string, to: number) => {
    const figure = referenceHistoryFigureCurve(config, tab.columns, id, active, to, tab.valueMode === 'raw' ? 'raw' : 'decoded');
    if (figure !== config) controller.updateTab(tabRef, { figure });
  };
  const dragCurve = (from: number, phase: Parameters<NonNullable<HistoryPlotProps['onLegendCurveDrag']>>[0],
    drag: Parameters<NonNullable<HistoryPlotProps['onLegendCurveDrag']>>[1]) => {
    const hovered = phase === 'cancel' ? undefined
      : document.elementFromPoint(drag.x, drag.y)?.closest<HTMLElement>('[data-history-panel-index]');
    const to = Number(hovered?.dataset.historyPanelIndex);
    const target = hovered && grid.current?.contains(hovered) && acceptsCurve(config, from, to, drag.variableId)
      ? hovered : undefined;
    const nextTarget = phase === 'move' ? target : undefined;
    if (curveDropTarget.current !== nextTarget) {
      curveDropTarget.current?.removeAttribute('data-curve-drop-target');
      nextTarget?.setAttribute('data-curve-drop-target', 'true');
      curveDropTarget.current = nextTarget;
    }
    const preview = curveDragPreview.current;
    if (preview) {
      preview.hidden = phase !== 'move';
      if (phase === 'move') {
        if (preview.textContent !== drag.name) preview.textContent = drag.name;
        if (preview.style.getPropertyValue('--vh-drag-curve-color') !== drag.color)
          preview.style.setProperty('--vh-drag-curve-color', drag.color);
        const left = Math.max(0, Math.min(drag.x + 12, window.innerWidth - 245));
        const top = Math.max(0, Math.min(drag.y + 12, window.innerHeight - 35));
        preview.style.transform = `translate(${left}px, ${top}px)`;
        preview.dataset.compatible = String(!!target);
      }
    }
    if (phase === 'drop' && target) moveCurve(from, to, drag.variableId);
  };
  const applyTemplateDocument = (document: Json) => {
    const loaded = historyFigureFromVtmTemplate(document, tab.columns);
    const figure = document.authoringMode === 'dsl' ? { ...loaded, scriptSource: String(document.sourceScript) } : loaded;
    controller.updateTab(tabRef, {figure, activePlotPanel: 0, panelWindows: zoomLinked ? undefined : figure.panels.map(() => range)});
    setLocated(undefined); setLocatorInfo('');
  };
  const importTemplate = async (file?: File) => {
    if (!file) return;
    try {
      const document = JSON.parse(await file.text()) as Json;
      if (document.authoringMode === 'dsl') {
        const result = await controller.request('query.plotScript',{queryId:tab.queryId,script:document.sourceScript});
        document.compiledSpec = result.compiledSpec;
      }
      applyTemplateDocument(document);
      notifyInfo('已应用绘图模板。');
    } catch (error) { notifyError(error instanceof Error ? error.message : String(error)); }
  };
  const exportTemplate = async () => {
    try {
      const template: Json = historyFigureVtmTemplate(config, tab.columns, tab.valueMode === 'raw' ? 'raw' : 'decoded');
      if (config.scriptSource !== undefined) {
        const result=await controller.request('query.plotScript',{queryId:tab.queryId,compiledSpec:template.compiledSpec});
        template.authoringMode='dsl'; template.sourceScript=result.script;
      }
      download(new Blob([JSON.stringify(template,null,2)],{type:'application/json'}),'历史绘图.vtplot');
      notifyInfo('已保存绘图模板。');
    } catch(reason) { notifyError(reason instanceof Error?reason.message:String(reason)); }
  };
  const changeRange = (fromNs: string, toNs: string, index = active) =>
    controller.updateTab(tabRef, historyWindowChange(tab, index, { fromNs, toNs }));
  const fitAll = (index = active) => {
    setLocated(undefined);
    setLocatorInfo('');
    setBoxZoom(false);
    controller.updateTab(tabRef, fitHistoryPanel(tab, config, index));
  };
  const updatePanel = (index: number, update: Partial<HistoryFigure['panels'][number]>) => {
    const figure = { ...config, panels: config.panels.map((value, panelIndex) => {
      if (panelIndex !== index) return value;
      const next = { ...value, ...update };
      return { ...next, settings: update.settings ?? settingsForPanel(next, tab.columns) };
    }) };
    controller.updateTab(tabRef, { figure: referenceLinked && timePanel(figure.panels[index]!)
      ? linkHistoryReferences(figure, tab, index, panelSettings[index]!.referenceLines) : figure });
  };
  const changePanel = (update: Partial<HistoryFigurePanel & HistoricalPlotAxes>) => updatePanel(active, update);
  const visibleKeys = new Set(currentSettings.series.filter(s=>s.visible !== false).map(s=>plotReferenceKey(s.reference)));
  const setVisibility = (index: number, visible: boolean, id?: string, includeUnassigned = false) => {
    updatePanel(index, historyCurveVisibility(config.panels[index]!, tab.columns, visible, id,
      includeUnassigned, tab.valueMode === 'raw' ? 'raw' : 'decoded'));
  };
  const saveCurrentSettings = (settings: PlotSettings, panelUpdate: Partial<HistoryFigure['panels'][number]> = {}) => {
    const valueModeChanged = settings.series.some(series => currentSettings.series.find(item =>
      plotReferenceKey(item.reference) === plotReferenceKey(series.reference))?.valueMode !== series.valueMode);
    const settingsOrigin = panel.settingsOrigin === 'template' ? 'template' : 'edited';
    changePanel({ ...panelUpdate, type: settings.type, settings, settingsOrigin, valueModes: undefined,
      seriesValueModes: panel.seriesValueModes === true || valueModeChanged });
  };
  const applyPresetType = (nextType: HistoryPlotType, allCurves = false) => {
    if (nextType === 'xy' && ids.length < 2) {
      notifyInfo('当前查询至少需要 2 个遥测变量才能绘制 XY 曲线。');
      return;
    }
    if (nextType === 'xyz' && ids.length < 3) {
      notifyInfo('当前查询至少需要 3 个遥测变量才能绘制 XYZ 三维曲线。');
      return;
    }
    setLocated(undefined);
    setLocatorInfo('');
    if (allCurves) {
      const nextPanel: HistoryFigure['panels'][number] = { id: 'panel-1', type: nextType, ids };
      controller.updateTab(tabRef, {
        activePlotPanel: 0, panelWindows: zoomLinked ? undefined : [range],
        figure: { layout: '1×1', panels: [{ ...nextPanel, settings: settingsForPanel(nextPanel, tab.columns) }] },
      });
      return;
    }
    changePanel(changePlotType(panel, nextType, ids));
  };
  const applyLayout = (layout: HistoryFigure['layout']) => {
    setLocated(undefined); setLocatorInfo('');
    const figure = resizeFigure(config, layout, ids);
    const first = historyPanelRange(tab, 0);
    controller.updateTab(tabRef, { figure, activePlotPanel: 0, plotFromNs: first.fromNs, plotToNs: first.toNs,
      panelWindows: zoomLinked ? undefined : figure.panels.map((_, i) => historyPanelRange(tab, i)) });
  };
  const activeLocatorVarId = panel.ids.includes(variable) ? variable : (panel.ids[0] ?? '');
  const activeLocatorColumn = tab.columns.find(column => column.id === activeLocatorVarId);
  const isLocatorVarState = activeLocatorColumn?.isState === true || activeLocatorColumn?.state === true;
  const activeLocatorThreshold = thresholdsByVar[activeLocatorVarId] ?? '';
  const locate = async (direction: 'next' | 'previous') => {
    const variableId = activeLocatorVarId;
    if (!variableId) return;
    const rawThreshold = (thresholdsByVar[variableId] ?? '').trim();
    if (!isLocatorVarState && rawThreshold) {
      const parsed = Number(rawThreshold);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setLocatorInfo('请输入大于 0 的最小变化幅度，或留空以查找任意变化。');
        return;
      }
    }
    search.current?.abort();
    const request = new AbortController();
    search.current = request;
    setLocatorInfo('');
    setLocating(true);
    try {
      const anchor = located?.id === variableId ? located.after.time_ns : direction === 'next' ? range.fromNs : range.toNs;
      const result = await controller.request('query.change', { queryId: tab.queryId, variableId, direction,
        anchorNs: String(anchor), ...(!isLocatorVarState && rawThreshold ? { threshold: rawThreshold } : {}),
        ...(located?.id === variableId ? { anchorSample: located.after } : {}),
        valueMode: tab.valueMode === 'raw' ? 'raw' : 'decoded' }, request.signal);
      if (request.signal.aborted) return;
      if (!result.change) { setLocatorInfo('该方向没有符合条件的变化。'); return; }
      setLocated({ id: variableId, ...result.change });
      const time = BigInt(result.change.after.time_ns), min = BigInt(tab.fromNs), max = BigInt(tab.toNs);
      const width = BigInt(range.toNs) - BigInt(range.fromNs);
      const start = time - width / 2n < min ? min : time - width / 2n;
      const end = start + width > max ? max : start + width;
      changeRange((end - width < min ? min : end - width).toString(), end.toString());
    } catch (error) {
      if (!request.signal.aborted) setLocatorInfo(error instanceof Error ? error.message : String(error));
    } finally { if (search.current === request) setLocating(false); }
  };
  const changeTransitionText = (cell?: Json) => {
    const text = formatChangeCellValue(cell, tab.valueMode);
    return text ? formatCalloutValue(text, 16).display : '';
  };
  return <section className="vh-result-body vh-figures" data-box-zoom={boxZoom} data-reference-linked={referenceLinked} data-zoom-linked={zoomLinked}
    data-history-query-id={tab.queryId} data-history-tab-id={tabRef}
    data-history-agent-request-id={tab.borrowedFigure?.requestId ?? ''}>
    <div className="vh-figure-toolbar" role="toolbar" aria-label="历史绘图工具">
      {panel.type === 'xy' || panel.type === 'xyz'
        ? <button type="button" className="vh-btn small" onClick={() => { setSettingsTab('curves'); setEditing(true); }}>轴变量…</button>
        : <details ref={curveMenuRef} className="vh-figure-menu vh-curve-choices" {...curveMenuDismissProps}>
        <summary title="曲线总览" aria-label="曲线总览">曲线 {visibleKeys.size}/{ids.length}</summary>
        <div aria-label="当前子图曲线">
          <CurveSelection count={visibleKeys.size} total={ids.length} change={value=>setVisibility(active,value,undefined,true)}/>
          {tab.columns.map(column=><label key={column.id} title={column.name+' · '+(column.telemetryId || column.id)}>
            <input type="checkbox" checked={visibleKeys.has(plotReferenceKey(referenceForColumn(column)))}
              onChange={event=>setVisibility(active,event.target.checked,column.id,true)}/>
            <span>{column.name}</span><small>{column.telemetryId || column.id}</small>
          </label>)}
        </div>
      </details>}
      <FigureSplitTool icon="zoom" label="框选放大" pressed={boxZoom} disabled={boxDisabled}
        onClick={() => setBoxZoom(value => !value)}
        secondary={{ icon: 'fit', label: '适应全图', onClick: () => fitAll() }}/>
      <FigureTool icon="settings" label="曲线设置…" pressed={editing} onClick={()=>{ setSettingsTab('curves'); setEditing(value=>!value); }}/>
      <FigureMenu icon="template" label="绘图样式">
        <button role="menuitem" onClick={()=>applyPresetType('time')}>时间曲线</button>
        <button role="menuitem" onClick={()=>applyPresetType('step')}>状态阶梯图</button>
        <button role="menuitem" onClick={()=>applyPresetType('time', true)}>多曲线对比</button>
        <button role="menuitem" disabled={ids.length < 2} onClick={()=>applyPresetType('xy')}>XY 曲线</button>
        <button role="menuitem" disabled={ids.length < 3} onClick={()=>applyPresetType('xyz')}>XYZ 三维曲线</button>
        <hr/>
        <button role="menuitem" onClick={()=>applyLayout('1×1')}>单图 1×1</button>
        <button role="menuitem" onClick={()=>applyLayout('2×1')}>纵排 2×1</button>
        <button role="menuitem" onClick={()=>applyLayout('1×2')}>横排 1×2</button>
        <button role="menuitem" onClick={()=>applyLayout('2×2')}>多子图 2×2</button>
        <button role="menuitem" onClick={()=>applyLayout('3×2')}>多子图 3×2</button>
        <button role="menuitem" onClick={()=>{
          const [r, c] = config.layout.split('×').map(Number);
          setCustomRows(r || 1); setCustomCols(c || 1); setCustomLayoutOpen(true);
        }}>自定义子图布局…</button>
        <hr/>
        <button role="menuitem" onClick={()=>templateInput.current?.click()}>使用绘图模板…</button>
        <button role="menuitem" onClick={exportTemplate}>将当前图保存为模板…</button>
      </FigureMenu>
      <FigureSplitTool icon="link" label="辅助线联动" pressed={referenceLinked} disabled={linkDisabled}
        onClick={() => controller.updateTab(tabRef, { referenceLinked: !referenceLinked,
          figure: referenceLinked ? config : linkHistoryReferences(config, tab, active) })}
        secondary={{ icon: 'linkedZoom', label: '缩放联动', pressed: zoomLinked, disabled: linkDisabled,
          onClick: () => controller.updateTab(tabRef, { plotFromNs: range.fromNs, plotToNs: range.toNs,
            panelWindows: zoomLinked ? config.panels.map(() => range) : undefined }) }}/>
      {onReplay && <FigureMenu icon="replay" label="全遥测回放">
        <button role="menuitem" onClick={() => onReplay(range.fromNs)}>从当前起点开始全遥测回放</button>
      </FigureMenu>}
      <FigureTool icon="change" label="状态变化定位" pressed={locatorOpen} disabled={!panel.ids.length||!['time','step'].includes(panel.type)} onClick={()=>setLocatorOpen(open=>!open)}/>
      <FigureTool icon="table" label="当前视窗数据…" disabled={!panel.ids.length||!['time','step'].includes(panel.type)} onClick={()=>setView({index:active,range})}/>
      <span className="vh-flex"/>
      <FigureMenu icon="export" label="导出">
        <button role="menuitem" onClick={()=>void exportImage('png')}>导出 PNG…</button>
        <button role="menuitem" onClick={()=>void exportImage('jpg')}>导出 JPG…</button>
        <button role="menuitem" onClick={()=>void exportImage('png',true)}>导出完整图例 PNG…</button>
        {onExport && <button role="menuitem" onClick={onExport}>导出查询数据…</button>}
        <button role="menuitem" onClick={()=>controller.setTabView(tabRef,'table')}>查看数据表</button>
      </FigureMenu>
      <FigureTool icon="report" label="加入本次报告" onClick={()=>onReport?.()} disabled={!onReport}/>
      <FigureTool icon="copy" label="复制图像" onClick={()=>void copyFigure()}/>
      <input ref={templateInput} hidden type="file" accept=".vtplot,.json" onChange={event=>{void importTemplate(event.target.files?.[0]);event.target.value='';}}/>
    </div>
    <div ref={grid} className="vh-figure-grid" style={{
      gridTemplateColumns: `repeat(${Number(config.layout.split('×')[1])}, minmax(0, 1fr))`,
      gridTemplateRows: `repeat(${Number(config.layout.split('×')[0])}, minmax(0, 1fr))`,
    }}>
    {config.panels.map((value, index) => <div key={index} className={'vh-figure-panel' + (active === index ? ' active' : '')}
      data-history-panel-index={index} role="region" aria-label={value.title || `子图 ${index + 1}`}
      aria-current={active === index ? 'true' : undefined} tabIndex={0}
      onPointerDownCapture={event => {
        // Plot gestures may prevent the browser's default focus transfer.
        if (event.button === 0 && !(event.target as Element).closest('button, input, textarea, select, [contenteditable]'))
          event.currentTarget.focus({ preventScroll: true });
        else activatePanel(index);
      }} onFocusCapture={() => activatePanel(index)}>
        {value.title && <div className="vh-figure-title">{value.title}</div>}
        <FigurePanel panel={value} range={historyPanelRange(tab, index)} tab={tab} controller={controller}
          changeRange={(fromNs, toNs) => changeRange(fromNs, toNs, index)} onSample={onSample}
          axisOptions={axisOptions}
          settings={panelSettings[index]!}
          onLegendCurveDrag={(phase, drag) => dragCurve(index, phase, drag)}
          onVisibilityChange={(visible,id)=>setVisibility(index,visible,id)}
          onSettingsChange={settings => {
            const previous = settingsForPanel(value, tab.columns);
            const valueModeChanged = settings.series.some(series => previous.series.find(item =>
              plotReferenceKey(item.reference) === plotReferenceKey(series.reference))?.valueMode !== series.valueMode);
             const settingsOrigin = value.settingsOrigin === 'template' ? 'template' : 'edited';
             updatePanel(index, { settings, type: settings.type, settingsOrigin, valueModes: undefined,
               seriesValueModes: value.seriesValueModes === true || valueModeChanged });
          }}
          onAxesChange={axes => updatePanel(index, axes)} boxZoom={boxZoom} onBoxZoomEnd={() => setBoxZoom(false)}
          referenceLinked={canLink && referenceLinked && timePanel(value)}
          linkedReferencePreview={timePanel(value) ? referencePreview : undefined} onReferencePreview={setReferencePreview}
          referenceTimeNs={referenceTimeNs} onReferenceTimeChange={setReferenceTimeNs}
          cameraPan={{ x: value.panX ?? 0, y: value.panY ?? 0 }}
          onCameraPanChange={pan => updatePanel(index, { panX: pan.x, panY: pan.y })}
          showStart={value.showStart !== false} showEnd={value.showEnd !== false}
          changeMarker={located && value.ids.includes(located.id) ? {
            variableId: located.id, timeNs: String(located.after.time_ns),
            beforeText: changeTransitionText(located.before), afterText: changeTransitionText(located.after),
          } : undefined}
          onClearChangeMarker={() => { setLocated(undefined); setLocatorInfo(''); }}
          onOpenSettings={targetTab => { setActive(index); setSettingsTab(targetTab ?? 'curves'); setEditing(true); }}
          onLocateCurve={varId => { setActive(index); setVariable(varId); setLocated(undefined); setLocatorInfo(''); setLocatorOpen(true); }}
          onFitAll={() => fitAll(index)}
          onCopyImage={() => { setActive(index); void copyFigure(); }}
          onNotify={notifyInfo}/>
      </div>)}
      <div ref={curveDragPreview} hidden className="vh-curve-drag-preview" aria-hidden="true"/>
    </div>
    {editing && <CurveSettingsDialog
      config={config} activeIndex={active} setActiveIndex={activatePanel}
      panel={panel} settings={currentSettings} columns={tab.columns} initialTab={settingsTab}
      defaultMode={tab.valueMode === 'raw' ? 'raw' : 'decoded'}
      onVisibilityChange={(visible,id)=>setVisibility(active,visible,id)}
      onChange={saveCurrentSettings} onPanelChange={update => updatePanel(active, update)}
      onMoveCurve={(id, to) => moveCurve(active, to, id)}
      onReferenceCurve={referenceCurve}
      onLayoutChange={applyLayout} onClose={() => setEditing(false)}/>}
    {locatorOpen && ['time', 'step'].includes(panel.type) && panel.ids.length > 0 && <HistoryDialog
      title="状态变化定位" className="vh-floating-tool vh-change-locator-dialog" modal={false}
      initialPosition={{ right: 28, top: 96 }} onClose={() => setLocatorOpen(false)}>
      <header><strong>状态变化定位</strong><button className="vh-btn small" aria-label="关闭状态变化定位" onClick={() => setLocatorOpen(false)}>×</button></header>
      <div className="vh-dialog-body" onKeyDown={event => {
        const target = event.target as HTMLElement | null;
        if (target?.closest('input, select, textarea')) return;
        if (event.key === 'ArrowLeft' && !locating) { event.preventDefault(); void locate('previous'); }
        if (event.key === 'ArrowRight' && !locating) { event.preventDefault(); void locate('next'); }
      }}>
        <div className="vh-locator-row">
          <span>曲线</span>
          <select aria-label="变化定位曲线" value={activeLocatorVarId} onChange={event => { setVariable(event.target.value); setLocated(undefined); setLocatorInfo(''); }}>
            {panel.ids.map(id => {
              const col = tab.columns.find(column => column.id === id);
              const label = col?.name || id;
              const code = col?.telemetryId ?? id;
              return <option key={id} value={id}>{label === code ? label : `${label} · ${code}`}</option>;
            })}
          </select>
        </div>
        <div className="vh-locator-nav">
          <button className="vh-btn" disabled={locating || !activeLocatorVarId} onClick={() => void locate('previous')}>← 上一处变化</button>
          <button className="vh-btn" disabled={locating || !activeLocatorVarId} onClick={() => void locate('next')}>下一处变化 →</button>
        </div>
        <div className="vh-locator-card">
          {locating ? <>
            <span className="vh-muted">正在查找变化…</span>
            <button className="vh-btn small" onClick={() => { search.current?.abort(); setLocating(false); }}>取消查找</button>
          </> : locatorInfo ? <span className="vh-muted">{locatorInfo}</span>
            : located ? <>
              <button type="button" className="vh-locator-time clickable" title="点击查看此样本详情" onClick={() => onSample(located)}>
                {formatReceiveTime(String(located.after.time_ns), 3)}
              </button>
              <div className="vh-locator-transition">
                {formatChangeCellValue(located.before, tab.valueMode, tab.columns.find(col => col.id === located.id))}
                <span className="vh-locator-arrow"> → {formatChangeCellValue(located.after, tab.valueMode, tab.columns.find(col => col.id === located.id))}</span>
              </div>
            </> : <>
              <span className="vh-locator-time">尚未定位变化</span>
              <span className="vh-muted">点击上方按钮或按 ← / → 查找</span>
            </>}
        </div>
        <div className="vh-locator-threshold">
          <span>最小变化幅度 |Δ|</span>
          <input type="number" aria-label="最小变化幅度" min="0" step="any"
            placeholder={isLocatorVarState ? '状态量自动' : '正数或留空'}
            disabled={isLocatorVarState}
            value={activeLocatorThreshold}
            onChange={event => {
              const val = event.target.value;
              setThresholdsByVar(prev => ({ ...prev, [activeLocatorVarId]: val }));
              setLocated(undefined);
              setLocatorInfo('');
            }}/>
        </div>
      </div>
    </HistoryDialog>}
    {customLayoutOpen && <HistoryDialog title="自定义子图布局" className="vh-custom-layout-dialog" onClose={() => setCustomLayoutOpen(false)}>
      <header><strong>自定义子图布局</strong><button className="vh-btn small" aria-label="关闭" onClick={() => setCustomLayoutOpen(false)}>×</button></header>
      <div className="vh-dialog-body">
        <div className="vh-custom-layout-grid">
          <label>行数<input aria-label="子图行数" type="number" min={1} max={6} value={customRows}
            onChange={event => setCustomRows(Math.max(1, Math.min(6, Math.round(Number(event.target.value) || 1))))}/></label>
          <span>×</span>
          <label>列数<input aria-label="子图列数" type="number" min={1} max={6} value={customCols}
            onChange={event => setCustomCols(Math.max(1, Math.min(6, Math.round(Number(event.target.value) || 1))))}/></label>
        </div>
      </div>
      <footer>
        <button className="vh-btn" onClick={() => setCustomLayoutOpen(false)}>取消</button>
        <button className="vh-btn vtm-confirm-action" onClick={() => {
          applyLayout(`${customRows}×${customCols}`);
          setCustomLayoutOpen(false);
        }}>应用</button>
      </footer>
    </HistoryDialog>}
    {view && <ViewportTable key={view.index} view={view} range={range} config={config} tab={tab} controller={controller} close={() => setView(undefined)}/>}
  </section>;
}

function CurveSettingsDialog({ config, defaultMode, activeIndex, setActiveIndex, panel, settings, columns, initialTab, onChange, onVisibilityChange, onPanelChange, onMoveCurve, onReferenceCurve, onLayoutChange, onClose }: {
  config: HistoryFigure;
  activeIndex: number;
  setActiveIndex(index: number): void;
  panel: HistoryFigure['panels'][number];
  settings: PlotSettings;
  columns: HistoryQueryTab['columns'];
  initialTab: 'curves' | 'axes';
  defaultMode: AxisBinding['mode'];
  onChange(settings: PlotSettings): void;
  onVisibilityChange(visible:boolean,id?:string):void;
  onPanelChange(update: Partial<HistoryFigure['panels'][number]>): void;
  onMoveCurve(id: string, to: number): void;
  onReferenceCurve(id: string, to: number): void;
  onLayoutChange(layout: HistoryFigure['layout']): void;
  onClose(): void;
}) {
  const [activeTab, setActiveTab] = useState<'curves' | 'axes'>(initialTab);
  const [varPickerOpen, setVarPickerOpen] = useState(false);
  const [varFilter, setVarFilter] = useState('');
  const highlightVariable = useSearchHighlight(varFilter);
  const showCurvePanel = config.panels.some((_, index) => acceptsCurve(config, activeIndex, index));
  const showReferencePanel = panel.ids.some(id => config.panels.some((_, index) => canReferenceCurve(config, activeIndex, index, id)));
  useEffect(() => { setActiveTab(initialTab); }, [initialTab]);
  const xyRows = panel.type === 'xy' ? panelReferenceIds(panel).map((id, i) => ({
    id, mode: panel.seriesValueModes ? settings.series[i]?.valueMode ?? defaultMode : defaultMode,
  })) : [];
  const trajectories = trajectoriesForPanel(panel, settings, columns, defaultMode);
  const selectedTrajectoryId = panel.selectedTrajectoryId && trajectories.some(item => item.id === panel.selectedTrajectoryId)
    ? panel.selectedTrajectoryId : trajectories[0]?.id;
  const selectedTrajectory = trajectories.find(item => item.id === selectedTrajectoryId);
  const saveTrajectories = (next: HistoryTrajectory[], nextSelectedId = selectedTrajectoryId) => {
    onPanelChange({ trajectories: next, selectedTrajectoryId: nextSelectedId,
      ids: trajectoryAxisIds(next), xId: next[0]?.xId, yId: next[0]?.yId, zId: next[0]?.zId });
  };
  const updateTrajectory = (patch: Partial<HistoryTrajectory>) => {
    if (!selectedTrajectory) return;
    saveTrajectories(trajectories.map(item => item.id === selectedTrajectory.id ? { ...item, ...patch } : item));
  };
  const xyzRows = selectedTrajectory ? (['x','y','z'] as const).map(axis => ({
    id:selectedTrajectory[`${axis}Id`], mode:selectedTrajectory[`${axis}ValueMode`] ?? defaultMode,
  })) : [];
  const changeVariables = (ids: string[]) => {
    if (panel.type !== 'xy' || ids.length < 2) {
      onPanelChange({ids, ...(ids.length < (panel.type === 'xyz' ? 3 : 2) && !timePanel(panel) ? {type:'time'} : {})});
      return;
    }
    const x = ids.find(id => id === xyRows[0]?.id) ?? ids[0]!;
    onPanelChange({ ids:[x, ...ids.filter(id => id !== x)], xId:x, yId:ids.find(id => id !== x) });
  };
  const addTrajectory = () => {
    const availableIds = columns.map(column => column.id);
    const seed = selectedTrajectory ?? trajectories[0];
    const next: HistoryTrajectory = seed ? { ...seed,
      id: globalThis.crypto?.randomUUID?.() ?? `trajectory-${Date.now()}`,
      label: `轨迹 ${trajectories.length + 1}`, color: ['#00897b', '#ed7d31', '#70ad47', '#a55eea'][trajectories.length % 4]!,
      visible: true } : {
      id: globalThis.crypto?.randomUUID?.() ?? `trajectory-${Date.now()}`,
      xId: panel.xId ?? availableIds[0] ?? '', yId: panel.yId ?? availableIds[1] ?? '', zId: panel.zId ?? availableIds[2] ?? '',
      xValueMode: defaultMode, yValueMode: defaultMode, zValueMode: defaultMode,
      label: `轨迹 ${trajectories.length + 1}`, color: '#00897b', visible: true, lineWidth: 1.8, linePattern: 'solid',
    };
    const updated = [...trajectories, next];
    saveTrajectories(updated, next.id);
  };
  const deleteTrajectory = () => {
    if (!selectedTrajectory) return;
    const updated = trajectories.filter(item => item.id !== selectedTrajectory.id);
    saveTrajectories(updated, updated[0]?.id);
  };
  const axisNames: Array<[keyof PlotSettings['axes'], string]> = panel.type === 'time' || panel.type === 'step'
    ? [['x', '时间轴（s）'], ['left', '左 Y 轴'], ['right', '右 Y 轴']]
    : panel.type === 'xy'
      ? [['x', 'X 轴'], ['y', 'Y 轴'], ['right', '右 Y 轴']]
      : [['x', 'X 轴'], ['y', 'Y 轴'], ['z', 'Z 轴']];
  const updateAxis = (axis: keyof PlotSettings['axes'], patch: Partial<PlotSettings['axes'][keyof PlotSettings['axes']]>) => {
    onChange({ ...settings, axes: { ...settings.axes, [axis]: { ...settings.axes[axis], ...patch } } });
  };
  const updateSeries = (key: string, patch: Partial<PlotSettings['series'][number]>) => {
    onChange({ ...settings, series: settings.series.map(series =>
      plotReferenceKey(series.reference) === key ? { ...series, ...patch } : series) });
  };
  const axisOptions: Array<PlotSettings['referenceLines'][number]['axis']> = panel.type === 'xyz' ? ['x', 'y', 'z']
    : panel.type === 'xy' ? ['x', 'y', 'right', 'left'] : ['x', 'left', 'right', 'y'];
  const referenceLines = settings.referenceLines.filter(line => historyReferenceApplies(line, panel.type));
  const referenceName = panel.type === 'xyz' ? '参考平面' : '辅助线';
  const addReferenceLine = () => onChange({ ...settings, referenceLines: [...settings.referenceLines, {
    id: globalThis.crypto?.randomUUID?.() ?? `reference-${Date.now()}`,
    axis: panel.type === 'xy' ? 'y' : panel.type === 'xyz' ? 'z' : 'left', value: 0, label: referenceName, plotType: panel.type,
  }] });
  const displayedSeries = panel.type === 'xyz' ? trajectories : panel.type === 'xy' ? settings.series.slice(1) : settings.series;
  const selection = <CurveSelection count={displayedSeries.filter(s=>s.visible!==false).length}
    total={displayedSeries.length} change={onVisibilityChange}/>;
  const matchesVariable = createSearchMatcher(varFilter);
  const filteredVars = varFilter.trim() ? columns.filter(col => matchesVariable([col.name, col.telemetryId, col.id])) : columns;
  return <HistoryDialog title="曲线设置" className="vh-floating-tool vh-curve-settings-dialog" modal={false}
    initialPosition={{ right: 24, top: 88 }} onClose={onClose}>
    <header><strong>曲线设置</strong><button className="vh-btn small" aria-label="关闭曲线设置" onClick={onClose}>×</button></header>
    <div className="vh-dialog-body">
      <div className="vh-curve-settings-top">
        {config.panels.length > 1 && <label>子图<select aria-label="当前设置子图" value={activeIndex}
          onChange={event => setActiveIndex(Number(event.target.value))}>
          {config.panels.map((_, index) => <option key={index} value={index}>子图 {index + 1}</option>)}
        </select></label>}
        <label>布局<select aria-label="历史绘图布局" value={config.layout}
          onChange={event => onLayoutChange(event.target.value as HistoryFigure['layout'])}>
          {[...new Set<HistoryFigure['layout']>([...layouts, config.layout])].map(layout => <option key={layout}>{layout}</option>)}
        </select></label>
        <label>类型<select aria-label="子图类型" value={panel.type}
          onChange={event => onPanelChange(changePlotType(panel, event.target.value as HistoryPlotType, columns.map(c => c.id)))}>
          <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
          <option value="xy" disabled={panel.ids.length < 2}>XY</option><option value="xyz" disabled={panel.ids.length < 3}>XYZ</option>
        </select></label>
        {panel.type !== 'xyz' && <button type="button" className="vh-btn small" onClick={() => setVarPickerOpen(open => !open)}>当前图曲线…</button>}
        {panel.type === 'xy' && <>
          <label>容差 (ms)<input type="number" min="0" step="any" aria-label="XY 配对容差毫秒" value={Number(panel.toleranceNs ?? '0') / 1_000_000}
            onChange={event => onPanelChange({ toleranceNs: String(Math.round(Number(event.target.value || 0) * 1_000_000)) })}/></label>
        </>}
      </div>
      {varPickerOpen && panel.type !== 'xyz' && <div className="vh-curve-var-picker">
        <div className="vh-curve-var-picker-head">
          <input aria-label="筛选子图变量" placeholder="搜索变量名或 ID" value={varFilter} onChange={event => setVarFilter(event.target.value)}/>
          <ClearSearch value={varFilter} onClear={() => setVarFilter('')}/>
          <button type="button" className="vh-btn small" onClick={() => changeVariables(columns.map(column => column.id))}>添加全部</button>
          <button type="button" className="vh-btn small" onClick={() => onPanelChange({ ids: [], type: 'time' })}>移除全部</button>
        </div>
        <div className="vh-curve-var-checklist">
          {filteredVars.map(column => <label key={column.id} title={column.telemetryId ?? column.id}>
            <input type="checkbox" checked={panel.ids.includes(column.id)} onChange={event => {
              const next = event.target.checked ? [...panel.ids, column.id] : panel.ids.filter(id => id !== column.id);
              changeVariables(next);
            }}/><span>{highlightVariable(column.name || column.id)}
              {varFilter.trim() && column.name && !matchesVariable([column.name]) &&
                <> · {highlightVariable(column.telemetryId || column.id)}</>}</span>
          </label>)}
        </div>
      </div>}
      <div className="vh-curve-settings-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={activeTab === 'curves'} onClick={() => setActiveTab('curves')}>
          {panel.type === 'xyz' ? 'XYZ 轨迹' : panel.type === 'xy' ? 'XY 曲线' : '曲线'}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'axes'} onClick={() => setActiveTab('axes')}>坐标轴与{referenceName}</button>
      </div>
      {activeTab === 'curves' ? (panel.type === 'xyz' ? <div className="vh-figure-trajectories" aria-label="XYZ 轨迹设置">
        {selection}
        <div className="vh-figure-trajectory-toolbar">
          <label>当前轨迹<select aria-label="当前 XYZ 轨迹" value={selectedTrajectoryId ?? ''}
            onChange={event => onPanelChange({ selectedTrajectoryId: event.target.value })}>
            {trajectories.map((trajectory, index) => <option key={trajectory.id} value={trajectory.id}>
              {trajectory.label ? `${index + 1}. ${trajectory.label}` : `轨迹 ${index + 1}`} · {[trajectory.xId, trajectory.yId, trajectory.zId].map(id => columns.find(column => column.id === id)?.name || id).join(' / ')}</option>)}
          </select></label>
          <button className="vh-btn small" type="button" onClick={addTrajectory}>添加轨迹</button>
          <button className="vh-btn small" type="button" disabled={!selectedTrajectory} onClick={deleteTrajectory}>删除当前轨迹</button>
        </div>
        {selectedTrajectory && <>
          <AxisBindings key={selectedTrajectory.id} xyz rows={xyzRows} columns={columns}
            onChange={([x,y,z]) => updateTrajectory({
              xId:x!.id, yId:y!.id, zId:z!.id, xValueMode:x!.mode, yValueMode:y!.mode, zValueMode:z!.mode,
            })}/>
          <div className="vh-figure-trajectory-style">
            <label><input type="checkbox" aria-label="显示当前轨迹" checked={selectedTrajectory.visible !== false}
              onChange={event => updateTrajectory({ visible: event.target.checked })}/>显示轨迹</label>
            <label>标签<input aria-label="当前轨迹标签" value={selectedTrajectory.label ?? ''}
              onChange={event => updateTrajectory({ label: event.target.value })}/></label>
            <label>颜色<input type="color" aria-label="当前轨迹颜色" value={selectedTrajectory.color ?? '#0070c0'}
              onChange={event => updateTrajectory({ color: event.target.value })}/></label>
            <label>线型<select aria-label="当前轨迹线型" value={selectedTrajectory.linePattern ?? 'solid'}
              onChange={event => updateTrajectory({ linePattern: event.target.value as HistoryTrajectory['linePattern'] })}>
              <option value="solid">实线</option><option value="dash">虚线</option>
              <option value="dash-dot">点划线</option><option value="dot">点线</option>
            </select></label>
            <label>线宽<input type="number" min="0.1" max="30" step="0.1" aria-label="当前轨迹线宽"
              value={selectedTrajectory.lineWidth ?? 1.8} onChange={event => updateTrajectory({ lineWidth: Math.min(30, Math.max(.1, Number(event.target.value) || .1)) })}/></label>
          </div>
        </>}
        <div className="vh-figure-trajectory-options">
          <label>容差 (ms)<input type="number" min="0" step="any" aria-label="XYZ 配对容差毫秒" value={Number(panel.toleranceNs ?? '0') / 1_000_000}
            onChange={event => onPanelChange({ toleranceNs: String(Math.round(Number(event.target.value || 0) * 1_000_000)) })}/></label>
          <label><input type="checkbox" checked={panel.showStart !== false} onChange={event => onPanelChange({ showStart: event.target.checked })}/>显示起点</label>
          <label><input type="checkbox" checked={panel.showEnd !== false} onChange={event => onPanelChange({ showEnd: event.target.checked })}/>显示终点</label>
        </div>
        <div className="vh-figure-camera-settings" aria-label="三维视角">
          <strong>三维视角</strong>
          {(['azimuth', 'elevation', 'zoom'] as const).map(key => <label key={key}>{key === 'azimuth' ? '方位角' : key === 'elevation' ? '仰角' : '缩放'}
            <input type="number" value={settings.view3d[key]} onChange={event => onChange({ ...settings,
              view3d: { ...settings.view3d, [key]: Number(event.target.value) } })}/></label>)}
          <button type="button" className="vh-btn small" onClick={() => onChange({ ...settings, view3d: { azimuth: 45, elevation: 28, zoom: 1 } })}>重置视角</button>
        </div>
      </div> : <>
        {panel.type === 'xy' && <AxisBindings key={activeIndex} xyz={false} rows={xyRows} columns={columns}
          onChange={rows => onPanelChange(rebindHistoryXY(panel,columns,rows))}/>}
        {selection}
        <div className="vh-series-table-wrap">
        <table className="vh-series-table" aria-label="每条曲线的样式">
          <thead><tr><th>显示</th><th>遥测</th>{showCurvePanel && <th>所属子图</th>}{showReferencePanel && <th>引用</th>}<th>标签</th><th>颜色</th>{panel.type !== 'xy' && <th>值模式</th>}<th>Y 轴</th><th>线型</th><th>连接</th><th>线宽</th></tr></thead>
          <tbody>{settings.series.map((series, index) => {
            const column = columnForReference(series.reference, columns);
            const label = column?.name ?? series.reference.telemetryId;
            const key = plotReferenceKey(series.reference);
            if (panel.type === 'xy' && index === 0) return null;
            const referenceTargets = column ? config.panels.flatMap((_, target) => canReferenceCurve(config, activeIndex, target, column.id) ? [target] : []) : [];
            return <tr key={key}>
              <td><input type="checkbox" aria-label={`显示 ${label}`} checked={series.visible} onChange={event => { if (column) onVisibilityChange(event.target.checked,column.id); }}/></td>
              <td className="vh-series-name-cell" title={`${label} · ${series.reference.telemetryId}`}><strong>{label}</strong><small>{series.reference.telemetryId}</small></td>
              {showCurvePanel && <td><select aria-label={`${label} 所属子图`} value={activeIndex} disabled={!column}
                onChange={event => { if (column) onMoveCurve(column.id, Number(event.target.value)); }}>
                {config.panels.map((_, target) => (target === activeIndex || (column && acceptsCurve(config, activeIndex, target, column.id)))
                  && <option key={target} value={target}>子图 {target + 1}</option>)}
              </select></td>}
              {showReferencePanel && <td>{column && referenceTargets.length > 0 && <select aria-label={`${label} 引用到子图`} value=""
                onChange={event => onReferenceCurve(column.id, Number(event.target.value))}>
                <option value="" disabled>引用到…</option>
                {referenceTargets.map(target => <option key={target} value={target}>{config.panels[target]?.title || `子图 ${target + 1}`}</option>)}
              </select>}</td>}
              <td><input aria-label={`${label} 标签`} value={series.label ?? ''} onChange={event => updateSeries(key, { label: event.target.value })}/></td>
              <td><input type="color" aria-label={`${label} 颜色`} value={series.color} onChange={event => updateSeries(key, { color: event.target.value })}/></td>
              {panel.type !== 'xy' && <td><select aria-label={`${label} 值模式`} value={series.valueMode} onChange={event => updateSeries(key, { valueMode: event.target.value as 'decoded' | 'raw' })}>
                <option value="decoded">解码值</option><option value="raw">原码</option>
              </select></td>}
              <td><select aria-label={`${label} Y 轴`} value={series.axis} onChange={event => updateSeries(key, { axis: event.target.value as 'left' | 'right' })}>
                <option value="left">左轴</option><option value="right">右轴</option>
              </select></td>
              <td><select aria-label={`${label} 线型`} value={series.linePattern} onChange={event => updateSeries(key, { linePattern: event.target.value as PlotSettings['series'][number]['linePattern'] })}>
                <option value="solid">实线</option><option value="dash">虚线</option><option value="dash-dot">点划线</option><option value="dot">点线</option>
              </select></td>
              <td><select aria-label={`${label} 连接`} value={series.style} onChange={event => updateSeries(key, { style: event.target.value as 'line' | 'step' })}>
                <option value="line">折线</option><option value="step">阶梯</option>
              </select></td>
              <td><input type="number" min="0.1" max="30" step="0.1" aria-label={`${label} 线宽`} value={series.lineWidth}
                onChange={event => updateSeries(key, { lineWidth: Math.min(30, Math.max(.1, Number(event.target.value) || .1)) })}/></td>
            </tr>;
          })}</tbody>
        </table>
      </div></>) : <>
        <div className="vh-axes-grid">
          {axisNames.map(([axis, title]) => <div className="vh-axis-row" key={axis}>
            <strong>{title}</strong>
            <input aria-label={`${title}名称`} placeholder="坐标轴名称" value={settings.axes[axis].label ?? ''}
              onChange={event => updateAxis(axis, { label: event.target.value })}/>
            <select aria-label={`${title}范围模式`} value={settings.axes[axis].automatic ? 'auto' : 'manual'}
              onChange={event => updateAxis(axis, { automatic: event.target.value === 'auto' })}>
              <option value="auto">自动</option><option value="manual">手动</option>
            </select>
            <input type="number" aria-label={`${title}最小值`} placeholder="最小值" disabled={settings.axes[axis].automatic}
              value={settings.axes[axis].min ?? ''}
              onChange={event => updateAxis(axis, { automatic: false, min: event.target.value === '' ? undefined : Number(event.target.value) })}/>
            <input type="number" aria-label={`${title}最大值`} placeholder="最大值" disabled={settings.axes[axis].automatic}
              value={settings.axes[axis].max ?? ''}
              onChange={event => updateAxis(axis, { automatic: false, max: event.target.value === '' ? undefined : Number(event.target.value) })}/>
          </div>)}
        </div>
        <div className="vh-legend-row-settings">
          <label><input type="checkbox" checked={settings.showLegend}
            onChange={event => onChange({ ...settings, showLegend: event.target.checked })}/>显示图例</label>
          <button type="button" className="vh-btn small" onClick={() => onChange({
            ...settings, legend: { ...settings.legend, positionMode: 'right', sizeMode: 'auto', x: 76, y: 4 },
          })}>恢复默认图例位置和大小</button>
        </div>
        <div className="vh-figure-reference-lines" aria-label={`绘图${referenceName}`}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <strong>{referenceName}</strong>
            <button type="button" className="vh-btn small" onClick={addReferenceLine}>添加{referenceName}</button>
            {referenceLines.length > 0 && <button type="button" className="vh-btn small"
              onClick={() => onChange({ ...settings, referenceLines: settings.referenceLines.filter(line => !historyReferenceApplies(line, panel.type)) })}>清除全部</button>}
          </div>
          {referenceLines.map(line => <div key={line.id} className="vh-figure-reference-row">
            <select aria-label={`${referenceName}坐标轴`} value={line.axis} onChange={event => onChange({ ...settings, referenceLines: settings.referenceLines.map(item =>
              item.id === line.id ? { ...item, axis: event.target.value as PlotSettings['referenceLines'][number]['axis'], timeNs: undefined } : item) })}>
              {axisOptions.map(axis => <option key={axis} value={axis}>{axis}</option>)}
            </select>
            <input aria-label={`${referenceName}数值`} type="number" value={line.value} onChange={event => onChange({ ...settings,
              referenceLines: settings.referenceLines.map(item => item.id === line.id ? { ...item, value: Number(event.target.value), timeNs: undefined } : item) })}/>
            <input aria-label={`${referenceName}标签`} value={line.label} onChange={event => onChange({ ...settings,
              referenceLines: settings.referenceLines.map(item => item.id === line.id ? { ...item, label: event.target.value } : item) })}/>
            <button type="button" className="vh-btn small" aria-label={`删除${referenceName}`} onClick={() => onChange({ ...settings, referenceLines: settings.referenceLines.filter(item => item.id !== line.id) })}>删除</button>
          </div>)}
        </div>
      </>}
    </div>
    <footer><button type="button" className="vh-btn vtm-confirm-action" onClick={onClose}>完成</button></footer>
  </HistoryDialog>;
}

// Never send a speculative query for a hidden panel. A resize may generate
// dozens of readings; the canvas scales immediately, but fetch only the last.
// The time-series reader keeps first/last/extrema per pixel, not per screen.
// Only budget the full overview; zoom always requests the visible samples anew.
export function historyReadWidth(type: HistoryPlotType, width: number, curves: number,
    fullWindow: boolean, fromNs: string, toNs: string) {
  if (width < 240 || (type !== 'time' && type !== 'step')) return width;
  const axis = historyPlotInsets(type, width);
  const graph = Math.max(240, Math.ceil(width - axis.left - axis.right));
  if (!fullWindow || BigInt(toNs) - BigInt(fromNs) < 86400_000_000_000n) return graph;
  return Math.min(graph, 1600, Math.max(480, Math.floor(12000 / Math.max(1, curves))));
}

export function historyViewportSizing(apply: (width: number) => void) {
  let current = 0, target = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    measure(width: number) {
      const next = width > 0 ? Math.max(240, Math.round(width)) : 0;
      if (target === next) return;
      target = next;
      clearTimeout(timer);
      if (current === target) return;
      if (!current || !target) { current = target; apply(current); return; }
      timer = setTimeout(() => { current = target; apply(current); }, 100);
    },
    dispose() { clearTimeout(timer); },
  };
}

function FigurePanel({ panel, range, tab, controller, changeRange, onSample, axisOptions, settings,
  onSettingsChange, onVisibilityChange, onAxesChange, boxZoom, onBoxZoomEnd, referenceLinked, referenceTimeNs, onReferenceTimeChange,
  linkedReferencePreview, onReferencePreview, cameraPan, onCameraPanChange, showStart, showEnd,
  changeMarker, onClearChangeMarker, onOpenSettings, onLocateCurve, onFitAll, onCopyImage, onNotify, onLegendCurveDrag }: {
  panel: HistoryFigure['panels'][number]; range: Range; tab: HistoryQueryTab; controller: HistoryController;
  changeRange(fromNs: string, toNs: string): void; onSample(value: Json): void;
  axisOptions: Array<{ variableId: string; name: string; unit?: string; isState?: boolean; reference?: Reference }>;
  settings: PlotSettings;
  onSettingsChange(settings: PlotSettings): void;
  onVisibilityChange(visible:boolean,id?:string):void;
  onAxesChange(axes: HistoricalPlotAxes): void;
  boxZoom: boolean; onBoxZoomEnd(): void; referenceLinked: boolean; referenceTimeNs?: string; onReferenceTimeChange(timeNs?: string): void;
  linkedReferencePreview?: ReferenceLine; onReferencePreview(line?: ReferenceLine): void;
  cameraPan: { x: number; y: number }; onCameraPanChange(pan: { x: number; y: number }): void;
  showStart: boolean; showEnd: boolean;
  changeMarker?: { variableId: string; timeNs: string; beforeText: string; afterText: string };
  onClearChangeMarker?(): void;
  onOpenSettings?(tab?: 'curves' | 'axes'): void;
  onLocateCurve?(variableId: string): void;
  onFitAll?(): void;
  onCopyImage?(): void;
  onNotify?(message: string): void;
  onLegendCurveDrag?: HistoryPlotProps['onLegendCurveDrag'];
}) {
  const element = useRef<HTMLDivElement>(null);
  const requestGeneration = useRef(0);
  const fullWindowCache = useRef(new Map<string, HistoricalPlotSeries[]>());
  const recentWindowCache = useRef<{ key: string; series: HistoricalPlotSeries[] }>();
  const [width, setWidth] = useState(0);
  const [series, setSeries] = useState<HistoricalPlotSeries[]>();
  const [rendered, setRendered] = useState<{ fromNs: string; toNs: string; seriesCount: number; pointCount: number; isolatedPointCount: number; pixelWidth: number; type: string; axesKey: string }>();
  const [phase, setPhase] = useState<'read' | 'decode' | 'draw' | ''>('');
  const loading = !!phase;
  useEffect(() => {
    if (phase !== 'draw') return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setPhase(current => current === 'draw' ? '' : current));
    });
    return () => cancelAnimationFrame(frame);
  }, [phase, rendered]);
  const [error, setError] = useState('');
  const useSeriesValueModes = panel.seriesValueModes === true;
  const useExplicitPlotSettings = panel.settingsOrigin === 'template' || panel.settingsOrigin === 'edited';
  const workbenchValueMode = tab.valueMode === 'raw' ? 'raw' : 'decoded';
  const trajectories = useMemo(() => trajectoriesForPanel(panel, settings, tab.columns, workbenchValueMode),
    [panel, settings, tab.columns, workbenchValueMode]);
  const plotIds = panel.type === 'xyz' ? trajectoryAxisIds(trajectories)
    : panel.type === 'xy' ? panelReferenceIds(panel) : panel.ids;
  const idKey = JSON.stringify(plotIds);
  const xId = trajectories[0]?.xId ?? panel.xId ?? panel.ids[0] ?? '';
  const yId = trajectories[0]?.yId ?? panel.yId ?? panel.ids.find(id => id !== xId) ?? panel.ids[1] ?? '';
  const zId = trajectories[0]?.zId ?? panel.zId ?? panel.ids.find(id => id !== xId && id !== yId) ?? panel.ids[2] ?? '';
  const toleranceNs = panel.toleranceNs ?? '0';
  const seriesMode = (id: string) => settings.series.find(item => {
    const column = tab.columns.find(value => value.id === id);
    return column && plotReferenceKey(item.reference) === plotReferenceKey(referenceForColumn(column));
  })?.valueMode ?? workbenchValueMode;
  const trajectoryMode = (trajectory: HistoryTrajectory, axis: 'x' | 'y' | 'z') => trajectory[`${axis}ValueMode`]
    ?? (useSeriesValueModes ? seriesMode(trajectory[`${axis}Id`]) : workbenchValueMode);
  const valueModes = Object.fromEntries(plotIds.map(id => {
    const trajectory = trajectories.find(item => item.xId === id || item.yId === id || item.zId === id);
    if (!trajectory) return [id, useSeriesValueModes ? seriesMode(id) : workbenchValueMode];
    const axis = trajectory.xId === id ? 'x' : trajectory.yId === id ? 'y' : 'z';
    return [id, trajectoryMode(trajectory, axis)];
  }));
  const valueModesKey = JSON.stringify(valueModes);
  const trajectoriesKey = JSON.stringify(trajectories.map(trajectory => [trajectory.id, trajectory.xId, trajectory.yId,
    trajectory.zId, trajectoryMode(trajectory, 'x'), trajectoryMode(trajectory, 'y'), trajectoryMode(trajectory, 'z')]));
  const hoverValueModesBySeriesId = useMemo(() => {
    const modes = new Map<string, 'raw' | 'decoded'>();
    for (const [id, mode] of Object.entries(valueModes))
      if (mode === 'raw' || mode === 'decoded') modes.set(id, mode);
    for (const trajectory of trajectories) modes.set(trajectory.id, trajectoryMode(trajectory, 'z'));
    return modes;
  }, [valueModesKey, trajectoriesKey]);
  const time = panel.type === 'time' || panel.type === 'step';
  const assignedSeries = useMemo(() => time ? series?.filter(item => plotIds.includes(item.variableId)) : series,
    [time, series, idKey]);
  // XY and XYZ keep the original query interval, including borrowed figures.
  const fromNs = time ? range.fromNs : tab.fromNs;
  const toNs = time ? range.toNs : tab.toNs;
  const fullWindow = fromNs === tab.fromNs && toNs === tab.toNs;
  const readWidth = historyReadWidth(panel.type, width, plotIds.length, fullWindow, fromNs, toNs);
  const plotBaseKey = JSON.stringify([tab.queryId, idKey, panel.type, tab.valueMode, readWidth, xId, yId, zId,
    toleranceNs, valueModesKey, trajectoriesKey]);
  const axesKey = JSON.stringify([xId,yId,zId,toleranceNs,trajectoriesKey,settings.axes,settings.view3d]);
  const plotWindowKey = JSON.stringify([plotBaseKey, fromNs, toNs]);
  useLayoutEffect(() => {
    if (!element.current) return;
    const sizing = historyViewportSizing(setWidth);
    if (typeof ResizeObserver === 'undefined') {
      sizing.measure(element.current.getBoundingClientRect().width || 760);
      return;
    }
    sizing.measure(element.current.clientWidth);
    const observer = new ResizeObserver(entries => {
      if (entries[0]) sizing.measure(entries[0].contentRect.width);
    });
    observer.observe(element.current);
    return () => { observer.disconnect(); sizing.dispose(); };
  }, []);
  useEffect(() => {
    if (!plotIds.length || readWidth < 240) { setPhase(''); return; }
    const cached = fullWindow ? fullWindowCache.current.get(plotBaseKey)
      : recentWindowCache.current?.key === plotWindowKey ? recentWindowCache.current.series : undefined;
    if (cached) {
      setSeries(cached);
      setRendered({ fromNs, toNs, seriesCount: cached.length,
        pointCount: cached.reduce((count,item)=>count+(item.isolatedSamples?.count??item.points.length),0),
        isolatedPointCount: cached.reduce((count,item)=>count+(item.isolatedSamples?.count??0),0),
        pixelWidth: readWidth, type: panel.type, axesKey });
      setError('');
      setPhase('');
      return;
    }
    const request = new AbortController();
    const generation = ++requestGeneration.current;
    setPhase('read');
    setError('');
    void controller.request('query.plot', { queryId: tab.queryId, variableIds: plotIds, fromNs, toNs,
      plotType: panel.type, pixelWidth: readWidth, valueMode: workbenchValueMode, valueModes,
      representation: 'viewport',
      ...(panel.type === 'xy' ? { pairedEncoding: 'binary-v1', xTelemetryId: xId, yTelemetryIds: plotIds.filter(id => id !== xId),
        xValueMode: useSeriesValueModes ? seriesMode(xId) : workbenchValueMode, toleranceNs } : {}),
      ...(panel.type === 'xyz' ? { pairedEncoding: 'binary-v1', trajectories: trajectories.map(trajectory => ({ id: trajectory.id,
        xTelemetryId: trajectory.xId, yTelemetryId: trajectory.yId, zTelemetryId: trajectory.zId,
        xValueMode: trajectoryMode(trajectory, 'x'), yValueMode: trajectoryMode(trajectory, 'y'),
        zValueMode: trajectoryMode(trajectory, 'z'), toleranceNs })), toleranceNs } : {}) }, request.signal)
      .then(result => {
        if (request.signal.aborted || generation !== requestGeneration.current) return;
        setPhase('decode');
        return decodeHistoryViewport(result as Parameters<typeof decodeHistoryViewport>[0], request.signal).then(nextSeries => {
          if (request.signal.aborted || generation !== requestGeneration.current) return;
          setSeries(nextSeries);
          if (fullWindow) {
            fullWindowCache.current.delete(plotBaseKey);
            fullWindowCache.current.set(plotBaseKey, nextSeries);
            while (fullWindowCache.current.size > 2) fullWindowCache.current.delete(fullWindowCache.current.keys().next().value!);
          } else recentWindowCache.current = { key: plotWindowKey, series: nextSeries };
          setRendered({ fromNs, toNs, seriesCount: nextSeries.length,
            pointCount: nextSeries.reduce((count,item)=>count+(item.isolatedSamples?.count??item.points.length),0),
            isolatedPointCount: nextSeries.reduce((count,item)=>count+(item.isolatedSamples?.count??0),0),
            pixelWidth: readWidth, type: panel.type, axesKey });
          setPhase('draw');
        });
      })
      .catch(error => {
        if (!request.signal.aborted && generation === requestGeneration.current) {
          setError(error.message);
          setPhase('');
        }
      });
    return () => { request.abort(); };
  }, [controller, tab.queryId, idKey, panel.type, fromNs, toNs, readWidth, tab.valueMode, xId, yId, zId, toleranceNs, valueModesKey, trajectoriesKey,
    plotBaseKey, plotWindowKey, fullWindow]);
  const readExactHover = useCallback(async (point: HistoricalPlotPoint, variableId: string, signal: AbortSignal, mode?: 'raw' | 'engineering') => {
    const result = await controller.inspectSample(tab.queryId, variableId, point, signal);
    const sample = result?.sample as Json | undefined;
    if (!sample) return;
    const telemetryId = typeof point.sampleIdentity?.telemetryId === 'string'
      ? point.sampleIdentity.telemetryId : undefined;
    const hoverMode = tab.valueMode === 'both' ? 'both' : mode ??
      historyHoverValueMode(tab.valueMode, panel.type, variableId, telemetryId, hoverValueModesBySeriesId);
    const value = historyReading({
      raw: sample.raw_value ?? sample.raw ?? sample.rawHex, engineering: sample.engineering_value ?? sample.engineering,
      enumText: sample.enum_text || sample.enumText || sample.stateText || historyEnum(point), display: sample.display_value ?? sample.display,
    }, hoverMode);
    const timeNs = String(sample.receive_ns ?? sample.time_ns ?? point.receiveNs);
    return `${value || '无值'}\n${formatReceiveTime(timeNs, 3)}`;
  }, [controller, tab.queryId, tab.valueMode, panel.type, valueModesKey, trajectoriesKey]);
  const renderedYIds = panel.type === 'xy' ? plotIds.filter(id => id !== xId) : [];
  const renderedTrajectories = panel.type === 'xyz' ? trajectories.map(trajectory => ({ id: trajectory.id,
    xId: trajectory.xId, yId: trajectory.yId, zId: trajectory.zId })) : [];
  return <div ref={element} className="vh-plot-data" aria-busy={loading}
    data-history-plot-state="true" data-rendered-from-ns={rendered?.fromNs ?? ''}
    data-rendered-to-ns={rendered?.toNs ?? ''} data-rendered-series-count={rendered?.seriesCount ?? 0}
    data-rendered-point-count={rendered?.pointCount ?? 0} data-rendered-isolated-point-count={rendered?.isolatedPointCount ?? 0}
    data-rendered-pixel-width={rendered?.pixelWidth ?? 0} data-rendered-plot-type={rendered?.type ?? ''}
    data-rendered-axis-key={rendered?.axesKey ?? ''} data-rendered-query-id={tab.queryId}
    data-rendered-variable-ids={JSON.stringify(plotIds)} data-rendered-x-id={panel.type === 'xy' ? xId : ''}
    data-rendered-y-ids={JSON.stringify(renderedYIds)} data-rendered-z-id={panel.type === 'xyz' ? zId : ''}
    data-rendered-trajectories={JSON.stringify(renderedTrajectories)}>
    {error && <p role="alert" className="vh-error">{error}</p>}
    {loading && <p className="vh-plot-loading" role="status">
      {phase === 'read' ? '读取曲线数据' : phase === 'decode' ? '解析绘图数据' : '绘制曲线'} · {plotIds.length} 项
    </p>}
    {!plotIds.length ? <p className="vh-muted">在曲线设置中选择变量或添加 XYZ 轨迹。</p> : assignedSeries ? <HistoryPlot
      data={{ series: assignedSeries, fromNs, toNs }} mode={panel.type} valueMode={tab.valueMode === 'raw' ? 'raw' : 'engineering'}
      commandMarkers={time ? tab.commandMarkers : undefined}
      width={width} showControls={false} fullFromNs={tab.fromNs} fullToNs={tab.toNs}
      axes={{ xId, yId, zId, toleranceNs }} axisOptions={axisOptions} onAxesChange={onAxesChange}
      plotSettings={settings} useSeriesValueModes={useSeriesValueModes} useExplicitPlotSettings={useExplicitPlotSettings}
      trajectories={panel.type === 'xyz' ? trajectories : undefined}
      showStart={showStart} showEnd={showEnd}
      cameraPan={cameraPan} onCameraPanChange={onCameraPanChange}
      onPlotSettingsChange={onSettingsChange} onVisibilityChange={onVisibilityChange}
      boxZoom={boxZoom} onBoxZoomEnd={onBoxZoomEnd} referenceLinked={referenceLinked} referenceTimeNs={referenceTimeNs}
      onReferenceTimeChange={onReferenceTimeChange} linkedReferencePreview={linkedReferencePreview} onReferencePreview={onReferencePreview}
      onWindowChange={time ? changeRange : undefined}
      onHover={readExactHover}
      changeMarker={changeMarker}
      onClearChangeMarker={onClearChangeMarker}
      onOpenSettings={onOpenSettings}
      onLocateCurve={onLocateCurve}
      onFitAll={onFitAll}
      onCopyImage={onCopyImage}
      onNotify={onNotify}
      onLegendCurveDrag={onLegendCurveDrag}
      onInspect={(point, variableId) => void controller.inspectSample(tab.queryId, variableId, point)
        .then(value => { if (value) onSample(value); }).catch(error => setError(error.message))}/> : null}
  </div>;
}

function ViewportTable({ view, range, config, tab, controller, close }: {
  view: { index: number; range: Range }; range: Range; config: HistoryFigure; tab: HistoryQueryTab; controller: HistoryController; close(): void;
}) {
  const [windowRange, setWindowRange] = useState(view.range);
  const [index, setIndex] = useState(view.index);
  const [mode, setMode] = useState(tab.valueMode);
  const [limit, setLimit] = useState(100);
  const [page, setPage] = useState(0);
  const [cursors, setCursors] = useState<string[]>(['0']);
  const [rows, setRows] = useState<HistoryRow[]>([]);
  const [next, setNext] = useState<string>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<ClipboardCell[]>([]);
  const [copyMenu, setCopyMenu] = useState<{ left: number; top: number }>();
  const [writing, setWriting] = useState(false);
  const outputRequest = useRef<AbortController>();
  useEffect(() => () => outputRequest.current?.abort(), []);
  const selectionRef = useRef<ClipboardCell[]>([]);
  const anchorRef = useRef<ClipboardCell | undefined>(undefined);
  const draggingRef = useRef(false);
  const dragMovedRef = useRef(false);
  const panel = config.panels[index]!;
  const columns = tab.columns.filter(column => panel.ids.includes(column.id));
  const params = { queryId: tab.queryId, ...windowRange, variableIds: panel.ids };
  const sameCell = (left: ClipboardCell, right: ClipboardCell) => left.row === right.row && left.column === right.column;
  const commitSelection = (next: ClipboardCell[]) => {selectionRef.current = next;setSelection(next);};
  const cellSelected = (cell: ClipboardCell) => selection.some(current => sameCell(current, cell));
  const selectCell = (cell: ClipboardCell, modifiers: { toggle?: boolean; extend?: boolean } = {}) => {
    const next = updateClipboardSelection(selectionRef.current, anchorRef.current, cell, modifiers);
    anchorRef.current = next.anchor;commitSelection(next.selection);
  };
  const clearSelection = () => {anchorRef.current=undefined;draggingRef.current=false;dragMovedRef.current=false;commitSelection([]);};
  const resetPage = () => {setPage(0);setCursors(['0']);clearSelection();setCopyMenu(undefined);};
  useEffect(() => {clearSelection();setCopyMenu(undefined);}, [tab.queryId,index,mode,page,limit,windowRange.fromNs,windowRange.toNs]);
  useEffect(() => {
    const stopDragging = () => {draggingRef.current=false;};
    window.addEventListener('mouseup',stopDragging);
    return () => window.removeEventListener('mouseup',stopDragging);
  }, []);
  useEffect(() => {
    const request = new AbortController();
    setBusy(true); setStatus('读取当前视窗的原始观测…'); setRows([]); setNext(undefined);
    void controller.request('query.page', { ...params, sampling: 'raw', limit, afterCursor: cursors[page] }, request.signal)
      .then(result => { if (!request.signal.aborted) {
        setRows(result.rows ?? []); setNext(result.hasMore && result.nextCursor != null ? String(result.nextCursor) : undefined);
        setStatus((result.rows?.length ?? 0) + ' 行'); setBusy(false);
      } }).catch(error => { if (!request.signal.aborted) {setStatus(error.message);setBusy(false);} });
    return () => request.abort();
  }, [controller, tab.queryId, windowRange.fromNs, windowRange.toNs, index, limit, page]);
  type ViewportValueColumn = { key: string; variableId: string; source: HistoryColumn; field: 'raw' | 'decoded'; group: string; subheader: string };
  const valueColumns: ViewportValueColumn[] = columns.flatMap(column => {
    const group = column.name || column.telemetryId || column.id;
    const fields: ViewportValueColumn['field'][] = mode === 'both' ? ['raw','decoded'] : [mode === 'raw' ? 'raw' : 'decoded'];
    return fields.map(field => ({ key: `${column.id}:${field}`, variableId: column.id, source: column, field, group,
      subheader: field === 'raw' ? '原码' : '解码值' }));
  });
  const tableRef = useRef<HTMLDivElement>(null);
  const { tableWidth, colgroup, resizer } = useHistoryTableWidths(tableRef, valueColumns,
    'vtsuite.history.viewportWidths.' + (controller.getSnapshot().modelId || 'workstation'), false);
  const headerRows = [
    ['接收时间', ...valueColumns.map(column => column.group)],
    ['', ...valueColumns.map(column => column.subheader)],
  ];
  const valueText = (cell: Json | undefined, column: ViewportValueColumn) => {
    if (!cell) return '';
    if (column.field === 'raw') return historyRawText(cell, column.source);
    const value = cell.display ?? cell.engineering ?? cell.display_value ?? cell.engineering_value;
    return value == null ? '' : String(value);
  };
  const displayRows = rows.map(row => [formatReceiveTime(row.timeNs,3), ...valueColumns.map(column => valueText(row.values[column.variableId],column))]);
  const copySelection = (includeHeaders = false, entireRows = false) => {
    const text = selectionToTsv({ rows: displayRows, headerRows, selection, includeHeaders, entireRows,
      rowSelection: 'selected', columnSelection: 'selected', fieldFormat: 'quote', lineEnding: '\r\n' });
    if (text === undefined) return;
    const selectedRows = new Set(selection.map(cell => cell.row)).size;
    void navigator.clipboard.writeText(text).then(() => setStatus(`已复制选中的 ${selectedRows} 行${includeHeaders ? '（含表头）' : ''}。`))
      .catch(() => setStatus('系统剪贴板不可用。'));
    setCopyMenu(undefined);
  };
  const showCopyMenu = (cell: ClipboardCell, clientX: number, clientY: number) => {
    if (!selectionRef.current.some(current => sameCell(current,cell))) {
      anchorRef.current=cell;commitSelection([cell]);
    }
    setCopyMenu({left:Math.max(8,Math.min(clientX,window.innerWidth-205)),top:Math.max(8,Math.min(clientY,window.innerHeight-168))});
  };
  const handleCellClick = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
    if (dragMovedRef.current) {dragMovedRef.current=false;draggingRef.current=false;return;}
    if (draggingRef.current) draggingRef.current=false;
    selectCell(cell,{toggle:event.ctrlKey||event.metaKey,extend:event.shiftKey});
  };
  const handleCellMouseDown = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
    if(event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey)return;
    draggingRef.current=true;dragMovedRef.current=false;anchorRef.current=cell;commitSelection([cell]);event.currentTarget.focus();
  };
  const handleCellMouseEnter = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
    if(!draggingRef.current||event.buttons===0)return;
    if(!sameCell(anchorRef.current??cell,cell))dragMovedRef.current=true;
    selectCell(cell,{extend:true});
  };
  const handleCellContextMenu = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
    event.preventDefault();showCopyMenu(cell,event.clientX,event.clientY);
  };
  const parseCell = (target: EventTarget | null): ClipboardCell | undefined => {
    const element=(target as HTMLElement | null)?.closest<HTMLElement>('[data-copy-row][data-copy-column]');
    if(!element)return undefined;
    const row=Number(element.dataset.copyRow),column=Number(element.dataset.copyColumn);
    return Number.isInteger(row)&&Number.isInteger(column)?{row,column}:undefined;
  };
  const handleTableKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='c'){event.preventDefault();copySelection();return;}
    if(event.key==='Escape'&&copyMenu){event.preventDefault();event.stopPropagation();setCopyMenu(undefined);return;}
    const current=parseCell(event.target);
    if((event.key==='ContextMenu'||event.shiftKey&&event.key==='F10')&&current){
      event.preventDefault();
      const rect=(event.target as HTMLElement).closest<HTMLElement>('[data-copy-row][data-copy-column]')?.getBoundingClientRect();
      if(rect)showCopyMenu(current,rect.left+Math.min(rect.width/2,80),rect.bottom);
      return;
    }
    if(!current||!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.key))return;
    event.preventDefault();
    const row=Math.max(0,Math.min(displayRows.length-1,current.row+(event.key==='ArrowUp'?-1:event.key==='ArrowDown'?1:0)));
    const column=Math.max(0,Math.min(valueColumns.length,current.column+(event.key==='ArrowLeft'?-1:event.key==='ArrowRight'?1:0)));
    const nextCell={row,column};
    document.querySelector<HTMLElement>(`.vh-viewport-dialog [data-copy-row="${row}"][data-copy-column="${column}"]`)?.focus();
    selectCell(nextCell,{extend:event.shiftKey});
  };
  const selectCurrentPage = () => {
    const all = displayRows.flatMap((row,rowIndex) => row.map((_,column) => ({row:rowIndex,column})));
    anchorRef.current = all[0];commitSelection(all);
  };
  const exportRows = async (format: 'csv' | 'xlsx') => {
    if (outputRequest.current) return;
    const request = new AbortController();
    outputRequest.current = request;
    setWriting(true);
    setStatus('正在导出当前视窗的全部原始观测…');
    try {
      const result = await controller.request('query.export', { ...params, format, valueMode: mode }, request.signal);
      if (!request.signal.aborted) setStatus('已保存至 ' + result.path);
    } catch (error) {
      if (!request.signal.aborted) setStatus(error instanceof Error ? error.message : String(error));
    } finally { outputRequest.current = undefined; setWriting(false); }
  };
  return <HistoryDialog title="当前视窗数据" className="wide vh-viewport-dialog" modal={false} onClose={close}>
      <header><strong>当前视窗数据</strong><button className="vh-btn" aria-label="关闭当前视窗数据" onClick={close}>×</button></header>
      <div className="vh-result-toolbar">
        <label>子图<select value={index} onChange={event => {setIndex(Number(event.target.value));resetPage();}}>
          {config.panels.map((value, i) => <option key={i} value={i} disabled={!value.ids.length || !['time','step'].includes(value.type)}>子图 {i+1}</option>)}
        </select></label>
        <label>显示<select value={mode} onChange={event => setMode(event.target.value as typeof mode)}><option value="engineering">解码值</option><option value="raw">原码</option><option value="both">原码 + 解码值</option></select></label>
        <button className="vh-btn" disabled={busy || writing} onClick={() => {setWindowRange(range);resetPage();}}>更新为当前视窗</button>
        <button className="vh-btn" disabled={!selection.length||busy} onClick={() => copySelection()}>复制选中</button>
        <button className="vh-btn" disabled={busy || writing} onClick={() => void exportRows('csv')}>导出 CSV</button>
        <button className="vh-btn" disabled={busy || writing} onClick={() => void exportRows('xlsx')}>导出 XLSX</button>
        {writing && <button className="vh-btn" onClick={() => { outputRequest.current?.abort(); setStatus('已取消导出。'); }}>取消导出</button>}
      </div>
      <div ref={tableRef} className="vh-table-wrap" onKeyDown={handleTableKeyDown} onMouseUp={() => {draggingRef.current=false;}}>
        <table className="vh-table" style={{ width: tableWidth }}>{colgroup}<thead>
          <tr><th rowSpan={2}>接收时间{resizer('time')}</th>{columns.map((column,i)=><th key={column.id} colSpan={mode==='both'?2:1}>{column.name||column.telemetryId||column.id}{resizer(valueColumns[mode==='both'?i*2+1:i]!.key)}</th>)}</tr>
          <tr>{valueColumns.map(column=><th key={column.key}>{column.subheader}{resizer(column.key)}</th>)}</tr>
        </thead><tbody>{rows.map((row,rowIndex)=><tr key={row.rowId??rowIndex}>
          <td title={row.timeNs} data-copy-row={rowIndex} data-copy-column={0} tabIndex={0}
            aria-selected={cellSelected({row:rowIndex,column:0})}
            className={cellSelected({row:rowIndex,column:0})?'vh-copy-selected':undefined}
            onMouseDown={event=>handleCellMouseDown(event,{row:rowIndex,column:0})}
            onMouseEnter={event=>handleCellMouseEnter(event,{row:rowIndex,column:0})}
            onClick={event=>handleCellClick(event,{row:rowIndex,column:0})}
            onContextMenu={event=>handleCellContextMenu(event,{row:rowIndex,column:0})}>{formatReceiveTime(row.timeNs,3)}</td>
          {valueColumns.map((column,columnIndex)=>{
            const cell=row.values[column.variableId],copyCell={row:rowIndex,column:columnIndex+1};
            const selected=cellSelected(copyCell),quality=String(cell?.quality_text??cell?.quality??'');
            return <td key={`${row.rowId??rowIndex}:${column.key}`} data-copy-row={rowIndex} data-copy-column={copyCell.column}
              tabIndex={0} aria-selected={selected} title={quality} className={selected?'vh-copy-selected':undefined}
              onMouseDown={event=>handleCellMouseDown(event,copyCell)} onMouseEnter={event=>handleCellMouseEnter(event,copyCell)}
              onClick={event=>handleCellClick(event,copyCell)} onContextMenu={event=>handleCellContextMenu(event,copyCell)}
              onDoubleClick={() => {if(cell?.session&&cell?.sequence)void controller.loadPacket(tab.queryId,{...row,session:cell.session,sequence:cell.sequence});}}>
              {displayRows[rowIndex]![columnIndex+1]}</td>;
          })}
        </tr>)}</tbody></table>
      </div>
      {copyMenu&&<div className="vh-copy-menu" role="menu" aria-label="当前视窗数据复制菜单"
        style={{left:copyMenu.left,top:copyMenu.top}} onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setCopyMenu(undefined);}}}>
        <button type="button" role="menuitem" onClick={()=>copySelection(false,false)}>复制选中内容</button>
        <button type="button" role="menuitem" onClick={()=>copySelection(true,false)}>复制选中内容（含表头）</button>
        <button type="button" role="menuitem" onClick={()=>copySelection(false,true)}>复制选中行</button>
        <button type="button" role="menuitem" onClick={selectCurrentPage}>全选当前页</button>
      </div>}
      <footer><span role="status">{status}</span><span className="vh-flex"/><label>每页<select value={limit} onChange={event => {setLimit(Number(event.target.value));resetPage();}}>{[100,250,500,1000].map(size => <option key={size}>{size}</option>)}</select></label>
        <button className="vh-btn" disabled={!page || busy} onClick={() => setPage(value => value - 1)}>上一页</button><span>第 {page + 1} 页</span>
        <button className="vh-btn" disabled={!next || busy} onClick={() => {if (next) {setCursors([...cursors.slice(0,page+1),next]);setPage(page+1);}}}>下一页</button></footer>
  </HistoryDialog>;
}
