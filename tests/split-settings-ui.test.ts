import assert from 'node:assert/strict';
import test from 'node:test';
import { applySelection, createEndpoint, formatEnvelope, planCatalogImport, reviewCatalog, saveCatalog } from '../packages/vtsuite-library-ui/src/split-editor.js';
import { splitFile } from '../packages/vtsuite-library/src/catalog/split-runtime.js';
import { parseSaved } from '../packages/vtsuite-library/src/catalog/communication-settings.js';
import type { SplitCatalog } from '../packages/vtsuite-library/src/catalog/split-settings.js';

const envelope = { id: '7ef1a902-569e-4c4a-9f98-baf478313bf9', name: '裸码',
  standardEnvelope: 'sunwise_control', wrapStandard: true, controlPrefixHex: '001101', controlSplit994: false,
  controlDefaults: { function_id: 5459, interface_id: 32, unit_id: 0 } } as const;
const endpoint = { id: '642407e8-4bd1-4cea-b134-b0f7702f17f5', name: '系统管理单元',
  controlNode: 'VXWORKBB', defaultEnvelopeId: envelope.id, host: '192.0.2.3',
  port: 31000, enabled: false, mode: 'real' } as const;
const empty: SplitCatalog = { endpoints: [], envelopes: [] };
const example = { envelopes: [envelope], endpoints: [endpoint] };

test('split import scopes address and profile selections separately, with no implied overwrite', () => {
  const file = JSON.stringify({ schemaVersion: 2, ...example, endpoints: [{ ...endpoint, targetType: 'standard' }] });
  const plan = planCatalogImport(file, empty);
  const selected = new Set(['endpoints' + endpoint.id]);
  const addresses = applySelection(empty, plan, selected);
  assert.equal(addresses.endpoints[0].defaultEnvelopeId, undefined);
  assert.deepEqual(addresses.envelopes, []);
  assert.deepEqual(applySelection(empty, plan, new Set(['envelopes' + envelope.id])), { endpoints: [], envelopes: [envelope] });
  selected.add('envelopes' + envelope.id);
  const merged = applySelection(empty, plan, selected);
  assert.deepEqual(merged, example);
  const v3 = planCatalogImport(JSON.stringify({ schemaVersion: 3, ...example }), empty);
  assert.deepEqual(applySelection(empty, v3, selected), example);
  assert.deepEqual(empty, { endpoints: [], envelopes: [] });
  const again = planCatalogImport(file, merged);
  assert.equal(again.endpoints.length + again.envelopes.length, 0);
  const conflict = planCatalogImport(file.replace('192.0.2.3', '192.0.2.4'), merged);
  assert.deepEqual(applySelection(merged, conflict, selected), merged);
});

test('two original routes to one node produce one address and independently selectable wire formats', () => {
  const input = { schemaVersion: 1, controlRoutes: ['001101','001104'].map(controlPrefixHex => ({
    interfaceName: controlPrefixHex, controlNode: 'VXWORKBB', host: endpoint.host, port: endpoint.port, enabled: false,
    controlSplit994: false, controlPrefixHex, controlDefaults: envelope.controlDefaults,
  })) };
  const plan = planCatalogImport(JSON.stringify(input), empty);
  assert.equal(plan.endpoints.length, 1);
  assert.equal(plan.envelopes.length, 2);
  assert.ok(plan.endpoints.every(item => !item.enabled));
});

test('split editor normalizes only the reviewed copy and refuses an invalid default or payload', async () => {
  const changes = { ...envelope, controlPrefixHex: '00 11 01', controlSuffixHex: '' };
  assert.deepEqual(formatEnvelope(changes), envelope);
  assert.equal(changes.controlPrefixHex, '00 11 01');
  assert.throws(() => formatEnvelope({ ...changes, controlSuffixHex: '2' }), /后缀/);
  assert.throws(() => formatEnvelope({ ...changes, controlDefaults: { ...envelope.controlDefaults, function_id: NaN } }), /功能号/);
  await assert.rejects(reviewCatalog(async () => assert.fail('invalid draft reached runtime'),
    'm', { ...example, envelopes: [] }, 'revision'), /选择兼容的默认封装/);
});

test('saving an approved draft passes the original revision and exact approval bindings only on confirmation', async () => {
  const calls: string[] = [];
  const call = async (op: string, args: Record<string, unknown>) => {
    calls.push(op);
    assert.equal(args.expectedRevision, 'r1');
    assert.deepEqual(args.catalog, example);
    if (op === 'communication.reviewSplit') return { status: 'OK', approvals: ['exact-token'] };
    assert.equal(op, 'communication.saveSplit');
    assert.deepEqual(args.approvals, ['exact-token']);
    return { status: 'OK' };
  };
  const checked = await reviewCatalog(call, 'model', example, 'r1');
  assert.deepEqual(calls, ['communication.reviewSplit']);
  await saveCatalog(call, checked);
  assert.equal(calls.length, 2);
  await assert.rejects(reviewCatalog(async () => ({ status: 'OK' }), 'model', example, 'r1'), /审核未通过/);
});

test('new interfaces start disabled and do not inherit an address, envelope or command type', async () => {
  const draft = createEndpoint(endpoint.id);
  assert.deepEqual(draft, { id: endpoint.id, name: '', host: '', port: 0, mode: 'simulation',
    enabled: false });
  const direct = { id: envelope.id, name: '直发', wrapStandard: false };
  const configured = { ...draft, name: '测试工位', host: '127.0.0.1', port: 52001, defaultEnvelopeId: direct.id };
  const catalog = { endpoints: [configured], envelopes: [direct] };
  const checked = await reviewCatalog(async () => ({ status: 'OK', approvals: [] }), 'm', catalog, 'r1');
  assert.deepEqual(checked.catalog, catalog);
});

test('legacy IDs stay addressable after renaming, changing envelopes or deleting all rows', async () => {
  const approve = async () => ({ status: 'OK', approvals: [] });
  for (const id of ['standard', 'dynamics'] as const) {
    const renamed = { ...endpoint, id, name: '离线终端' };
    const source = { endpoints: [{ ...renamed, targetType: id }], envelopes: [envelope] };
    const checked = await reviewCatalog(approve, 'm', source, 'r1');
    assert.deepEqual(checked.catalog, { endpoints: [renamed], envelopes: [envelope] });
    assert.equal(source.endpoints[0].targetType, id);
    const standalone = await reviewCatalog(approve, 'm', {
      ...source, endpoints: [{ ...renamed, controlNode: undefined }],
    }, 'r1');
    assert.equal(standalone.catalog.endpoints[0].controlNode, undefined);
  }
  const cleared = await reviewCatalog(approve, 'm', empty, 'r1');
  assert.deepEqual(cleared.catalog, empty);
});

test('addresses can stand alone and envelopes limit the available combinations at use time', async () => {
  const vx = { ...createEndpoint(endpoint.id), name: 'VX', host:'127.0.0.1', port:31000 };
  const other = { ...vx, name: 'Other', id:'3347d5a3-0b97-4f16-8303-fa6979203299', port:31001 };
  const addresses = [vx, other];
  const checked = await reviewCatalog(async () => ({ status:'OK', approvals:[] }),
    'm', { endpoints:addresses, envelopes:[] }, 'r1');
  assert.deepEqual(checked.catalog.endpoints, addresses);
  const old = parseSaved(Buffer.from(JSON.stringify({schemaVersion:3,revision:'r1',endpoints:[],envelopes:[],pairs:[]})));
  const control = { ...envelope, endpointIds:[vx.id] };
  const raw = { id:'bfd41ed9-78d8-457a-91f1-18536fd49226', name:'原样', wrapStandard:false };
  const file = splitFile({ endpoints:addresses, envelopes:[control,raw] },old);
  const restored = parseSaved(Buffer.from(JSON.stringify(file)));
  assert.equal(restored.routes?.length,3);
  assert.equal(restored.routes!.filter(r => r.port === vx.port).length,2);
  assert.equal(restored.routes!.find(r => r.port === other.port)?.wrapStandard,false);
  assert.ok(restored.routes!.every(r => !('endpointIds' in r)));
  assert.ok(file.endpoints.every(e => !('defaultEnvelopeId' in e) && !('controlNode' in e)));
});
