import assert from 'node:assert/strict';
import test from 'node:test';
import { pairedWheelFactor, rangeFromPixelBox, rotateHistoryPlotCamera } from '../packages/vtsuite-history/src/history-plot.js';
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
  const initial = { yaw: 45 * Math.PI / 180, pitch: 28 * Math.PI / 180, zoom: 1.4 };
  const moved = rotateHistoryPlotCamera(initial, 20, 20);
  assert.ok(Math.abs(moved.yaw - 55 * Math.PI / 180) < 1e-12);
  assert.ok(Math.abs(moved.pitch - 18 * Math.PI / 180) < 1e-12,
    'dragging down decreases elevation');
  assert.equal(moved.zoom, 1.4);

  const wrapped = rotateHistoryPlotCamera({ yaw: 179 * Math.PI / 180, pitch: 0, zoom: 1 }, 4, 0);
  assert.ok(Math.abs(wrapped.yaw + 179 * Math.PI / 180) < 1e-12);
  const upper = rotateHistoryPlotCamera({ yaw: 0, pitch: 89 * Math.PI / 180, zoom: 1 }, 0, -20);
  const lower = rotateHistoryPlotCamera({ yaw: 0, pitch: -89 * Math.PI / 180, zoom: 1 }, 0, 20);
  assert.equal(upper.pitch, Math.PI / 2);
  assert.equal(lower.pitch, -Math.PI / 2);
});
