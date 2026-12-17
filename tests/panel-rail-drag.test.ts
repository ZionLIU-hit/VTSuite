import assert from 'node:assert/strict';
import test from 'node:test';
import { isOutsidePluginRail } from '../packages/vtsuite-library-ui/src/standalone-window.js';

const rail = { left: 4, top: 28, right: 64, bottom: 900 };

test('release in the explorer or work area detaches without crossing the window edge', () => {
  assert.equal(isOutsidePluginRail(64, 245, rail), true);
  assert.equal(isOutsidePluginRail(95, 245, rail), true);
  assert.equal(isOutsidePluginRail(600, 245, rail), true);
});

test('travelling along the rail or returning to it before release keeps the plugin docked', () => {
  assert.equal(isOutsidePluginRail(34, 770, rail), false);
  assert.equal(isOutsidePluginRail(34, 895, rail), false);
  assert.equal(isOutsidePluginRail(210, 320, rail), true);
  assert.equal(isOutsidePluginRail(63.9, 320, rail), false);
});

test('use live rail bounds after zoom and keep drops on adjacent displays valid', () => {
  const scaled = { ...rail, right: 87.5 };
  assert.equal(isOutsidePluginRail(80, 245, scaled), false);
  assert.equal(isOutsidePluginRail(87.5, 245, scaled), true);
  assert.equal(isOutsidePluginRail(-490, 200, scaled), true);
  assert.equal(isOutsidePluginRail(2350, 200, scaled), true);
  assert.equal(isOutsidePluginRail(40, -420, scaled), true);
  assert.equal(isOutsidePluginRail(40, 1090, scaled), true);
});

test('a missing or hidden navigation rail never triggers a transfer', () => {
  assert.equal(isOutsidePluginRail(200, 100), false);
  assert.equal(isOutsidePluginRail(200, 100, { ...rail, right: rail.left }), false);
  assert.equal(isOutsidePluginRail(200, 100, { ...rail, top: rail.bottom }), false);
});
