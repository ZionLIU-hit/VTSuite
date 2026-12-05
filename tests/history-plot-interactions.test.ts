import assert from 'node:assert/strict';
import test from 'node:test';
import { pairedWheelFactor, rangeFromPixelBox, rotateHistoryPlotView3D } from '../packages/vtsuite-history/src/history-plot.js';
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
