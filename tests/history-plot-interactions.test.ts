import assert from 'node:assert/strict';
import test from 'node:test';
import { formatChangeCellValue, resizeFigure } from '../packages/vtsuite-history/src/history-figures.js';
import {
  findNearestTimeSeriesPoint, formatCalloutValue, formatCompactCalloutText, isWithinHoverRadius, pairedWheelFactor, PLOT_HOVER_MAX_DISTANCE_PX,
  rangeFromPixelBox, rotateHistoryPlotView3D,
} from '../packages/vtsuite-history/src/history-plot.js';
import { panRange, zoomRange } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

test('XY box selection maps pixel bounds to X and inverted Y data ranges', () => {
  assert.deepEqual(rangeFromPixelBox([0, 100], 25, 75, 0, 100), [25, 75]);
  const invertedY = rangeFromPixelBox([0, 200], 20, 80, 0, 100, true);
  assert.ok(Math.abs(invertedY[0] - 40) < 1e-9 && Math.abs(invertedY[1] - 160) < 1e-9);
  assert.deepEqual(rangeFromPixelBox([-5, 5], -20, 120, 0, 100), [-5, 5]);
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

test('formatCalloutValue balances length and precision while keeping exact value available', () => {
  const longFloat = formatCalloutValue('-5.2536730766296387');
  assert.equal(longFloat.display, '-5.253673');
  assert.equal(longFloat.full, '-5.2536730766296387');
  assert.equal(longFloat.truncated, true);

  assert.equal(formatCalloutValue('≈ 28.500000').display, '≈ 28.5');
  assert.equal(formatCalloutValue('123456789012').display, '123456789012');
  assert.equal(formatCalloutValue('0.00001234567').display, '1.23457e-5');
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
