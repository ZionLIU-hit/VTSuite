import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { historyFigureFromVtmTemplate, historyFigureVtmTemplate, historyHoverValueMode } from '../packages/vtsuite-history/src/history-figures.js';

const fixturePath = fileURLToPath(new URL('./fixtures/history-template-nondefault.vtplot', import.meta.url));
const columns = [
  { id: 'col-time', telemetryId: 'TIME', name: 'Time', unit: 's', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-alt', telemetryId: 'ALT', name: 'Altitude', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-err', telemetryId: 'ERR', name: 'Error', unit: '%', referenceSourceId: 'SRC-B', packetId: 'PKT-B' },
  { id: 'col-x', telemetryId: 'X', name: 'East', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-y', telemetryId: 'Y', name: 'North', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-z', telemetryId: 'Z', name: 'Altitude', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
];

test('history exact hover follows the hit trajectory or telemetry mode and keeps both mode', () => {
  const modes = new Map<string, 'raw' | 'decoded'>([
    ['trajectory-raw-z', 'raw'], ['trajectory-decoded-z', 'decoded'], ['Y', 'raw'],
  ]);
  assert.equal(historyHoverValueMode('engineering', 'xyz', 'trajectory-raw-z', 'Z', modes), 'raw');
  assert.equal(historyHoverValueMode('engineering', 'xyz', 'trajectory-decoded-z', 'Z', modes), 'engineering');
  assert.equal(historyHoverValueMode('engineering', 'xy', 'Y', 'Y', modes), 'raw');
  assert.equal(historyHoverValueMode('both', 'xyz', 'trajectory-raw-z', 'Z', modes), 'both');
  assert.equal(historyHoverValueMode('raw', 'time', 'series-id', 'series-id', modes), 'raw');
});

test('history VTM template round-trips every XYZ trajectory and exact axis binding', async () => {
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  const xyz = fixture.compiledSpec.panels[1];
  xyz.view3d.panX = .12;
  xyz.view3d.panY = -.08;
  xyz.view3d.showStart = false;
  xyz.view3d.showEnd = true;
  xyz.trajectories3d.push({
    id: 'position-secondary', xTelemetryId: 'X', yTelemetryId: 'ALT', zTelemetryId: 'Z',
    label: 'Secondary position', color: '#00897b', visible: false,
    xValueMode: 'decoded', yValueMode: 'raw', zValueMode: 'decoded',
    lineWidth: 2.25, linePattern: 'DASH_DOT',
  });

  const imported = historyFigureFromVtmTemplate(fixture, columns);
  const panel = imported.panels[1]!;
  assert.equal(panel.panX, .12);
  assert.equal(panel.panY, -.08);
  assert.equal(panel.showStart, false);
  assert.equal(panel.showEnd, true);
  assert.deepEqual(panel.trajectories?.map(({ id, xId, yId, zId }) => ({ id, xId, yId, zId })), [
    { id: 'xyz-camera', xId: 'col-x', yId: 'col-y', zId: 'col-z' },
    { id: 'position-secondary', xId: 'col-x', yId: 'col-alt', zId: 'col-z' },
  ]);
  assert.deepEqual(panel.ids, ['col-x', 'col-y', 'col-z', 'col-alt']);
  assert.equal(panel.trajectories?.[1]?.visible, false);
  assert.equal(panel.trajectories?.[1]?.linePattern, 'dash-dot');
  assert.deepEqual([panel.trajectories?.[1]?.xValueMode, panel.trajectories?.[1]?.yValueMode,
    panel.trajectories?.[1]?.zValueMode], ['decoded', 'raw', 'decoded']);

  const exported = historyFigureVtmTemplate(imported, columns, 'raw', 'two-trajectories');
  const exportedXyz = exported.compiledSpec.panels[1]! as any;
  assert.equal(exportedXyz.trajectories3d.length, 2);
  assert.equal(exportedXyz.trajectories3d[1].id, 'position-secondary');
  assert.equal(exportedXyz.trajectories3d[1].yTelemetryId, 'ALT');
  assert.equal(exportedXyz.trajectories3d[1].visible, false);
  assert.equal(exportedXyz.trajectories3d[1].lineWidth, 2.25);
  assert.equal(exportedXyz.trajectories3d[1].linePattern, 'DASH_DOT');
  assert.equal(exportedXyz.view3d.panX, .12);
  assert.equal(exportedXyz.view3d.panY, -.08);
  assert.equal(exportedXyz.view3d.showStart, false);
  assert.equal(exportedXyz.view3d.showEnd, true);
  assert.deepEqual(exportedXyz.vtsuiteSettings.trajectories.map((item: any) => [
    item.id, item.xReference.telemetryId, item.yReference.telemetryId, item.zReference.telemetryId,
  ]), [
    ['xyz-camera', 'X', 'Y', 'Z'],
    ['position-secondary', 'X', 'ALT', 'Z'],
  ]);

  const restored = historyFigureFromVtmTemplate(JSON.parse(JSON.stringify(exported)), columns);
  assert.deepEqual(restored.panels[1]!.trajectories, panel.trajectories);
  assert.deepEqual(restored.panels[1]!.ids, panel.ids);
  assert.equal(restored.panels[1]!.panX, .12);
  assert.equal(restored.panels[1]!.panY, -.08);
  assert.equal(restored.panels[1]!.showStart, false);
  assert.equal(restored.panels[1]!.showEnd, true);
  assert.equal(restored.panels[1]!.toleranceNs, '2000000');
});
