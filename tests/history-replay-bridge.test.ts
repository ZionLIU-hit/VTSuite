import assert from 'node:assert/strict';
import test from 'node:test';
import { historyReplayCloseRequest } from '../packages/vtsuite-history/src/history-replay.js';
import { TelemetryController, refKey, type Definition } from '../packages/vtsuite-telemetry-ui/src/controller.js';

const liveDefinition = (telemetryId: string, sourceId: string, packetId: string): Definition => ({
  id: telemetryId,
  telemetryId,
  sourceId,
  packetId,
  identity: { telemetryId, sourceId, packetId },
});

test('Native replay close only carries the request ID of an actual Agent close command', () => {
  assert.deepEqual(historyReplayCloseRequest('query-1', 'replay-1'), { queryId: 'query-1', replayId: 'replay-1' });
  assert.deepEqual(historyReplayCloseRequest('query-1', 'replay-1', {
    requestId: 'open-request', command: 'open',
  }), { queryId: 'query-1', replayId: 'replay-1' });
  assert.deepEqual(historyReplayCloseRequest('query-1', 'replay-1', {
    requestId: 'close-request', command: 'close',
  }), { queryId: 'query-1', replayId: 'replay-1', agentRequestId: 'close-request' });
});

test('a full replay snapshot updates telemetry values then refreshes the latest live values before restore', async () => {
  const modelId = 'replay-bridge-model';
  const definitions = [liveDefinition('TM001', 'source-A', 'packet-1'), liveDefinition('TM002', 'source-A', 'packet-2')];
  const firstKey = refKey(definitions[0]!.identity);
  const secondKey = refKey(definitions[1]!.identity);
  const library = { getSnapshot: () => ({ selectedId: modelId }), subscribe: () => () => {} };
  const valueRequests: Record<string, unknown>[] = [];
  let readSequence = 0;
  const controller = new TelemetryController(library as never, async (_operation, args) => {
    if (args.method !== 'tm.telemetry.values') return { status: 'OK' };
    valueRequests.push(args);
    const latest = ++readSequence > 1;
    return { status: 'OK', items: (args.references as Definition[]).map(reference => ({
      identity: reference,
      protocolVersion: '1',
      updateSequence: latest ? '2' : '1',
      streamEpoch: 'live-epoch',
      sampleTimeNs: latest ? '1700000000000000002' : '1700000000000000001',
      receiveTimeNs: latest ? '1700000000000000002' : '1700000000000000001',
      rawValue: latest ? 'live-latest' : 'live-before',
      engineeringValue: latest ? 'live-latest' : 'live-before',
      displayValue: latest ? 'live-latest' : 'live-before',
      quality: 'VALID', hasData: true, hasValidSample: true,
    })) };
  });
  controller.patch({
    protocol: { resourceId: 'protocol-1', version: '1' } as never,
    definitions,
    page: 'temporary-page',
  });
  controller.visible(definitions.map(definition => definition.identity), 'replay-live-values', {}, modelId);
  await controller.refreshVisibleValues(modelId);
  assert.equal(controller.getSnapshot().values[firstKey]?.engineeringValue, 'live-before');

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

  const restored = await replay.restore();
  assert.equal(controller.getSnapshot().historyReplay, false);
  assert.equal(controller.getSnapshot().page, 'temporary-page');
  assert.equal(restored.liveRestored, true);
  assert.equal(restored.refreshedReferences, 2);
  assert.equal(restored.dataReferences, 2);
  assert.equal(restored.noDataReferences, 0);
  assert.equal(valueRequests.length, 2);
  assert.equal(valueRequests[1]?.knownValues, undefined, 'restore asks the real telemetry store for current values, not a delta from the old cache');
  assert.equal(controller.getSnapshot().values[firstKey]?.engineeringValue, 'live-latest');
  assert.equal(controller.getSnapshot().values[secondKey]?.receiveTimeNs, '1700000000000000002');
  controller.dispose();
});

test('replay restore confirms and displays an explicit no-data state from the live store', async () => {
  const modelId = 'replay-no-data-model';
  const definition = liveDefinition('TM003', 'source-A', 'packet-3');
  const key = refKey(definition.identity);
  const library = { getSnapshot: () => ({ selectedId: modelId }), subscribe: () => () => {} };
  let valueRead = 0;
  const controller = new TelemetryController(library as never, async (_operation, args) => {
    if (args.method !== 'tm.telemetry.values') return { status: 'OK' };
    valueRead++;
    return { status: 'OK', items: [{
      identity: definition.identity, protocolVersion: '1', updateSequence: String(valueRead),
      streamEpoch: 'live-epoch', sampleTimeNs: String(valueRead), receiveTimeNs: String(valueRead),
      rawValue: null, engineeringValue: null, displayValue: '—', quality: valueRead === 1 ? 'VALID' : 'NO_DATA',
      hasData: valueRead === 1, hasValidSample: valueRead === 1,
    }] };
  });
  controller.patch({ protocol: { resourceId: 'protocol-1', version: '1' } as never, definitions: [definition] });
  controller.visible([definition.identity], 'replay-no-data', {}, modelId);
  await controller.refreshVisibleValues(modelId);
  const replay = controller.beginHistoryReplayDisplay();
  replay.apply({ timeNs: '1700000000000000000', values: [
    { telemetryId: 'TM003', referenceSourceId: 'source-A', packetId: 'packet-3', timeNs: '1700000000000000000', engineeringValue: '99', quality: 'VALID', hasData: true },
  ] });

  const restored = await replay.restore();
  assert.equal(restored.liveRestored, true);
  assert.equal(restored.refreshedReferences, 1);
  assert.equal(restored.dataReferences, 0);
  assert.equal(restored.noDataReferences, 1);
  assert.equal(controller.getSnapshot().values[key]?.hasData, false);
  assert.equal(controller.getSnapshot().values[key]?.quality, 'NO_DATA');
  controller.dispose();
});

test('replay value identities do not overwrite a telemetry item from another packet', async () => {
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
  await replay.restore();
  controller.dispose();
});

test('replay exit refreshes the replacement viewport when the live page mounts during its first read', async () => {
  const modelId = 'viewport-return';
  const [first, second] = [liveDefinition('A', 'source', 'one'), liveDefinition('B', 'source', 'two')];
  const library = { getSnapshot: () => ({ selectedId: modelId }), subscribe: () => () => {} };
  let switched = false;
  const controller: TelemetryController = new TelemetryController(library as never, async (_operation, args) => {
    if (args.method !== 'tm.telemetry.values') return { status: 'OK' };
    if (!switched) {
      switched = true;
      controller.visible([second!.identity], 'live-page', {}, modelId);
    }
    return { status: 'OK', items: (args.references as Definition[]).map(identity => ({
      identity, rawValue: '51', engineeringValue: '51', quality: 'VALID', hasData: true,
      updateSequence: '2', protocolVersion: 'v', streamEpoch: 'test',
    })) };
  });
  try {
    controller.patch({ protocol: { resourceId: 'protocol', version: 'v' } as never, definitions: [first!, second!] });
    controller.visible([first!.identity], 'live-page', {}, modelId);
    const replay = controller.beginHistoryReplayDisplay();
    const result = await replay.restore();
    assert.ok(switched);
    assert.equal(result.liveRestored, true);
    assert.equal(result.refreshedReferences, 1);
    assert.equal(controller.getSnapshot().values[refKey(second!.identity)]?.rawValue, '51');
  } finally { controller.dispose(); }
});
