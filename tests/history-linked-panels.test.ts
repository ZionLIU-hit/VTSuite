import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryFigures, historyReadWidth, historyViewportSizing, fitHistoryPanel, historyPanelRange, historyWindowChange, linkHistoryReferences,
  type HistoryFigure } from '../packages/vtsuite-history/src/history-figures.js';
import type { HistoryController, HistoryQueryTab } from '../packages/vtsuite-history/src/controller.js';
import { defaultPlotSettings, type PlotReferenceLine } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const full = { fromNs: '1800000000000000001', toNs: '1800000010000000001' };
const zoom = { fromNs: '1800000001000000001', toNs: '1800000003000000001' };
function setup() {
  const figure: HistoryFigure = { layout: '2×2', panels: (['time', 'step', 'xy', 'xyz'] as const)
    .map(type => ({ type, ids: [], settings: defaultPlotSettings(type, []) })) };
  const tab = { ...full, columns: [], figure, queryId: 'linked', plotType: 'time' } as unknown as HistoryQueryTab;
  return { figure, tab };
}

test('history plot toolbar defaults to linked guides and zoom, keeping both switches independent', () => {
  const { tab } = setup();
  const render = () => renderToStaticMarkup(React.createElement(HistoryFigures,
    { tab, controller: {} as HistoryController, onSample() {} }));
  assert.match(render(), /aria-label="辅助线联动"[^>]+aria-pressed="true"/);
  const html = render();
  assert.match(html, /aria-label="辅助线联动选项" aria-haspopup="menu"[\s\S]*?role="menuitemcheckbox" aria-checked="true"[^<]*<svg[^]*?<\/svg>缩放联动/);
  assert.match(html, /aria-label="框选放大选项" aria-haspopup="menu"[\s\S]*?role="menuitem"[^<]*<svg[^]*?<\/svg>适应全图/);
  assert.doesNotMatch(html, /<button[^>]*aria-label="(缩放联动|适应全图)"/);
  tab.referenceLinked = false;
  assert.match(render(), /data-reference-linked="false" data-zoom-linked="true"/);
  tab.panelWindows = [full, zoom];
  tab.referenceLinked = true;
  assert.match(render(), /data-reference-linked="true" data-zoom-linked="false"/);
  assert.match(render(), /role="menuitemcheckbox" aria-checked="false"/);
});

test('window updates from the second subplot synchronize zoom and fit, or stay local when unlinked', () => {
  const { tab } = setup();
  Object.assign(tab, historyWindowChange(tab, 1, zoom));
  assert.equal(tab.activePlotPanel, 1);
  assert.deepEqual(historyPanelRange(tab, 0), zoom);
  assert.deepEqual(historyPanelRange(tab, 1), zoom);
  Object.assign(tab, historyWindowChange(tab, 0, full));
  assert.deepEqual(historyPanelRange(tab, 1), full);
  tab.panelWindows = [full, full];
  Object.assign(tab, historyWindowChange(tab, 1, zoom));
  assert.deepEqual(historyPanelRange(tab, 0), full);
  assert.deepEqual(historyPanelRange(tab, 1), zoom);
});

test('guides propagate by absolute nanoseconds while labels and value guides remain local', () => {
  const { tab, figure } = setup();
  tab.panelWindows = [full, zoom];
  const mark: PlotReferenceLine = { id: 'guide', axis: 'x', value: .25, label: 't',
    labelPositions: { a: { x: 2, y: 3 } } };
  const local: PlotReferenceLine = { id: 'alarm', axis: 'left', value: 10, label: 'alarm' };
  figure.panels[1]!.settings!.referenceLines = [mark, local];
  const added = linkHistoryReferences(figure, tab, 1);
  const copy = added.panels[0]!.settings!.referenceLines;
  assert.equal(copy.length, 1);
  assert.equal(copy[0]!.timeNs, '1800000001250000001');
  assert.equal(copy[0]!.labelPositions, undefined);
  assert.deepEqual(added.panels.slice(2), figure.panels.slice(2));
  const moved = { ...copy[0]!, timeNs: '1800000001999999999' };
  added.panels[0]!.settings!.referenceLines = [moved];
  const updated = linkHistoryReferences(added, tab, 0, copy);
  const peer = updated.panels[1]!.settings!.referenceLines.find(line => line.id === 'guide')!;
  assert.equal(peer.timeNs, moved.timeNs);
  assert.deepEqual(peer.labelPositions, mark.labelPositions);
  updated.panels[0]!.settings!.referenceLines = [];
  const cleared = linkHistoryReferences(updated, tab, 0, [moved]);
  assert.deepEqual(cleared.panels[1]!.settings!.referenceLines, [local]);
});

test('XYZ leaves the fit dropdown usable while disabling box zoom and time linkage', () => {
  const { tab } = setup();
  tab.activePlotPanel = 3;
  const html = renderToStaticMarkup(React.createElement(HistoryFigures,
    { tab, controller: {} as HistoryController, onSample() {} }));
  assert.match(html, /<button[^>]+aria-label="框选放大"[^>]+disabled/);
  assert.match(html, /<summary[^>]+aria-label="框选放大选项" aria-haspopup="menu"/);
  assert.match(html, /<button[^>]+aria-label="辅助线联动选项"[^>]+disabled/);
});

test('fit restores linked time axes together, preserving local value scales and unrelated XY and XYZ panels', () => {
  const { tab, figure } = setup();
  Object.assign(tab, historyWindowChange(tab, 1, zoom));
  for (const { settings } of figure.panels) {
    for (const key of ['x', 'left', 'right', 'y', 'z'] as const) {
      settings!.axes[key] = { automatic: false, min: 2, max: 3, label: key };
    }
  }
  const result = fitHistoryPanel(tab, figure, 1);
  const panels = result.figure!.panels;
  assert.deepEqual(historyPanelRange({ ...tab, ...result }, 0), full);
  assert.deepEqual(historyPanelRange({ ...tab, ...result }, 1), full);
  for (const key of ['x', 'left', 'right'] as const) {
    assert.deepEqual(panels[1]!.settings!.axes[key], { automatic: true, label: key, min: undefined, max: undefined });
  }
  assert.equal(panels[0]!.settings!.axes.x.automatic, true);
  assert.equal(panels[0]!.settings!.axes.left.automatic, false);
  assert.deepEqual(panels.slice(2), figure.panels.slice(2));

  tab.panelWindows = [zoom, zoom, full, full];
  const local = fitHistoryPanel(tab, figure, 1);
  assert.deepEqual(local.panelWindows, [zoom, full, full, full]);
  assert.equal(local.figure!.panels[0], figure.panels[0]);
  const xy = fitHistoryPanel(tab, figure, 2);
  assert.equal(xy.figure!.panels[2]!.settings!.axes.y.automatic, true);
  assert.equal(xy.panelWindows, undefined);
  const spatial = figure.panels[3]!;
  spatial.panX = 100; spatial.panY = 45;
  spatial.settings!.view3d = { azimuth: 15, elevation: 30, zoom: 3 };
  const xyz = fitHistoryPanel(tab, figure, 3).figure!.panels[3]!;
  assert.deepEqual([xyz.panX, xyz.panY], [0, 0]);
  assert.deepEqual(xyz.settings!.view3d, defaultPlotSettings('xyz', []).view3d);
  assert.equal(xyz.settings!.axes.z.automatic, true);
});

test('plot requests skip hidden widths, load the first visible width immediately and coalesce drags', async () => {
  const seen: number[] = [];
  const sizing = historyViewportSizing(width => seen.push(width));
  sizing.measure(0);
  sizing.measure(1260);
  sizing.measure(1260.2);
  for (let w = 1259; w >= 1040; --w) sizing.measure(w);
  assert.deepEqual(seen, [1260]);
  await new Promise(resolve => setTimeout(resolve, 135));
  assert.deepEqual(seen, [1260, 1040]);
  sizing.measure(900);
  sizing.dispose();
  await new Promise(resolve => setTimeout(resolve, 135));
  assert.deepEqual(seen, [1260, 1040]);
});

test('only full multi-day time plots use a shared overview budget, zoom and paired axes retain resolution', () => {
  const day = '86400000000000';
  assert.equal(historyReadWidth('time', 2000, 10, true, '0', day), 1200);
  assert.equal(historyReadWidth('step', 2000, 30, true, '0', day), 480);
  assert.equal(historyReadWidth('time', 2000, 30, false, '0', day), 1924);
  assert.equal(historyReadWidth('time', 2000, 30, true, '1', day), 1924);
  assert.equal(historyReadWidth('xy', 2000, 10, true, '0', day), 2000);
  assert.equal(historyReadWidth('xyz', 2000, 10, true, '0', day), 2000);
  assert.equal(historyReadWidth('time', 0, 10, true, '0', day), 0);
});
