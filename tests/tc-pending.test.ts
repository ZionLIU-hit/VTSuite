import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { type TestBridge } from '../packages/vtsuite-telecommand-ui/src/pending.js';

const boundRoute = { interfaceId:'120a95cc-b1cc-4212-8357-53ceaa65faf1', interfaceName:'离线验证', enabled:true,
  host:'example.invalid', port:50010, mode:'simulation', targetType:'standard' as const, revision:'2' };
function bindSelected(c: TelecommandController) {
  c.setPendingInterface(c.getSnapshot().currentPending, boundRoute);
}

function fixture(options: { beforeReturn?: (request: any) => void; lost?: 'written' | 'unknown'; failWrite?: boolean; uncertain?: boolean } = {}) {
  let prepared: any;
  let model = 'A', notify = () => {};
  const calls: any[] = [];
  const bin = { hash: 'binary', target: 'standard', semantic: 'command_payload' };
  const preview = { status: 'OK', protocolResourceId: 'p', protocolVersion: 'v1', commandId: 'C', targetType: 'dynamics', totalBytes: 4, payloadHash: 'generated' };
  const library = { getSnapshot: () => ({ selectedId: model }), subscribe: (fn: typeof notify) => { notify = fn; return () => {}; } };
  const c = new TelecommandController(library as any, async (operation, args: any) => {
    calls.push(args);
    if (operation === 'confirm_send') {
      assert.equal(args.requestId, prepared.requestId);
      assert.equal(args.decision, 'approve');
      assert.equal(args.bindingMessage, prepared.bindingMessage);
      if (options.lost) throw Error('reply lost');
      if (options.uncertain) return { status:'STATE_UNCERTAIN', code:'STATE_UNCERTAIN', request: {
        ...prepared, state:'STATE_UNCERTAIN', errorCode:'STATE_UNCERTAIN', deviceResult:'UNKNOWN' } };
      if (options.failWrite) return { status:'LOCAL_SEND_FAILED', request: {
        ...prepared, state:'LOCAL_SEND_FAILED', error:'mock failure' } };
      return { status: 'LOCAL_UDP_WRITTEN', request: { ...prepared, state:'LOCAL_UDP_WRITTEN' } };
    }
    if (operation !== 'api') throw Error('Unexpected operation');
    if (args.method === 'tc.command.status') {
      if (options.lost === 'unknown') throw Error('offline');
      return { status:'OK', request:{ ...prepared, state:'LOCAL_UDP_WRITTEN' } };
    }
    if (args.method === 'tc.interface.describe') return { status:'OK', configuration:boundRoute };
    if (args.method === 'tc.bin.verify') {
      if (args.resourceId === 'gone') throw Error('missing file');
      return { status: 'OK', resourceId: args.resourceId, file: { name: args.resourceId, size: 16 }, payloadHash: bin.hash,
        metadata: { payloadSemantics: bin.semantic, targetType: bin.target } };
    }
    if (args.method === 'tc.command.preview') return preview;
    if (args.method === 'tc.send.prepare') {
      prepared = { modelId: model, requestId: args.requestId, state: 'PENDING_AUTH', targetType: bin.target, target:boundRoute,
        semantics: bin.semantic, logicalPayloadHash: bin.hash, bindingMessage: 'bound-request',
        ...(args.commandId ? { commandId: args.commandId, targetType: preview.targetType, logicalPayloadHash: preview.payloadHash,
          protocolResourceVersion:preview.protocolVersion } : {}) };
      options.beforeReturn?.(prepared);
      return { status: 'PENDING_AUTH', request: prepared };
    }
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
  assert.equal(c.getSnapshot().pending.length, 0);
  assert.equal(await c.enqueueBins(['ok'], 'A', ['binary']), true);
  bindSelected(c);
  assert.equal(c.getSnapshot().pending[0].target,'dynamics');
  bin.target = 'standard';
  const keys = c.getSnapshot().pending.map(row => row.key);
  await c.transferPending(keys, bridge, bridge.commandDestination());
  await c.sendPending(keys[0]);
  assert.ok(c.getSnapshot().error);
  assert.ok(!calls.some(r => r.method === 'tc.send.prepare'));
  assert.equal(testing.getSnapshot().draft, undefined);
});
test('unbound rows never prepare a send, while legacy sources can explicitly use a named interface', async t => {
  const { c, bin, calls } = fixture(); t.after(() => c.dispose());
  bin.target = 'dynamics';
  await c.enqueueBins(['legacy']);
  const key = c.getSnapshot().currentPending;
  await c.sendPending(key);
  assert.ok(!calls.some(r => r.method === 'tc.send.prepare'));
  bindSelected(c);
  const [row] = c.getSnapshot().pending;
  assert.equal(row.interfaceId, boundRoute.interfaceId);
  assert.equal(row.target, 'dynamics');
  await c.sendPending(key);
  const request = calls.find(r => r.method === 'tc.send.prepare');
  assert.equal(request.interfaceId, boundRoute.interfaceId);
  assert.equal(request.interfaceRevision, boundRoute.revision);
  assert.equal(calls.filter(r => r.decision === 'approve').length, 1);
});

test('a new manual click reuses the selected row but never its previous request', async t => {
  const { c, calls } = fixture(); t.after(() => c.dispose());
  await c.enqueueBins(['first','second']);
  const [first,row] = c.getSnapshot().pending;
  c.patch({ currentPending: row.key, binId: 'not-in-queue' });
  bindSelected(c);
  await c.sendPending(first.key);
  assert.ok(!calls.some(r => r.method === 'tc.send.prepare'));
  await Promise.all([c.sendPending(row.key), c.sendPending(row.key)]);
  await c.sendPending(row.key);
  const requests = calls.filter(r => r.method === 'tc.send.prepare');
  assert.equal(requests.length,2);
  assert.notEqual(requests[0].requestId,requests[1].requestId);
  assert.ok(requests.every(r => r.resourceId === 'second' && r.expectedVersion === 'binary'));
  assert.equal(calls.filter(r => r.decision === 'approve').length, 2);
  assert.equal(c.getSnapshot().modal, null);
  assert.equal(c.getSnapshot().eventsCollapsed, true);
  assert.deepEqual(c.getSnapshot().pending.map(r => r.result), [undefined, 'LOCAL_UDP_WRITTEN']);
});
test('changed selection, mismatched hash and stale interfaces abort the manual request', async t => {
  for (const change of ['selection','hash','target','revision']) {
    const { c, calls } = fixture({ beforeReturn(req) {
      if (change === 'selection') c.patch({ currentPending:c.getSnapshot().pending[1].key });
      if (change === 'hash') req.logicalPayloadHash = 'changed';
      if (change === 'revision') req.target = { revision:'wrong' };
      if (change === 'target') req.target = { interfaceId: 'a', revision:'wrong' };
    } });
    t.after(() => c.dispose());
    await c.enqueueBins(['first','second']);
    bindSelected(c);
    await c.sendPending(c.getSnapshot().currentPending, change === 'revision' ? '2' : undefined);
    if (change === 'revision') assert.equal(calls.at(-2).interfaceRevision,'2');
    assert.equal(calls.at(-1).method,'tc.command.abort');
    assert.ok(!calls.some(r => r.decision));
    assert.ok(c.getSnapshot().error);
  }
});
test('lost acknowledgement reads status once and never replays an uncertain datagram', async t => {
  for (const lost of ['written','unknown'] as const) {
    const { c, calls, preview } = fixture({ lost }); t.after(() => c.dispose());
    c.patch({ page:'generate', definition:{ name:'demo' }, commandId:'C',
      protocol:{ status:'OK', resourceId:'p', version:'v1' }, values:{ times:3 }, preview });
    c.enqueueGenerated();
    const key = c.getSnapshot().currentPending;
    bindSelected(c);
    await c.sendPending(key);
    if (lost === 'unknown') await c.sendPending(key);
    assert.equal(calls.filter(r => r.decision === 'approve').length,1);
    assert.equal(calls.filter(r => r.method === 'tc.command.status').length,1);
    assert.equal(c.getSnapshot().pending[0].result, lost === 'written' ? 'LOCAL_UDP_WRITTEN' : 'STATE_UNCERTAIN');
    assert.equal(c.getSnapshot().modal, null);
  }
});

test('an explicit uncertain receipt ends a batch without recovery, a second write or a false success', async t => {
  const { c, calls } = fixture({ uncertain: true }); t.after(() => c.dispose());
  await c.enqueueBins(['first','second']);
  const keys = c.getSnapshot().pending.map(row => row.key);
  for (const key of keys) c.setPendingInterface(key, boundRoute);
  assert.deepEqual(await c.sendChecked(keys), []);
  assert.deepEqual(c.getSnapshot().pending.map(row => row.result), ['STATE_UNCERTAIN', undefined]);
  assert.equal(c.getSnapshot().eventsCollapsed, false);
  assert.match(c.getSnapshot().error, /待核实.*不会自动重发/);
  await c.sendChecked(keys);
  assert.equal(calls.filter(row => row.method === 'tc.command.status').length, 0);
  assert.equal(calls.filter(row => row.method === 'tc.send.prepare').length, 1);
  assert.equal(calls.filter(row => row.decision === 'approve').length, 1);
});

test('manual write failure stays in the queue and does not launch dialogs or automatic retries', async t => {
  const { c, calls } = fixture({ failWrite:true }); t.after(() => c.dispose());
  await c.enqueueBins(['A']);
  bindSelected(c);
  await c.sendPending(c.getSnapshot().currentPending);
  assert.equal(calls.filter(r => r.decision).length,1);
  assert.equal(c.getSnapshot().pending[0].result,'LOCAL_SEND_FAILED');
  assert.equal(c.getSnapshot().eventsCollapsed,false);
  assert.equal(c.getSnapshot().modal,null);
  assert.match(c.getSnapshot().error,/mock failure/);
});
test('switching models during prepare aborts the original request and never confirms it', async t => {
  const { c, calls, switchModel } = fixture({ beforeReturn() { switchModel('B'); } }); t.after(() => c.dispose());
  await c.enqueueBins(['A']);
  bindSelected(c);
  await c.sendPending(c.getSnapshot().currentPending);
  assert.equal(calls.at(-1).method,'tc.command.abort');
  assert.equal(calls.at(-1).modelId,'A');
  assert.ok(!calls.some(r => r.decision));
  assert.equal(c.getSnapshot().modelId,'B');
  assert.equal(c.getSnapshot().pending.length,0);
});

const directFile = { resourceId: 'one.bin', name: 'one.bin', size: 16, metadata: { catalogHash: 'binary' } };
const directRoute = { interfaceId: 'a', interfaceName: '接口 A', revision: 'v2', enabled: true,
  targetType: 'standard' as const, mode: 'simulation', host: '127.0.0.1', port: 50010 };

test('direct catalog send binds one file and interface without changing the existing queue', async t => {
  const { c, calls } = fixture({ beforeReturn: req => { req.target = directRoute; } });
  t.after(() => c.dispose());
  await c.enqueueBins(['other.bin'], 'A');
  const before = c.getSnapshot();
  await Promise.all([c.sendCatalogBin('A', directFile, directRoute), c.sendCatalogBin('A', directFile, directRoute)]);
  assert.equal(c.getSnapshot().error, '');
  assert.equal(c.getSnapshot().pending, before.pending);
  assert.equal(c.getSnapshot().currentPending, before.currentPending);
  const prepared = calls.filter(call => call.method === 'tc.send.prepare');
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].resourceId, 'one.bin');
  assert.equal(prepared[0].expectedVersion, 'binary');
  assert.equal(prepared[0].interfaceId, 'a');
  assert.equal(prepared[0].interfaceRevision, 'v2');
  assert.equal(calls.filter(call => call.decision === 'approve').length, 1);
  assert.equal(c.getSnapshot().eventsCollapsed, false);
});

test('direct send refuses mismatched, disabled or changed files, models and interfaces without fallback', async t => {
  const { c, calls, bin } = fixture();
  t.after(() => c.dispose());
  await c.sendCatalogBin('B', directFile, directRoute);
  await c.sendCatalogBin('A', directFile, { ...directRoute, enabled: false });
  await c.sendCatalogBin('A', directFile, { ...directRoute, interfaceId: undefined });
  await c.sendCatalogBin('A', { ...directFile, name: 'renamed.bin' }, directRoute);
  bin.hash = 'changed';
  await c.sendCatalogBin('A', directFile, directRoute);
  assert.ok(!calls.some(call => call.method === 'tc.send.prepare'));
  for (const patch of [{ interfaceId: undefined }, { revision: 'v3' }, { enabled: false }, { port: 50011 }, { mode: 'real' }]) {
    const f = fixture({ beforeReturn: req => { req.target = { ...directRoute, ...patch }; } });
    t.after(() => f.c.dispose());
    await f.c.sendCatalogBin('A', directFile, directRoute);
    assert.ok(f.calls.some(call => call.method === 'tc.command.abort'));
    assert.ok(!f.calls.some(call => call.decision === 'approve'));
  }
});

test('direct send recovers only the matching receipt and never retries a lost write', async t => {
  const route = { ...directRoute, targetType:'dynamics' as const };
  for (const lost of ['written', 'unknown'] as const) {
    const { c, calls } = fixture({ lost, beforeReturn: req => { req.target = route; } });
    t.after(() => c.dispose());
    await c.sendCatalogBin('A', directFile, route);
    assert.equal(c.getSnapshot().pending.length, 0);
    assert.equal(calls.filter(call => call.method === 'tc.send.prepare').length, 1);
    assert.equal(calls.filter(call => call.decision === 'approve').length, 1);
    assert.equal(calls.filter(call => call.method === 'tc.command.status').length, 1);
    assert.equal(!!c.getSnapshot().error, lost === 'unknown');
  }
});

test('catalog retains the chosen interface on enqueue and refuses stale or incompatible routes', async t => {
  const { c, bin, calls } = fixture(); t.after(() => c.dispose());
  const route = { interfaceId: 'a', interfaceName: '专用', revision: '2', targetType: 'standard' as const,
    enabled: true, host: '127.0.0.1', port: 50000, completeDatagramOnly: true, deleted: false };
  const add = () => c.enqueueBins(['B'], 'A', undefined, new Map([['B', route]]));
  assert.equal(await add(), false);
  bin.semantic = 'full_datagram';
  route.deleted = true;
  assert.equal(await add(), false);
  assert.equal(c.getSnapshot().pending.length, 0);
  route.deleted = false;
  assert.equal(await add(), true);
  const [row] = c.getSnapshot().pending;
  assert.deepEqual([row.interfaceId, row.interfaceName, row.interfaceRevision], ['a', '专用', '2']);
  assert.equal(calls.some(x => x.method === 'tc.send.prepare'), false);
});

test('checked rows are sent in queue order with separate requests and can be removed together', async t => {
  const { c, calls } = fixture(); t.after(() => c.dispose());
  await c.enqueueBins(['first', 'unselected', 'last']);
  const [a,b,d] = c.getSnapshot().pending;
  for (const row of [a,b,d]) c.setPendingInterface(row.key, boundRoute);
  c.patch({ currentPending: b.key });
  const keys = [d.key, a.key];
  assert.deepEqual(await c.sendChecked(keys), [a.key, d.key]);
  assert.deepEqual(await c.sendChecked(keys), [a.key, d.key]);
  const requests = calls.filter(r => r.method === 'tc.send.prepare');
  assert.deepEqual(requests.map(r => r.resourceId), ['first','last','first','last']);
  assert.equal(new Set(requests.map(r => r.requestId)).size, 4);
  assert.equal(calls.filter(r => r.decision === 'approve').length, 4);
  assert.equal(c.getSnapshot().currentPending, b.key);
  c.removeChecked(keys);
  assert.deepEqual(c.getSnapshot().pending.map(r => r.key), [b.key]);
  assert.equal(c.getSnapshot().currentPending, b.key);
  c.removeChecked([b.key]);
  assert.deepEqual(c.getSnapshot().pending, []);
  assert.equal(c.getSnapshot().currentPending, '');
});

test('batch checks all rows first, stops on failure and never repeats an uncertain write', async t => {
  for (const opts of [{failWrite:true}, {lost:'unknown' as const}]) {
    const { c, calls } = fixture(opts); t.after(() => c.dispose());
    await c.enqueueBins(['a','b','c']);
    const [a,b,d] = c.getSnapshot().pending;
    c.setPendingInterface(a.key, boundRoute);
    const keys = [a.key, d.key];
    assert.deepEqual(await c.sendChecked(keys), []);
    assert.equal(calls.filter(r => r.method === 'tc.send.prepare').length, 0);
    c.setPendingInterface(d.key, boundRoute);
    assert.deepEqual(await c.sendChecked(keys), []);
    assert.match(c.getSnapshot().error, /已停止批量发送/);
    if (opts.lost) assert.deepEqual(await c.sendChecked(keys), []);
    assert.equal(calls.filter(r => r.decision === 'approve').length, 1);
    c.removeChecked([a.key, d.key]);
    assert.equal(c.getSnapshot().currentPending, b.key);
  }
});
