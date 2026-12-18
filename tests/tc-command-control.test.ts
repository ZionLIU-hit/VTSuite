import assert from 'node:assert/strict';
import test from 'node:test';
import { commandControl, controlDraft } from '../packages/vtsuite-telecommand-ui/src/command-control.js';
import { catalogDraft, type CatalogEdit } from '../packages/vtsuite-telecommand-ui/src/catalog-edit.js';
import { acceptsContent, pendingBin, requiresRoute, routeKey, validatePending, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';
import { applyInitialRoute, binRoute, groupRule } from '../packages/vtsuite-telecommand-ui/src/route-defaults.js';

const route: PendingRoute = { targetType: 'standard', standardEnvelope: 'sunwise_control', interfaceId: 'choice',
  host: 'example.invalid', port: 1234, revision: 'v1', controlNode: 'VXWORK', enabled: true, wrapStandard: true, controlSplit994: true };
const numbers = { function_id: 0, interface_id: 65535, unit_id: 255 };
const original: CatalogEdit['original'] = { resourceId: 'bin', revision: 'v1', name: 'sample', hex: '0002',
  commandCode: '7', targetType: 'standard', payloadSemantics: 'command_payload', isB: false, node: '', defaultInterfaceId: '' };

test('command-level function, port and unit are optional together and independent of split/node', () => {
  assert.equal(commandControl(undefined).control, undefined);
  assert.equal(acceptsContent({ ...route, controlDefaults: numbers }, 'command_payload', undefined, false), true);
  assert.deepEqual(commandControl(controlDraft({ ...numbers, node: 'VXWORK', split_994: true })).control, numbers);
  for (const bad of [{ function_id: '' }, { interface_id: 65536 }, { unit_id: -1 }, { unit_id: 256 }, { function_id: 4.5 }])
    assert.ok(commandControl(controlDraft({ ...numbers, ...bad })).issue);
  const edit: CatalogEdit = { original, model: 'm', routes: [route], saved() {} };
  const values = { ...original, defaultInterfaceId: 'choice' };
  assert.ok(catalogDraft(edit, values).issue);
  const draft = catalogDraft(edit, { ...values, control: controlDraft(numbers) });
  assert.ok(draft.dirty && draft.controlChanged && !draft.issue);
  assert.deepEqual(draft.control, numbers);
  assert.equal(draft.selected, route);
});

test('a command with its own control receives its own group, and parameter changes invalidate staged commands', async () => {
  const meta = { targetType: 'dynamics', payloadSemantics: 'command_payload', vtcControl: numbers, catalogHash: 'a'.repeat(64) };
  const verified = { status:'OK', resourceId:'b', metadata: meta, payloadHash: meta.catalogHash, file:{name:'x.bin',size:2} };
  const row = pendingBin('m','b',verified);
  const rule = groupRule({ node:'', targetType:'dynamics', payloadSemantics:'command_payload', hasControl:true }, 'choice');
  assert.equal(binRoute([route],[rule],meta).route, route);
  assert.equal(binRoute([route],[rule],{ ...meta, vtcControl: undefined }).route, undefined);
  const builtin = { ...route, standardEnvelope:'eb65', interfaceId:undefined, controlNode:undefined };
  assert.equal(binRoute([builtin],[],meta).route,undefined);
  assert.equal(binRoute([builtin],[],meta,routeKey(builtin)).route,undefined);
  const named = { ...builtin, interfaceId:'direct' };
  assert.equal(binRoute([named],[],meta,routeKey(named)).route,named);
  assert.ok(requiresRoute(applyInitialRoute(row,[builtin],[])));
  const pending = applyInitialRoute(row,[route],[rule]);
  assert.equal(pending.interfaceId, 'choice');
  const check = (function_id: number) => validatePending(pending,'m',async method => method === 'tc.interface.describe'
    ? { status: 'OK', configuration: route }
    : { ...verified, metadata: { ...meta, vtcControl: { ...numbers, function_id } } });
  await check(0);
  await assert.rejects(check(1), /已改变/);
  assert.notEqual(routeKey(route),routeKey({ ...route, controlSplit994: false }));
  const imported = { ...meta, vtcNode: 'VXWORK', sourceCommandId:'source',
    vtcControl:{...numbers, node:'VXWORK', split_994:false} };
  assert.notEqual(pendingBin('m','b',{...verified, metadata:imported}).controlSignature,
    pendingBin('m','b',{...verified, metadata:{...imported,vtcControlOverride:{...numbers, unit_id:1}}}).controlSignature);
});
