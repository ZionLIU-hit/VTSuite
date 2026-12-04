import assert from 'node:assert/strict';
import test from 'node:test';
import { TelemetryController, refKey, type Definition } from '../packages/vtsuite-telemetry-ui/src/controller.js';

const liveDefinition = (telemetryId: string, sourceId: string, packetId: string): Definition => ({
  id: telemetryId,
  telemetryId,
  sourceId,
  packetId,
  identity: { telemetryId, sourceId, packetId },
});

test('a full replay snapshot updates selected and unselected telemetry values then restores the live display', () => {
  const modelId = 'replay-bridge-model';
  const definitions = [liveDefinition('TM001', 'source-A', 'packet-1'), liveDefinition('TM002', 'source-A', 'packet-2')];
  const firstKey = refKey(definitions[0]!.identity);
  const secondKey = refKey(definitions[1]!.identity);
  const priorValues = { [firstKey]: { engineeringValue: 'live-value', quality: 'VALID', hasData: true } };
  const library = { getSnapshot: () => ({ selectedId: modelId }), subscribe: () => () => {} };
  const controller = new TelemetryController(library as never, async () => ({ status: 'OK' }));
  controller.patch({
    protocol: { resourceId: 'protocol-1', version: '1' } as never,
    definitions,
    values: priorValues,
    page: 'temporary-page',
  });

  const replay = controller.beginHistoryReplayDisplay();
  assert.equal(controller.getSnapshot().historyReplay, true);
  assert.equal(controller.getSnapshot().page, 'live');
  assert.deepEqual(controller.getSnapshot().values, {});

  const complete = replay.apply({
    timeNs: '1700000000123456789',
    timelineId: 'receive',
    values: [
      { telemetryId: 'TM001', referenceSourceId: 'source-A', packetId: 'packet-1', timeNs: '1700000000123456789', rawValue: '10', engineeringValue: '20', quality: 'VALID', hasData: true },
      { telemetryId: 'TM002', referenceSourceId: 'source-A', packetId: 'packet-2', timeNs: '1700000000123456789', rawValue: '30', engineeringValue: '40', quality: 'STALE', stale: true, hasData: true },
    ],
  });
  assert.equal(complete, true);
  assert.equal(controller.getSnapshot().values[firstKey]?.engineeringValue, '20');
  assert.equal(controller.getSnapshot().values[secondKey]?.engineeringValue, '40');
  assert.equal(controller.getSnapshot().values[secondKey]?.quality, 'STALE');

  replay.restore();
  assert.equal(controller.getSnapshot().historyReplay, false);
  assert.equal(controller.getSnapshot().page, 'temporary-page');
  assert.deepEqual(controller.getSnapshot().values, priorValues);
  controller.dispose();
});

test('replay value identities do not overwrite a telemetry item from another packet', () => {
  const modelId = 'replay-identity-model';
  const definitions = [liveDefinition('TM001', 'source-A', 'packet-1'), liveDefinition('TM001', 'source-A', 'packet-2')];
  const library = { getSnapshot: () => ({ selectedId: modelId }), subscribe: () => () => {} };
  const controller = new TelemetryController(library as never, async () => ({ status: 'OK' }));
  controller.patch({ protocol: { resourceId: 'protocol-1', version: '1' } as never, definitions });
  const replay = controller.beginHistoryReplayDisplay();
  const complete = replay.apply({ timeNs: '1700000000123456789', values: [
    { telemetryId: 'TM001', referenceSourceId: 'source-A', packetId: 'packet-1', timeNs: '1700000000123456789', engineeringValue: '20', quality: 'VALID', hasData: true },
  ] });
  const firstKey = refKey(definitions[0]!.identity);
  const secondKey = refKey(definitions[1]!.identity);
  assert.equal(complete, false, 'the missing second packet is reported as an incomplete snapshot');
  assert.equal(controller.getSnapshot().values[firstKey]?.engineeringValue, '20');
  assert.equal(controller.getSnapshot().values[secondKey], undefined);
  replay.restore();
  controller.dispose();
});
