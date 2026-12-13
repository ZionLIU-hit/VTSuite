import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryFigures, historyPanelRange, historyWindowChange, linkHistoryReferences,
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
  assert.match(render(), /aria-label="缩放联动"[^>]+aria-pressed="true"/);
  tab.referenceLinked = false;
  assert.match(render(), /data-reference-linked="false" data-zoom-linked="true"/);
  tab.panelWindows = [full, zoom];
  tab.referenceLinked = true;
  assert.match(render(), /data-reference-linked="true" data-zoom-linked="false"/);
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
