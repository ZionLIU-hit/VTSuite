import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import { decodeHistoryViewport } from '../packages/vtsuite-history/src/history-viewport.js';
import type { HistoricalPlotPoint } from '../packages/vtsuite-history/src/history-plot.js';

function packedPoints(axisCount: 2 | 3) {
  const recordSize = Math.ceil((36 + axisCount * 40) / 8) * 8;
  const bytes = new Uint8Array(recordSize), view = new DataView(bytes.buffer);
  const time = 1_700_000_000_123_456_789n, sequence = 9_007_199_254_740_993n;
  view.setBigInt64(0, time, true);
  view.setFloat64(8, 1.25, true); view.setFloat64(16, -2.5, true); view.setFloat64(24, 3.75, true);
  view.setUint8(32, 1);
  const identities = [
    { id: 'x-wire', offset: 36, time: time - 10n, sequence: sequence - 2n, frame: 101, ordinal: 1, segment: 11n },
    { id: 'y-wire', offset: 76, time: time - 5n, sequence: sequence - 1n, frame: 102, ordinal: 2, segment: 12n },
    { id: 'z-wire', offset: 116, time, sequence, frame: 103, ordinal: 3, segment: (1n << 63n) + 13n },
  ];
  for (const identity of identities.slice(0, axisCount)) {
    view.setBigInt64(identity.offset, identity.time, true);
    view.setBigInt64(identity.offset + 8, identity.sequence, true);
    view.setInt32(identity.offset + 16, identity.frame, true);
    view.setInt32(identity.offset + 20, identity.ordinal, true);
    view.setUint32(identity.offset + 24, 0, true);
    view.setBigUint64(identity.offset + 28, identity.segment, true);
    view.setUint8(identity.offset + 36, 1);
  }
  return { encoding: 'qcompress-paired-wire-v1' as const, pointCount: 1, recordSize, axisCount,
    streams: [['recording-1', 'source-2', 'channel-3', 'clock-4'] as [string,string,string,string]],
    payload: deflateSync(bytes).toString('base64') };
}

test('paired wire decodes compressed XYZ points with independent exact axis identities', async () => {
  const z = await decodeHistoryViewport({ series: [
    { variableId: 'x-wire', name: 'X', points: [] },
    { variableId: 'y-wire', name: 'Y', points: [] },
    { variableId: 'z-wire', name: 'Z', points: [] },
  ], trajectories: [{ id: 'orbit', xVariableId: 'x-wire', yVariableId: 'y-wire', zVariableId: 'z-wire',
    xValueMode: 'raw', yValueMode: 'decoded', zValueMode: 'raw', packedPoints: packedPoints(3) }] });
  const track = z.find(item => item.trajectory?.id === 'orbit')!;
  const point = track.points[0]! as HistoricalPlotPoint;
  assert.deepEqual([point.axisValues?.x.value, point.axisValues?.y.value, point.axisValues?.z?.value], [1.25,-2.5,3.75]);
  assert.equal(point.axisValues?.x.sampleIdentity?.telemetryId, 'x-wire');
  assert.equal(point.axisValues?.y.sampleIdentity?.telemetryId, 'y-wire');
  assert.equal(point.axisValues?.z?.sampleIdentity?.telemetryId, 'z-wire');
  assert.equal(point.axisValues?.x.sampleIdentity?.sequence, '9007199254740991');
  assert.equal(point.sampleIdentity?.sequence, '9007199254740993');
  assert.equal(point.sampleIdentity?.timeNs, '1700000000123456789');
  assert.equal(point.sampleIdentity?.recordingId, 'recording-1');
  assert.equal(point.sampleIdentity?.source, 'source-2');
  assert.equal(point.sampleIdentity?.channel, 'channel-3');
  assert.equal(point.sampleIdentity?.clockDomain, 'clock-4');
  assert.equal(point.sampleIdentity?.segment, '9223372036854775821');
  assert.equal(point.breakBefore, true);
});

test('paired wire supports XY payloads whose exact hover anchor is Y', async () => {
  const result = await decodeHistoryViewport({ series: [
    { variableId: 'x-wire', name: 'X', points: [] },
    { variableId: 'y-wire', name: 'Y', points: [] },
  ], pairedSeries: [{ variableId: 'y-wire', xVariableId: 'x-wire', yVariableId: 'y-wire',
    packedPoints: packedPoints(2) }] });
  const series = result.find(item => item.variableId === 'y-wire')!;
  const point = series.points[0]! as HistoricalPlotPoint;
  assert.deepEqual([point.axisValues?.x.value, point.axisValues?.y.value], [1.25,-2.5]);
  assert.equal(point.axisValues?.z, undefined);
  assert.equal(point.sampleIdentity?.telemetryId, 'y-wire');
  assert.equal(point.sampleIdentity?.sequence, '9007199254740992');
});

test('paired wire decodes the empty result envelope without inflating an absent payload', async () => {
  const result = await decodeHistoryViewport({ series: [
    { variableId: 'x-empty', name: 'X', points: [] },
    { variableId: 'y-empty', name: 'Y', points: [] },
  ], pairedSeries: [{ variableId: 'y-empty', xVariableId: 'x-empty', yVariableId: 'y-empty',
    packedPoints: { encoding: 'qcompress-paired-wire-v1', pointCount: 0, recordSize: 120,
      axisCount: 2, streams: [], payload: '' } }] });
  assert.deepEqual(result.find(item => item.variableId === 'y-empty')?.points, []);
});
