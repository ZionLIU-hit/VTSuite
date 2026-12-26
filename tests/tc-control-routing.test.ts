import test from 'node:test';
import assert from 'node:assert/strict';
import { packetReviewInfo } from '../packages/vtsuite-telecommand-ui/src/packet-review.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { acceptsContent, catalogRoute, pendingBin, pendingInput, pendingStep, routeKey, routeOptions,
  validatePending, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';

const node = 'VXWORK', hash = 'a'.repeat(64), semantics = 'command_payload';
const binding = { node, function_id: 3, interface_id: 2, unit_id: 1, split_994: false };
const metadata = { vtcControl: binding, vtcNode: node, targetType: 'standard', commandCode: 'C1',
  catalogHash: hash, sourceCommandId: 'source_1', payloadSemantics: semantics };
const file = { resourceId: 'b', name: 'b.bin', size: 8 };
const verified = { status: 'OK', resourceId: 'b', file, payloadHash: hash, metadata };
const ordinary: PendingRoute = { enabled: true, interfaceId: 'plain', targetType: 'standard', revision: '1', host: 'test.invalid', port: 1234 };
const route: PendingRoute = { ...ordinary, interfaceId: 'r1', interfaceName: 'node1', controlNode: node,
  standardEnvelope: 'sunwise_control', wrapStandard: true };
const other = { ...route, interfaceId: 'r2', controlNode: 'VXWORKB' };

test('source node does not assign a route and explicit choices can use direct, ordinary or another control envelope', () => {
  for (const n of ['VXWORK', 'VXWORKB', 'VXWORKBB', 'VXWORKC']) {
    const r = { ...route, controlNode: n };
    assert.ok(acceptsContent(r, semantics, n));
    assert.equal(acceptsContent(r, 'full_datagram', n), false);
    assert.equal(acceptsContent(r, semantics), false);
    assert.equal(acceptsContent(ordinary, semantics, n), true);
    for (const standardEnvelope of ['zlq_eb90','dms_eb90']) {
      const prefixed = { ...ordinary, standardEnvelope, wrapStandard: true };
      assert.equal(acceptsContent(prefixed,semantics,n),false);
      assert.equal(acceptsContent(prefixed,semantics),true);
    }
    assert.ok(acceptsContent(other, semantics, n));
    assert.ok(acceptsContent({ ...r, controlDefaults: binding }, semantics));
    assert.ok(!acceptsContent({ ...r, controlDefaults: { ...binding, unit_id: 256 } }, semantics));
  }
  const direct = { ...ordinary, interfaceId: 'direct', targetType: 'dynamics' as const };
  const routes = [{ ...ordinary, interfaceId: undefined }, other, route, { ...route, deleted: true }, direct];
  const options = routeOptions(routes);
  assert.deepEqual(options, [other, route, direct]);
  assert.equal(catalogRoute(options, routeKey(other)), other);
  assert.equal(catalogRoute(options, routeKey(direct)), direct);
  assert.equal(catalogRoute(options), undefined);
  const second = { ...route, interfaceId: 'r3' };
  assert.equal(catalogRoute([...options, second]), undefined);
  assert.equal(catalogRoute([...options, second], routeKey(second)), second);
  assert.equal(catalogRoute(options, routeKey(second)), undefined);
});

test('registered file, control metadata and route revision are rechecked before transfer', async () => {
  for (const patch of [{ vtcControl: undefined }, { vtcNode: 'VXWORKC' }, { sourceCommandId: '' }, { catalogHash: '' },
    { vtcControl: { ...binding, unit_id: -1 } }, { vtcControl: { ...binding, split_994: 'false' } }])
    assert.throws(() => pendingBin('m', 'b', { ...verified, metadata: { ...metadata, ...patch } }), /索引/);
  const row = pendingBin('m', 'b', verified);
  await assert.rejects(validatePending(row, 'm', async () => verified), /请选择/);
  const staged = { ...row, selectedRouteKey: routeKey(route), interfaceId: route.interfaceId, interfaceName: route.interfaceName, interfaceRevision: route.revision };
  assert.equal(pendingStep(staged).interface_id, route.interfaceId);
  assert.equal(pendingInput(staged).interfaceRevision, route.revision);
  const check = (configuration: PendingRoute, receipt = verified) => validatePending(staged, 'm',
    async method => method === 'tc.interface.describe' ? { status: 'OK', configuration } : receipt);
  await check(route);
  await assert.rejects(check({ ...route, revision: '2' }), /接口/);
  await assert.rejects(check({ ...route, controlNode: 'VXWORKBB' }), /接口/);
  await assert.rejects(check(route, { ...verified, payloadHash: 'b'.repeat(64) }), /文件内容/);
  await assert.rejects(check(route, { ...verified, metadata: { ...metadata, vtcControl: { ...binding, function_id: 9 } } }), /已改变/);
});

test('parameterized node previews preserve the binding and abort if prepare returns another node', async t => {
  const preview = { status: 'OK', protocolResourceId: 'p', protocolVersion: 'v', commandId: 'C1', targetType: 'standard',
    payloadHash: hash, totalBytes: 8, vtcNode: node, vtcControl: binding };
  const calls: string[] = [];
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
  const c = new TelecommandController(library as any, async (op, args: any) => {
    calls.push(op === 'api' ? args.method : op);
    if (args.method === 'tc.interface.describe') return { status: 'OK', configuration: route };
    if (args.method === 'tc.command.preview') return preview;
    if (args.method === 'tc.send.prepare') return { status: 'PENDING_AUTH', request: {
      modelId: 'm', requestId: args.requestId, state: 'PENDING_AUTH', targetType: 'standard', semantics,
      logicalPayloadHash: hash, bindingMessage: 'mock', protocolResourceVersion: 'v', commandId: 'C1',
      target: { ...route, controlNode: 'VXWORKB' } } };
    if (args.method === 'tc.command.abort') return { status: 'OK' };
    throw Error('unexpected operation');
  });
  t.after(() => c.dispose());
  c.patch({ page: 'generate', commandId: 'C1', protocol: { status: 'OK', resourceId: 'p', version: 'v' },
    definition: { packet_format: 'sunwise_control', metadata: { sunwise_control: binding } }, values: { x: 2 },
    preview: { ...preview, vtcControl: { ...binding, interface_id: 6 } } });
  c.enqueueGenerated();
  assert.equal(c.getSnapshot().pending.length, 0);
  c.patch({ preview });
  c.enqueueGenerated();
  const [item] = c.getSnapshot().pending;
  assert.equal(item.controlNode, node);
  for (const choice of [ordinary, other]) {
    c.setPendingInterface(item.key, choice);
    assert.equal(c.getSnapshot().pending[0].selectedRouteKey, routeKey(choice));
    assert.equal(c.getSnapshot().pending[0].controlNode, node);
  }
  c.setPendingInterface(item.key, route);
  assert.equal(pendingStep(c.getSnapshot().pending[0]).interface_id, route.interfaceId);
  await c.sendPending(item.key, route.revision);
  assert.deepEqual(calls, ['tc.interface.describe', 'tc.command.preview', 'tc.send.prepare', 'tc.command.abort']);
});

test('review distinguishes a multi-frame control envelope from the source', () => {
  const review = packetReviewInfo({ target: route, targetType: 'dynamics', semantics, datagramCount: 2,
    commandHex: '1234', hex: '00120034' });
  assert.equal(review.format, '主控 EB90 · 不补前缀 · VXWORK · 2 帧');
  assert.equal(review.dual, true);
  assert.equal(review.inner, 2);
  assert.equal(review.total, 4);
});

test('catalog direct action binds the displayed control interface without accepting a replaced source', async t => {
  const calls: string[] = [];
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
  let result = verified;
  let prepared: Record<string, unknown> = {};
  const c = new TelecommandController(library as any, async (op, args: any) => {
    calls.push(op === 'api' ? args.method : op);
    if (args.method === 'tc.bin.verify') return result;
    if (args.method === 'tc.send.prepare') {
      prepared = args;
      return { status: 'PENDING_AUTH', request: {
        modelId: 'm', requestId: args.requestId, state: 'PENDING_AUTH', targetType: 'standard', semantics,
        logicalPayloadHash: hash, bindingMessage: 'mock', commandId: 'C1', commandName: file.name, target: route } };
    }
    if (op === 'confirm_send') return { status: 'OK', request: { modelId: 'm', requestId: args.requestId,
      logicalPayloadHash: hash, bindingMessage: 'mock', state: 'LOCAL_UDP_WRITTEN' } };
    throw Error('unexpected operation');
  });
  t.after(() => c.dispose());
  const displayed = { ...file, metadata: metadata as unknown as Record<string, string> };
  await c.sendCatalogBin('m', displayed, { ...ordinary, enabled: false });
  await c.sendCatalogBin('m', displayed, { ...other, completeDatagramOnly: true });
  assert.deepEqual(calls, []);
  result = { ...verified, metadata: { ...metadata, vtcControl: { ...binding, split_994: true } } };
  await c.sendCatalogBin('m', displayed, route);
  assert.deepEqual(calls, ['tc.bin.verify']);
  result = verified;
  await c.sendCatalogBin('m', displayed, route);
  assert.equal(c.getSnapshot().modal?.kind, 'send');
  const requestId = c.getSnapshot().modal?.request.requestId;
  assert.ok(requestId);
  await c.confirmSend('approve');
  await c.confirmSend('approve', 'stale');
  assert.deepEqual(calls, ['tc.bin.verify', 'tc.bin.verify', 'tc.send.prepare']);
  await Promise.all([c.confirmSend('approve', requestId), c.confirmSend('approve', requestId)]);
  assert.equal(c.getSnapshot().modal, null);
  assert.match(c.getSnapshot().notice, /本机 UDP 已写入/);
  assert.deepEqual(calls, ['tc.bin.verify', 'tc.bin.verify', 'tc.send.prepare', 'confirm_send']);
  assert.equal(prepared.interfaceId, route.interfaceId);
  assert.equal(prepared.interfaceRevision, route.revision);
  assert.equal(prepared.expectedVersion, hash);
  assert.equal(prepared.vtcControl, undefined);
});

test('each deliberate pending send gets a fresh request on every supported route', async t => {
  for (const selected of [ordinary, { ...ordinary, standardEnvelope: 'zlq_eb90', wrapStandard: true }, other, route]) {
    const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
    const prepared: string[] = [], confirmed: string[] = [];
    const c = new TelecommandController(library as any, async (op, args: any) => {
      if (args.method === 'tc.bin.verify') return selected.standardEnvelope === 'zlq_eb90'
        ? {...verified, metadata:{ commandCode:'C1', targetType:'standard', payloadSemantics:semantics }} : verified;
      if (args.method === 'tc.interface.describe') return { status: 'OK', configuration: selected };
      if (args.method === 'tc.send.prepare') {
        assert.equal(args.expectedVersion, hash);
        assert.equal(args.interfaceId, selected.interfaceId);
        assert.equal(args.interfaceRevision, selected.revision);
        prepared.push(args.requestId);
        return { status: 'PENDING_AUTH', request: { modelId: 'm', requestId: args.requestId, state: 'PENDING_AUTH',
          targetType: 'standard', semantics, logicalPayloadHash: hash, bindingMessage: 'mock', payloadHash: 'wire',
          commandId: 'C1', commandName: file.name, target: selected } };
      }
      if (op === 'confirm_send') {
        assert.equal(args.decision, 'approve');
        assert.equal(args.bindingMessage, 'mock');
        confirmed.push(args.requestId);
        return { status: 'OK', request: { requestId: args.requestId, modelId: 'm', logicalPayloadHash: hash,
          bindingMessage: 'mock', payloadHash: 'wire', state: 'LOCAL_UDP_WRITTEN' } };
      }
      throw Error('unexpected operation');
    });
    t.after(() => c.dispose());
    await c.enqueueBins(['b']);
    const [original] = c.getSnapshot().pending;
    c.setPendingInterface(original.key, selected);
    await Promise.all([c.sendPending(original.key, selected.revision), c.sendPending(original.key, selected.revision)]);
    await c.sendPending(original.key, selected.revision);
    const [row] = c.getSnapshot().pending;
    assert.equal(c.getSnapshot().modal, null);
    assert.equal(c.getSnapshot().error, '');
    assert.equal(prepared.length, 2);
    assert.notEqual(prepared[0], prepared[1]);
    assert.deepEqual(confirmed, prepared);
    assert.equal(row.controlSignature, original.controlSignature);
    assert.equal(row.result, 'LOCAL_UDP_WRITTEN');
    assert.equal(row.requestId, prepared[1]);
  }
});

test('cancelling a catalog review closes it without opening the send log or confirming', async t => {
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
  const request = { requestId: 'r', modelId: 'm', logicalPayloadHash: hash, bindingMessage: 'mock',
    payloadHash: 'wire', state: 'PENDING_AUTH' };
  const calls: string[] = [];
  const c = new TelecommandController(library as any, async (op, args: any) => {
    calls.push(op === 'api' ? args.method : op);
    assert.equal(args.requestId, request.requestId);
    return { status: 'OK', request: { ...request, state: 'CANCELLED' } };
  });
  t.after(() => c.dispose());
  c.patch({ eventsCollapsed: true, modal: { kind: 'send', request, routeReview: true } });
  await c.cancelSend('r');
  assert.deepEqual(calls, ['tc.command.abort']);
  assert.equal(c.getSnapshot().modal, null);
  assert.equal(c.getSnapshot().eventsCollapsed, true);
});

test('only a matching local write closes a manual review, including after a lost reply', async t => {
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
  const request = { modelId: 'm', requestId: 'reviewed', logicalPayloadHash: hash, payloadHash: 'wire',
    state: 'PENDING_AUTH', bindingMessage: 'bound', binding: { expiresUtcMs: Date.now() + 60_000 } };
  const modal = { kind: 'send', request, routeReview: true };
  const receipt = { ...request, state: 'LOCAL_UDP_WRITTEN' };
  const calls: string[] = [];
  let lost = false;
  let response = receipt;
  const c = new TelecommandController(library as any, async (op, args: any) => {
    calls.push(op === 'api' ? args.method : op);
    if (op === 'confirm_send' && lost) throw Error('lost reply');
    return { status: op === 'api' ? 'OK' : response.state, request: response };
  });
  t.after(() => c.dispose());
  c.patch({ modal: { ...modal, request: { ...request, binding: { expiresUtcMs: 1 } } } });
  await c.confirmSend('approve', request.requestId);
  assert.match(c.getSnapshot().error, /过期/);
  c.patch({ modal: { ...modal, communicationRevision: 'stale' } });
  await c.confirmSend('approve', request.requestId);
  assert.deepEqual(calls, []);
  for (const patch of [{ requestId: 'other' }, { modelId: 'other' }, { bindingMessage: 'other' },
    { logicalPayloadHash: 'other' }, { payloadHash: 'other' }, { state: 'LOCAL_SEND_FAILED' }]) {
    c.patch({ modal });
    response = { ...receipt, ...patch };
    await c.confirmSend('approve', request.requestId);
    const result = c.getSnapshot();
    assert.equal(result.modal?.kind, 'send-result');
    assert.equal(result.modal?.request.requestId, request.requestId);
    assert.equal(result.modal?.request.state, patch.state ?? 'STATE_UNCERTAIN');
    assert.doesNotMatch(result.notice, /已写入/);
  }
  calls.length = 0;
  c.patch({ modal });
  response = { ...receipt, state: 'STATE_UNCERTAIN' };
  await c.confirmSend('approve', request.requestId);
  await c.confirmSend('approve', request.requestId);
  assert.deepEqual(calls, ['confirm_send']);
  assert.equal(c.getSnapshot().modal?.request.state, 'STATE_UNCERTAIN');
  assert.match(c.getSnapshot().notice, /待核实.*不会自动重发/);
  lost = true;
  response = receipt;
  calls.length = 0;
  c.patch({ modal });
  await c.confirmSend('approve', request.requestId);
  assert.deepEqual(calls, ['confirm_send', 'tc.command.status']);
  assert.equal(c.getSnapshot().modal, null);
  assert.equal(c.getSnapshot().error, '');
  assert.match(c.getSnapshot().notice, /本机 UDP 已写入/);
});
