import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { type TestBridge } from '../packages/vtsuite-telecommand-ui/src/pending.js';

function fixture() {
  let model = 'A', notify = () => {};
  const calls: any[] = [];
  const bin = { hash: 'binary', target: 'standard', semantic: 'command_payload' };
  const preview = { status: 'OK', protocolResourceId: 'p', protocolVersion: 'v1', commandId: 'C', targetType: 'dynamics', totalBytes: 4, payloadHash: 'generated' };
  const library = { getSnapshot: () => ({ selectedId: model }), subscribe: (fn: typeof notify) => { notify = fn; return () => {}; } };
  const c = new TelecommandController(library as any, async (operation, args: any) => {
    calls.push(args);
    if (operation !== 'api') throw Error('Unexpected operation');
    if (args.method === 'tc.bin.verify') {
      if (args.resourceId === 'gone') throw Error('missing file');
      return { status: 'OK', resourceId: args.resourceId, file: { name: args.resourceId, size: 16 }, payloadHash: bin.hash,
        metadata: { payloadSemantics: bin.semantic, targetType: bin.target } };
    }
    if (args.method === 'tc.command.preview') return preview;
    if (args.method === 'tc.send.prepare') return { status: 'PENDING_AUTH', request: {
      modelId: model, requestId: args.requestId, state: 'PENDING_AUTH', targetType: bin.target, semantics: bin.semantic, logicalPayloadHash: bin.hash } };
    if (args.method === 'tc.command.abort') return { status: 'OK', request: { requestId: args.requestId, state: 'CANCELLED' } };
    throw Error('Unexpected method');
  });
  const testing = new TestingController(async () => ({}), async () => { throw Error('must not authorize'); });
  testing.selectModel('A');
  const bridge = { commandDestination: () => testing.commandDestination(), addCommands: testing.addCommands.bind(testing) } as TestBridge;
  return { c, calls, bin, preview, testing, bridge, switchModel(id: string) { model = id; notify(); } };
}
test('pending is the default, keeps duplicates and order across tabs and isolates models', async t => {
  const { c, switchModel } = fixture(); t.after(() => c.dispose());
  assert.equal(c.getSnapshot().page, 'catalog');
  assert.equal(await c.enqueueBins(['A1','A2','A1']), true);
  const [a,b,d] = c.getSnapshot().pending;
  assert.notEqual(a.key, d.key);
  c.editQueue(b.key, 0);
  c.editQueue(a.key, 'duplicate');
  c.editQueue(d.key, 'up');
  c.editQueue(a.key, 'remove');
  c.patch({ page: 'split' }); switchModel('B');
  assert.equal(c.getSnapshot().pending.length, 0);
  assert.equal(await c.enqueueBins(['a'], 'A'), false);
  switchModel('A');
  assert.deepEqual(c.getSnapshot().pending.map(row => row.name), ['A2','A1','A1']);
  c.editQueue(d.key, 'clear');
  assert.equal(c.getSnapshot().pending.length, 0);
});
test('generation plus BIN → selected draft steps in list order, values frozen, one undo, no sends', async t => {
  const { c, preview, testing, bridge, calls } = fixture(); t.after(() => c.dispose());
  await c.enqueueBins(['before', 'omit']);
  const values = { input: [2] };
  c.patch({ page: 'generate', definition: { name: 'example' }, commandId: 'C', protocol: { status: 'OK', resourceId: 'p', version: 'v1' }, values, preview });
  c.enqueueGenerated(); values.input[0] = 9;
  assert.equal(c.getSnapshot().page, 'catalog');
  const [a,,b] = c.getSnapshot().pending;
  await c.transferPending([b.key,a.key], bridge, bridge.commandDestination());
  const steps = testing.getSnapshot().draft!.steps;
  assert.deepEqual(steps.map(r => r.step_name), ['before','example']);
  assert.deepEqual(steps[1].payload?.parameters, { input: [2] });
  assert.equal(steps[1].payload?.target_type, 'dynamics');
  assert.equal(c.getSnapshot().pending.length, 3);
  assert.ok(calls.every(row => ['tc.bin.verify','tc.command.preview'].includes(row.method)));
  testing.undoCommands();
  assert.equal(testing.getSnapshot().draft, undefined);
});
test('no partial admission or transfer on changed BIN, missing file, split hash or target mismatch', async t => {
  const { c, bin, testing, bridge, calls } = fixture(); t.after(() => c.dispose());
  assert.equal(await c.enqueueBins(['ok','gone']), false);
  assert.equal(await c.enqueueBins(['ok'], 'A', ['different']), false);
  bin.target = 'dynamics';
  assert.equal(await c.enqueueBins(['ok'], 'A', ['binary']), false);
  assert.equal(c.getSnapshot().pending.length, 0);
  await c.enqueueBins(['ok']);
  bin.target = 'standard';
  const keys = c.getSnapshot().pending.map(row => row.key);
  await c.transferPending(keys, bridge, bridge.commandDestination());
  await c.reviewPending(keys[0]);
  assert.ok(c.getSnapshot().error);
  assert.ok(!calls.some(r => r.method === 'tc.send.prepare'));
  assert.equal(testing.getSnapshot().draft, undefined);
});
test('review resolves the queued item rather than current browser selection, cancel retains item', async t => {
  const { c, calls } = fixture(); t.after(() => c.dispose());
  await c.enqueueBins(['first','second']);
  c.patch({ binId: 'not-in-queue' });
  const [,row] = c.getSnapshot().pending;
  await c.reviewPending(row.key);
  const request = calls.at(-1);
  assert.equal(request.method, 'tc.send.prepare');
  assert.equal(request.resourceId, 'second');
  assert.equal(request.expectedVersion, 'binary');
  assert.equal(c.getSnapshot().modal?.checked, false);
  await c.cancelSend();
  assert.deepEqual(c.getSnapshot().pending.map(r => r.result), [undefined, 'CANCELLED']);
  assert.equal(calls.at(-1).method, 'tc.command.abort');
});
