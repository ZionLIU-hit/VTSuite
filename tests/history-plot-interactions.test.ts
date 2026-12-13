import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatChangeCellValue, historyFigureFromVtmTemplate, historyFigureVtmTemplate, moveHistoryFigureCurve, referenceHistoryFigureCurve, resizeFigure, type HistoryFigure } from '../packages/vtsuite-history/src/history-figures.js';
import {
  HistoryPlot, historyBoxGesture, historyZoomBox, isHistoryBoxLargeEnough, isHistorySampleClick,
  findNearestTimeSeriesPoint, formatCalloutValue, formatCompactCalloutText, isWithinHoverRadius, pairedWheelFactor, PLOT_HOVER_MAX_DISTANCE_PX,
  historyReferenceSample, rangeFromPixelBox, rotateHistoryPlotView3D,
} from '../packages/vtsuite-history/src/history-plot.js';
import { defaultPlotSettings, panRange, zoomRange } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

test('XY box selection maps pixel bounds to X and inverted Y data ranges', () => {
  assert.deepEqual(rangeFromPixelBox([0, 100], 25, 75, 0, 100), [25, 75]);
  const invertedY = rangeFromPixelBox([0, 200], 20, 80, 0, 100, true);
  assert.ok(Math.abs(invertedY[0] - 40) < 1e-9 && Math.abs(invertedY[1] - 160) < 1e-9);
  assert.deepEqual(rangeFromPixelBox([-5, 5], -20, 120, 0, 100), [-5, 5]);
});

test('history box zoom responds immediately to a deliberate drag or after a short hold for precise selection', () => {
  assert.equal(historyBoxGesture(7.9, 149), 'pending');
  assert.equal(historyBoxGesture(0, 150), 'box');
  assert.equal(isHistorySampleClick(2, 190), true, 'shorter hold must not suppress a stationary click');
  assert.equal(isHistorySampleClick(5, 190), false);
  assert.equal(isHistorySampleClick(2, 320), false);
  assert.equal(historyBoxGesture(8, 16), 'box');
  assert.equal(historyBoxGesture(40, 60), 'box', 'fast drags do not have to wait for the hold timer');
  assert.equal(historyBoxGesture(80, 500), 'box', 'the first drag may be made after the hold');
  assert.equal(historyBoxGesture(0, 0, true), 'box');
  assert.equal(isHistoryBoxLargeEnough({ fromX: 25, toX: 15, fromY: 25, toY: 15 }, .5, .5), true);
  assert.equal(isHistoryBoxLargeEnough({ fromX: 25, toX: 15, fromY: 25, toY: 16 }, .5, .5), false);
  assert.equal(isHistoryBoxLargeEnough({ fromX: 25, toX: 50, fromY: 25, toY: 25 }), false);
});

test('a nearly horizontal time drag zooms the interval without changing Y, while XY needs a rectangle', () => {
  const horizontal = { fromX: 75, toX: 15, fromY: 35, toY: 39 };
  const axis = { top: 10, height: 120 };
  assert.deepEqual(historyZoomBox(horizontal, 1, 1, axis), { ...horizontal, fromY: 10, toY: 130, timeOnly: true });
  assert.equal(historyZoomBox(horizontal, 1, 1), undefined);
  assert.equal(historyZoomBox(horizontal, .05, 1, axis), undefined);
  assert.deepEqual(historyZoomBox(horizontal, 1, 2, axis), horizontal);
});

test('reference labels use the telemetry identifier from the axis or saved curve without repeating a matching name', () => {
  const ref = { sourceId: 'source', packetId: 'packet', telemetryId: 'V01' };
  const plotSettings = defaultPlotSettings('time', [ref]);
  plotSettings.referenceLines = [{ id: 'guide', axis: 'x', value: 4, label: 'guide', timeNs: '4000000000' }];
  const render = (name: string, variableId: string, useAxis: boolean) => renderToStaticMarkup(createElement(HistoryPlot, {
    plotSettings, mode: 'time', showControls: false, width: 900, height: 420,
    axisOptions: useAxis ? [{ variableId, name, reference: ref }] : undefined,
    data: { fromNs: '0', toNs: '10000000000', series: [{ variableId, name, unit: 'V',
      points: [{ receiveNs: '4000000000', engineering: '340' }] }] },
  }));
  const markup = render('Voltage', 'column-1', true);
  assert.match(render('供电模块输出电压测量通道一长名称测试', 'column-1', true),
    /class="vh-reference-series-name">供电[^<]+… \(V01\)<\/text>/);
  assert.match(markup, /class="vh-reference-series-name">Voltage \(V01\)<\/text>/);
  assert.match(markup, /class="vh-reference-time">[^<]+<\/text>/);
  assert.match(markup, /class="vh-reference-value">340 V<\/text>/);
  assert.match(render('Voltage', 'V01', false), /class="vh-reference-series-name">Voltage \(V01\)<\/text>/);
  assert.match(render('V01', 'V01', true), /class="vh-reference-series-name">V01<\/text>/);
});

test('a reference card leader follows its sample rather than the guide, and never bridges a gap', () => {
  const render = (x: number, gap = false) => {
    const plotSettings = defaultPlotSettings('time', []);
    plotSettings.referenceLines = [{ id: 'guide', axis: 'x', value: 4, label: 'guide', timeNs: '4000000000',
      labelPositions: { V: { x, y: 0.1 } } }];
    const points = [0, 5, 10].map(value => ({ receiveNs: String(value * 1e9), engineering: String(value),
      breakBefore: gap && value === 5 }));
    return renderToStaticMarkup(createElement(HistoryPlot, { plotSettings, mode: 'time', showControls: false,
      width: 900, height: 420, data: { fromNs: '0', toNs: '10000000000', series: [{ variableId: 'V', name: 'Volts', points }] } }));
  };
  const markup = render(.7);
  const readLeader = (html: string) => {
    const sample = /data-sample-leader="V"[^>]*><line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)"/.exec(html);
    assert.ok(sample);
    return sample.slice(1).map(Number);
  };
  const dim = (key: string) => Number(new RegExp(`data-plot-rect-${key}="([^"]+)"`).exec(markup)?.[1]);
  const [x, y, edge] = readLeader(markup);
  assert.equal(x, dim('left') + dim('width') / 2);
  assert.equal(y, dim('top') + dim('height') / 2);
  const moved = readLeader(render(.1));
  assert.deepEqual(moved.slice(0, 2), [x, y]);
  assert.notEqual(moved[2], edge);
  assert.doesNotMatch(render(.1, true), /data-sample-leader/);
});

test('XY wheel zoom preserves the pointer data value and shifts axes in drag direction', () => {
  const xBefore: [number, number] = [0, 100];
  const xAfter = zoomRange(xBefore, 1.25, .35);
  assert.equal(xAfter[1] - xAfter[0], 80);
  assert.equal(xAfter[0] + (xAfter[1] - xAfter[0]) * .35, 35);

  const yBefore: [number, number] = [-50, 150];
  const yAfter = zoomRange(yBefore, 1.25, .7);
  assert.equal(yAfter[1] - yAfter[0], 160);
  assert.equal(yAfter[0] + (yAfter[1] - yAfter[0]) * .7, 90);

  assert.deepEqual(panRange(xBefore, 20, 200), [-10, 90], 'dragging right pans the X view toward smaller values');
  assert.deepEqual(panRange(yBefore, -20, 200), [-30, 170], 'dragging down pans the Y view toward larger values');
});

test('paired graph wheel uses VTM steps and inverse zoom for the opposite direction', () => {
  assert.equal(pairedWheelFactor({ deltaY: -100, deltaMode: 0, wheelDeltaY: 120 }), 1.2);
  assert.equal(pairedWheelFactor({ deltaY: -80, deltaMode: 0 }), 1.2 ** 2);
  assert.equal(pairedWheelFactor({ deltaY: 3, deltaMode: 1 }) * 1.2, 1);
});

test('XYZ drag matches VTM half-degree-per-pixel direction, wrap and elevation bounds', () => {
  assert.deepEqual(rotateHistoryPlotView3D(45, 28, 20, 20), { azimuth: 55, elevation: 18 },
    'dragging right adds and dragging down subtracts 0.5 degrees per logical pixel');
  assert.deepEqual(rotateHistoryPlotView3D(179, 0, 4, 0), { azimuth: -179, elevation: 0 });
  assert.deepEqual(rotateHistoryPlotView3D(0, 89, 0, -20), { azimuth: 0, elevation: 90 });
  assert.deepEqual(rotateHistoryPlotView3D(0, -89, 0, 20), { azimuth: 0, elevation: -90 });
});

test('plot point hover radius strictly enforces 16px CSS threshold matching VTM', () => {
  assert.equal(PLOT_HOVER_MAX_DISTANCE_PX, 16);
  assert.equal(isWithinHoverRadius(0, 0), true);
  assert.equal(isWithinHoverRadius(16, 0), true);
  assert.equal(isWithinHoverRadius(9.6, 12.8), true);
  assert.equal(isWithinHoverRadius(16.1, 0), false);
  assert.equal(isWithinHoverRadius(12, 12), false);
});

test('compact callout text formats VTM 3-line structure cleanly', () => {
  assert.equal(
    formatCompactCalloutText('母线电压', 'TM001', '2026-12-08 12:00:00.123', '28.5', 'V'),
    '母线电压 (TM001)\n2026-12-08 12:00:00.123\n28.5 V',
  );
  assert.equal(
    formatCompactCalloutText('TM002', 'TM002', '2026-12-08 12:00:00.000', '1', 'code'),
    'TM002\n2026-12-08 12:00:00.000\n1',
  );
  assert.equal(
    formatCompactCalloutText('工作模式', undefined, '2026-12-08 12:00:00.500', '正常'),
    '工作模式\n2026-12-08 12:00:00.500\n正常',
  );
});

test('resizeFigure supports 1x2 horizontal split and custom NxM multi-subplot layouts without duplicating curves', () => {
  const initialSingle = { layout: '1×1' as const, panels: [{ id: 'panel-1', type: 'time' as const, ids: ['v1'] }] };
  const singleSplit = resizeFigure(initialSingle, '2×1', ['v1']);
  assert.equal(singleSplit.layout, '2×1');
  assert.deepEqual(singleSplit.panels.map(panel => panel.ids), [['v1'], []]);

  const initial = { layout: '1×1' as const, panels: [{ id: 'panel-1', type: 'time' as const, ids: ['v1', 'v2'] }] };
  const hSplit = resizeFigure(initial, '1×2', ['v1', 'v2', 'v3']);
  assert.equal(hSplit.layout, '1×2');
  assert.equal(hSplit.panels.length, 2);
  assert.deepEqual(hSplit.panels[0]?.ids, ['v1', 'v2']);
  assert.deepEqual(hSplit.panels[1]?.ids, ['v3']);

  const custom = resizeFigure(hSplit, '2×3', ['v1', 'v2', 'v3']);
  assert.equal(custom.layout, '2×3');
  assert.equal(custom.panels.length, 6);
  assert.deepEqual(custom.panels.map(panel => panel.ids), [['v1', 'v2'], ['v3'], [], [], [], []]);
});

test('moving a history curve preserves its source identity, appearance, mode and both panels', () => {
  const sourceRef = { sourceId: 'one', packetId: 'p', telemetryId: 'shared' };
  const destinationRef = { ...sourceRef, sourceId: 'two' };
  const columns = [
    { id: 'first', name: 'First', telemetryId: 'shared', referenceSourceId: 'one', packetId: 'p' },
    { id: 'second', name: 'Second', telemetryId: 'shared', referenceSourceId: 'two', packetId: 'p' },
  ];
  const source = defaultPlotSettings('time', [sourceRef]);
  const destination = defaultPlotSettings('time', [destinationRef]);
  const moved = { ...source.series[0]!, label: 'Keep label', color: '#13579b', visible: false,
    valueMode: 'decoded' as const, axis: 'right' as const, style: 'step' as const, lineWidth: 3.2, linePattern: 'dash-dot' as const };
  source.series = [moved];
  source.axes.right = { automatic: false, min: -1, max: 6 };
  destination.axes.left = { automatic: false, min: 4, max: 200 };
  const config: HistoryFigure = { layout: '1×2', panels: [
    { id: 's', type: 'time', ids: ['first'], settings: source, seriesValueModes: true },
    { id: 'd', type: 'time', ids: ['second'], settings: destination },
  ] };
  const figure = moveHistoryFigureCurve(config, columns, 'first', 0, 1, 'raw');
  assert.deepEqual(figure.panels.map(panel => [panel.id, panel.ids]), [['s', []], ['d', ['second', 'first']]]);
  assert.deepEqual(figure.panels[0]!.settings!.series, []);
  assert.deepEqual(figure.panels[1]!.settings!.series, [{ ...destination.series[0], valueMode: 'raw' }, moved]);
  assert.equal(figure.panels[1]!.seriesValueModes, true);
  assert.deepEqual(figure.panels.map(panel => panel.settings!.axes), [source.axes, destination.axes]);
  assert.deepEqual(config.panels.map(panel => panel.ids), [['first'], ['second']]);

  const reloaded = historyFigureFromVtmTemplate(historyFigureVtmTemplate(figure, columns, 'raw'), columns);
  assert.deepEqual(reloaded.panels.map(panel => panel.ids), [[], ['second', 'first']]);
  assert.deepEqual(reloaded.panels[1]!.settings!.series[1], moved);
});

test('curve transfer accepts empty same-type panels and ignores incompatible, duplicate and missing targets', () => {
  const columns = [{ id: 'first', name: 'First', telemetryId: 'state' }];
  const config: HistoryFigure = { layout: '2×3', panels: [
    { type: 'step', ids: ['first'] }, { type: 'step', ids: [] }, { type: 'time', ids: [] },
    { type: 'xy', ids: [] }, { type: 'xyz', ids: [] }, { type: 'step', ids: ['first'] },
  ] };
  assert.deepEqual(moveHistoryFigureCurve(config, columns, 'first', 0, 1, 'decoded').panels.map(panel => panel.ids),
    [[], ['first'], [], [], [], ['first']]);
  for (const to of [0, 2, 3, 4, 5, 6])
    assert.equal(moveHistoryFigureCurve(config, columns, 'first', 0, to, 'decoded'), config);
  assert.equal(moveHistoryFigureCurve(config, columns, 'missing', 0, 1, 'decoded'), config);
});

test('referencing a history curve preserves source and independent target settings through template round trips', () => {
  const reference = { sourceId: 'source-a', packetId: 'packet-a', telemetryId: 'shared' };
  const columns = [
    { id: 'ref-a', name: 'First source', telemetryId: 'shared', referenceSourceId: 'source-a', packetId: 'packet-a' },
    { id: 'ref-b', name: 'Second source', telemetryId: 'shared', referenceSourceId: 'source-b', packetId: 'packet-a' },
  ];
  const settings = defaultPlotSettings('time', [reference]);
  const original = { ...settings.series[0]!, label: 'Keep label', color: '#13579b', axis: 'right' as const,
    style: 'step' as const, linePattern: 'dash' as const, lineWidth: 3.25 };
  settings.series = [original];
  const config: HistoryFigure = { layout: '1×2', panels: [
    { id: 'source', type: 'time', ids: ['ref-a'], settings, seriesValueModes: true, valueModes: { 'ref-a': 'raw' } },
    { id: 'target', type: 'step', ids: ['ref-b'], title: '状态对比' },
  ] };
  const assigned = referenceHistoryFigureCurve(config, columns, 'ref-a', 0, 1, 'decoded');
  assert.equal(assigned.panels[0], config.panels[0]);
  assert.deepEqual(assigned.panels.map(panel => panel.ids), [['ref-a'], ['ref-b', 'ref-a']]);
  assert.deepEqual(config.panels[1]!.ids, ['ref-b']);
  const targetSeries = assigned.panels[1]!.settings!.series[1]!;
  assert.deepEqual(targetSeries, { ...original, valueMode: 'raw' });
  assert.notEqual(targetSeries, original);
  assert.notEqual(targetSeries.reference, original.reference);
  assert.equal(referenceHistoryFigureCurve(assigned, columns, 'ref-a', 0, 1, 'decoded'), assigned);

  const template = historyFigureVtmTemplate(assigned, columns, 'decoded');
  const [sourcePanel, targetPanel] = template.compiledSpec.panels;
  assert.equal(sourcePanel!.title, '');
  assert.equal(targetPanel!.title, '状态对比');
  assert.equal(sourcePanel!.series[0]!.valueMode, 'raw');
  assert.notEqual(sourcePanel!.series[0]!.id, targetPanel!.series[1]!.id);
  const reopened = historyFigureFromVtmTemplate(template, columns);
  assert.deepEqual(reopened.panels.map(panel => panel.ids), [['ref-a'], ['ref-b', 'ref-a']]);
  assert.equal(reopened.panels[1]!.title, '状态对比');
  assert.deepEqual(reopened.panels[1]!.settings!.series[1], targetSeries);
});

test('curve reference appends an XY Y series and leaves axis sources, invalid and XYZ destinations untouched', () => {
  const columns = ['x', 'y', 'curve'].map(id => ({ id, name: id }));
  const config: HistoryFigure = { layout: '2×2', panels: [
    { type: 'time', ids: ['curve'] }, { type: 'xy', ids: ['x', 'y'], xId: 'x' },
    { type: 'xyz', ids: ['curve', 'x', 'y'] }, { type: 'xy', ids: [] },
  ] };
  const referenced = referenceHistoryFigureCurve(config, columns, 'curve', 0, 1, 'decoded');
  assert.deepEqual(referenced.panels[1]!.ids, ['x', 'y', 'curve']);
  assert.equal(referenced.panels[1]!.xId, 'x');
  assert.equal(referenceHistoryFigureCurve(config, columns, 'x', 1, 0, 'decoded'), config);
  for (const to of [0, 2, 3, 4])
    assert.equal(referenceHistoryFigureCurve(config, columns, 'curve', 0, to, 'decoded'), config);
});

test('formatCalloutValue balances length and precision while keeping exact value available', () => {
  const longFloat = formatCalloutValue('-5.2536730766296387');
  assert.equal(longFloat.display, '-5.253673');
  assert.equal(longFloat.full, '-5.2536730766296387');
  assert.equal(longFloat.truncated, true);

  assert.equal(formatCalloutValue('≈ 28.500000').display, '≈ 28.5');
  assert.equal(formatCalloutValue('123456789012').display, '123456789012');
  assert.equal(formatCalloutValue('0.00001234567').display, '0.000012');
  assert.equal(formatCalloutValue('1234556789').display, '1234556789');
  assert.equal(formatCalloutValue('1.234556789e9').display, '1234556789');
  assert.equal(formatCalloutValue('5.68789898090').display, '5.687899');
  assert.equal(formatCalloutValue('9007199254740993.023456789').display, '9007199254740993.023457');
  assert.equal(formatCalloutValue('1.23456789e-11').display, '0.0000000000123457');
  assert.equal(formatCalloutValue('≈ 18446744073709551615', 20, true).display, '≈ 18446744073709551615');
  assert.equal(formatCalloutValue('0.00001234567', 20, true).display, '0.00001234567');
  const longLabel = formatCalloutValue('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(longLabel.display, 'ABCDEFGHIJKLMNOPQRS…');
  assert.equal(longLabel.full, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(longLabel.truncated, true);
});

test('formatChangeCellValue handles both UI fields and native findChange payload fields', () => {
  assert.equal(formatChangeCellValue({ engineering_value: '-5.25', value: '-5.25' }, 'engineering'), '-5.25');
  assert.equal(formatChangeCellValue({ old_value: '-5.25', new_value: '3.75', value: '3.75' }, 'engineering'), '3.75');
  assert.equal(formatChangeCellValue({ raw_hex: '0x1A', engineering_value: '26' }, 'both'), '0x1A / 26');
  assert.equal(formatChangeCellValue({ rawHex: '0x1A', display: '正常' }, 'raw'), '0x1A');
  assert.equal(formatChangeCellValue({ display: '正常' }, 'engineering'), '正常');
});

test('history time-series hit testing selects a single narrow spike, bucket peak, and isolated point', () => {
  const pt = (x: number, y: number, id: string) => ({ x, y, source: { receiveNs: id } });
  const denseWithSpike = [
    pt(99.6, 200, 'b1'),
    pt(99.8, 200, 'b2'),
    pt(100.0, 40, 'spike'),
    pt(100.2, 200, 'b3'),
    pt(100.4, 200, 'b4'),
  ];
  const hitSpike = findNearestTimeSeriesPoint(denseWithSpike, 102, 42, 1, 1);
  assert.equal(hitSpike?.point.source.receiveNs, 'spike');

  const bucketedPeak = [
    pt(150, 200, 'first'),
    pt(150, 200, 'min'),
    pt(150, 30, 'max-spike'),
    pt(150, 200, 'last'),
  ];
  const hitBucket = findNearestTimeSeriesPoint(bucketedPeak, 151, 32, 1, 1);
  assert.equal(hitBucket?.point.source.receiveNs, 'max-spike');

  const singleIsolated = [pt(240, 120, 'iso')];
  assert.equal(findNearestTimeSeriesPoint(singleIsolated, 250, 126, 1, 1)?.point.source.receiveNs, 'iso');
  assert.equal(findNearestTimeSeriesPoint(singleIsolated, 260, 120, 1, 1), undefined);

  const nonMonotonic = [pt(200, 100, 'n1'), pt(80, 50, 'n2')];
  assert.equal(findNearestTimeSeriesPoint(nonMonotonic, 82, 52, 1, 1, { monotonicX: false })?.point.source.receiveNs, 'n2');
});

test('guide readouts choose rendered samples, retain state holds and respect breaks', () => {
  const a = { x: 20 }, b = { x: 40 }, c = { x: 110, breakBefore: true };
  assert.equal(historyReferenceSample([a, b, c], 38, true, false), b);
  assert.equal(historyReferenceSample([a, b, c], 38, true, true), a);
  assert.equal(historyReferenceSample([a, b, c], 40, true, true), b);
  assert.equal(historyReferenceSample([a, b, c], 80, true, false), undefined);
  assert.equal(historyReferenceSample([a, b, c], 130, true, false), undefined);
  assert.equal(historyReferenceSample([b, c, a], 24, false, false), a);
});
