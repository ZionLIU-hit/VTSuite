import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelemetryController, identity, refKey } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import type { TmCall } from '../packages/vtsuite-telemetry-ui/src/remote.js';

class MutableLibrary {
  selectedId = 'model-a';
  private listeners = new Set<() => void>();
  getSnapshot = () => ({ selectedId: this.selectedId });
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  select(id: string) { this.selectedId = id; for (const listener of this.listeners) listener(); }
}

const field = (id: string) => ({ id, name: id, dataType: 'UInt8', streamPosition: 0, declaredLength: 1 });
const protocol = { status: 'OK', resourceId: 'set-a', version: 'version-a', definitions: [] };

function item(reference: ReturnType<typeof identity>, sequence: string) {
  return { identity: reference, protocolVersion: 'version-a', updateSequence: sequence, sampleTimeNs: sequence,
    receiveTimeNs: sequence, streamEpoch: 'epoch-a', quality: 'VALID', hasData: true, hasValidSample: true,
    rawValue: sequence, engineeringValue: sequence, displayValue: sequence };
}

function activeController(library: MutableLibrary, call: TmCall, withPlot = true) {
  const controller = new TelemetryController(library as unknown as LibraryController, call);
  controller.patch({ protocol, definitions: [field('A'), field('B'), field('C')], pages: [{
    id: 'plot-page', name: '图', references: [identity(field('C'))], layout: {
      kind: 'plot', plotSettings: { references: [identity(field('C'))] },
    }, saved: false, revision: 'r1',
  }] });
  if (withPlot) controller.setActivePlotPages('model-a', ['plot-page']);
  return controller;
}

test('visible values load immediately in viewport, directional prefetch order and known values are sent', async () => {
  const requests: Record<string, any>[] = [];
  const library = new MutableLibrary();
  const call: TmCall = async (_operation, args) => {
    if (args.method !== 'tm.telemetry.values') return { status: 'OK' };
    requests.push(args);
    const references = args.references as ReturnType<typeof identity>[];
    const known = args.knownValues as (Record<string, any> | null)[];
    return { status: 'OK', items: references.flatMap((reference, index) =>
      known[index]?.quality === 'VALID' ? [] : [item(reference, '1')]) };
  };
  const controller = activeController(library, call);
  const visible = identity(field('A')), prefetched = identity(field('B'));
  controller.visible([visible], 'left', { prefetchReferences: [prefetched], viewportRevision: 'v1' }, 'model-a');
  await controller.refreshVisibleValues();
  assert.deepEqual(requests[0]!.references.map((reference: any) => reference.telemetryId), ['A']);
  assert.deepEqual(requests.slice(1, 3).map(request => (request.references as any[])[0]?.telemetryId), ['B', 'C']);
  assert.deepEqual(Object.keys(controller.getSnapshot().values).sort(),
    [refKey(visible), refKey(prefetched), refKey(identity(field('C')))].sort());
  controller.visible([visible], 'left', { prefetchReferences: [prefetched], viewportRevision: 'v1' }, 'model-a');
  await controller.refreshVisibleValues();
  assert.equal(requests.length, 6);
  assert.ok(requests.slice(3).flatMap(request => request.knownValues as any[]).every(value => value?.quality === 'VALID'));
  assert.equal(controller.liveValueMetrics().cacheSize, 3);
  assert.ok(controller.liveValueMetrics().cacheHits >= 3);
  controller.dispose();
});

test('current values follow Native byte-budget pages without skipping references', async () => {
  const requests: Record<string, any>[] = [];
  const library = new MutableLibrary();
  const a = identity(field('A')), b = identity(field('B'));
  const call: TmCall = async (_operation, args) => {
    if (args.method !== 'tm.telemetry.values') return { status: 'OK' };
    requests.push(args);
    const offset = Number(args.offset ?? 0);
    return offset === 0
      ? { status: 'OK', items: [item(a, '1')], total: 2, nextOffset: 1 }
      : { status: 'OK', items: [item(b, '2')], total: 2, nextOffset: null };
  };
  const controller = activeController(library, call, false);
  controller.visible([a, b], 'main', { viewportRevision: 'two-pages' }, 'model-a');
  await controller.refreshVisibleValues();
  assert.deepEqual(requests.map(request => request.offset), [0, 1]);
  assert.deepEqual(requests.map(request => (request.references as any[]).map(reference => reference.telemetryId)), [['A', 'B'], ['A', 'B']]);
  assert.deepEqual(Object.keys(controller.getSnapshot().values).sort(), [refKey(a), refKey(b)].sort());
  assert.equal(controller.liveValueMetrics().requests, 2);
  controller.dispose();
});

test('a fast scroll cancels an old viewport response and merges only the newest rows', async () => {
  const library = new MutableLibrary();
  const resolvers: Array<(value: any) => void> = [];
  const call: TmCall = async (_operation, args) => {
    if (args.method !== 'tm.telemetry.values') return { status: 'OK' };
    return new Promise(resolve => resolvers.push(resolve));
  };
  const controller = activeController(library, call, false);
  controller.visible([identity(field('A'))], 'main', { viewportRevision: 'top' }, 'model-a');
  assert.equal(resolvers.length, 1);
  controller.visible([identity(field('B'))], 'main', { viewportRevision: 'fast-scroll' }, 'model-a');
  resolvers[0]!({ status: 'OK', items: [item(identity(field('A')), '10')] });
  for (let i = 0; i < 10 && resolvers.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolvers.length, 2);
  resolvers[1]!({ status: 'OK', items: [item(identity(field('B')), '11')] });
  await controller.refreshVisibleValues();
  assert.equal(controller.getSnapshot().values[refKey(identity(field('A')))], undefined);
  assert.equal(controller.getSnapshot().values[refKey(identity(field('B')))]?.rawValue, '11');
  controller.dispose();
});

test('old-model current values cannot populate the selected model after a context switch', async () => {
  const library = new MutableLibrary();
  let resolveOld: ((value: any) => void) | undefined;
  const call: TmCall = async (_operation, args) => {
    if (args.method === 'tm.telemetry.values') return new Promise(resolve => { resolveOld = resolve; });
    if (args.method === 'tm.protocol.list') return { status: 'OK', items: [], nextOffset: null };
    if (args.method === 'tm.page.list') return { status: 'OK', pages: [] };
    if (args.method === 'tm.preferences.get') return { status: 'OK', preferences: {} };
    if (args.method === 'tm.library.category.list') return { status: 'OK', categories: [] };
    return { status: 'OK' };
  };
  const controller = activeController(library, call, false);
  controller.visible([identity(field('A'))], 'main', {}, 'model-a');
  assert.ok(resolveOld);
  library.select('model-b');
  resolveOld!({ status: 'OK', items: [item(identity(field('A')), '99')] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(controller.getSnapshot().values, {});
  library.select('model-a');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(controller.getSnapshot().values, {}, 'the previous model was cleared on switch');
  controller.dispose();
});

test('hidden table polling keeps reception status current and refreshes values on return', async () => {
  const calls: string[] = [];
  let sequence = '7';
  const controller = activeController(new MutableLibrary(), async (_operation, args) => {
    calls.push(String(args.method));
    if (args.method === 'tm.telemetry.values')
      return { status: 'OK', items: (args.references as ReturnType<typeof identity>[]).map(r => item(r, sequence)) };
    if (args.method === 'tm.runtime.status')
      return { status: 'OK', state: 'RECEIVING', receivedDatagrams: 4000 };
    return { status:'OK', items:[] };
  }, false);
  try {
    const ref = identity(field('A'));
    controller.visible([ref], 'left', {}, 'model-a');
    await controller.refreshVisibleValues();
    calls.length = 0;
    sequence = '8';
    await controller.poll(true, false);
    assert.equal(controller.getSnapshot().status?.receivedDatagrams, 4000);
    assert.ok(!calls.includes('tm.telemetry.values'));
    assert.equal(controller.getSnapshot().values[refKey(ref)].updateSequence, '7');
    await controller.refreshVisibleValues();
    assert.equal(controller.getSnapshot().values[refKey(ref)].updateSequence, '8');
  } finally { controller.dispose(); }
});
