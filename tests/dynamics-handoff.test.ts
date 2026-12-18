import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { pendingInput, type TestBridge } from '../packages/vtsuite-telecommand-ui/src/pending.js';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';

const frames = Array.from({ length: 52 }, (_, index) => ({
  name: '离线场景 ' + (index + 1) + '/52', resourceId: 'file-' + index, size: 16,
  hash: createHash('sha256').update(String(index)).digest('hex'),
}));
function fixture(t: {after(fn: () => void): void}) {
  const calls: string[] = [];
  const library = { getSnapshot: () => ({ selectedId: 'A' }), subscribe: () => () => {} };
  const tc = new TelecommandController(library as any, async (op, args) => {
    assert.equal(op, 'api');
    assert.equal(args.method, 'tc.bin.verify');
    const frame = frames.find(row => row.resourceId === args.resourceId)!;
    calls.push(frame.resourceId);
    if (args.expectedVersion !== undefined) assert.equal(args.expectedVersion, frame.hash);
    return { status: 'OK', resourceId: frame.resourceId, payloadHash: frame.hash,
      file: { name: frame.name + '.bin', size: frame.size },
      metadata: { commandName: frame.name, payloadSemantics: 'full_datagram', targetType: 'dynamics', catalogHash: frame.hash,
        sceneFrame: {number: frames.indexOf(frame)+1, total: frames.length} } };
  });
  tc.patch({page:'scenes', mode:'bin'});
  const testing = new TestingController(async () => ({}), async () => { throw Error('No approval expected'); });
  testing.selectModel('A');
  const bridge = {commandDestination: () => testing.commandDestination(), addCommands: testing.addCommands.bind(testing)} as TestBridge;
  t.after(() => tc.dispose());
  return {tc, testing, bridge, calls};
}

test('52 verified scenario frames carry their order, name, hash and 5 ms minimum delay into a draft with one undo', async t => {
  const {tc, testing, bridge, calls} = fixture(t);
  assert.equal(await tc.enqueueScene(frames, 'A', 'dynamics', bridge), true);
  assert.deepEqual(calls, []);
  assert.equal(tc.getSnapshot().pending.length, 0);
  const steps = testing.getSnapshot().draft!.steps;
  assert.equal(steps.length, frames.length);
  for (const [i, row] of frames.entries()) {
    const step = steps[i], p = step.payload!;
    assert.equal(step.sequence, i + 1);
    assert.equal(step.step_name, row.name);
    assert.equal(p.command_source, 'bin');
    assert.equal(p.bin_resource_id, row.resourceId);
    assert.equal(p.target_type, 'dynamics');
    assert.deepEqual(p.scene_frame, {number:i+1,total:52,sha256:row.hash});
    assert.equal(step.dispatch?.delay_ms, i ? 5 : 0);
    if (i) assert.equal(step.dispatch?.anchor, 'PREVIOUS_STEP');
  }
  testing.undoCommands();
  assert.equal(testing.getSnapshot().draft, undefined);
});

test('pending scene rows use complete datagrams and transfer in order, checked again at handoff', async t => {
  const {tc, testing, bridge, calls} = fixture(t);
  assert.equal(await tc.enqueueScene(frames, 'A', 'dynamics'), true);
  assert.equal(tc.getSnapshot().page, 'catalog');
  assert.deepEqual(calls, []);
  const rows = tc.getSnapshot().pending;
  assert.equal(rows.length, 52);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.semantics, 'full_datagram');
    assert.deepEqual(pendingInput(row), {resourceId:frames[i].resourceId,expectedVersion:frames[i].hash});
  }
  await tc.transferPending(rows.map(row=>row.key), bridge, bridge.commandDestination());
  assert.deepEqual(calls, frames.map(f=>f.resourceId));
  assert.deepEqual(testing.getSnapshot().draft!.steps.map(step => step.payload?.scene_frame?.sha256),frames.map(f=>f.hash));
});

test('reloaded scene BINs keep their original registration across catalog and queue', async t => {
  const {tc, testing, bridge} = fixture(t);
  assert.equal(await tc.enqueueBins([frames[2].resourceId]), true);
  const [row] = tc.getSnapshot().pending;
  assert.deepEqual(row.sceneFrame, {number:3,total:52});
  await tc.transferPending([row.key], bridge, bridge.commandDestination());
  const [step] = testing.getSnapshot().draft!.steps;
  assert.equal(step.payload?.scene_frame?.sha256, frames[2].hash);
  assert.equal(step.dispatch?.delay_ms,5);
});

test('invalid receipts and cross-model transfers never contribute partial steps; standard scene has no delay', async t => {
  const {tc, testing, bridge} = fixture(t);
  assert.equal(await tc.enqueueScene(frames, 'B', 'dynamics'), false);
  assert.equal(await tc.enqueueScene([...frames, frames[0]], 'A', 'dynamics'), false);
  assert.equal(await tc.enqueueScene([...frames, {...frames[0], resourceId:'bad',hash:''}], 'A','dynamics',bridge), false);
  assert.equal(tc.getSnapshot().pending.length, 0);
  assert.equal(testing.getSnapshot().draft, undefined);
  testing.selectModel('B');
  assert.equal(await tc.enqueueScene(frames,'A','dynamics',bridge),false);
  assert.equal(testing.getSnapshot().draft,undefined);
  testing.selectModel('A');
  assert.equal(await tc.enqueueScene([frames[0]],'A','standard',bridge),true);
  const [step] = testing.getSnapshot().draft!.steps;
  assert.equal(step.payload?.target_type,'standard');
  assert.equal(step.dispatch?.delay_ms,0);
});
