import assert from 'node:assert/strict';
import test from 'node:test';
import { batchRoutes } from '../packages/vtsuite-telecommand-ui/src/route-defaults.js';
import { acceptsContent, catalogRoute, routeKey, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';

test('closed-loop injection requires the ZLQ envelope, independent of endpoint name', () => {
  const z: PendingRoute = { targetType: 'standard', enabled: true, revision: 'r1', host: '127.0.0.1',
    port: 1, wrapStandard: true, standardEnvelope: 'zlq_eb90' };
  const vx = { ...z, interfaceId: 'vx', controlNode: 'VXWORKBB', standardEnvelope: 'sunwise_control' };
  const configured = { ...vx, interfaceId: 'configured', controlSplit994: true,
    controlDefaults: { function_id: 5459, interface_id: 32, unit_id: 0 } };
  const dms = { ...z, interfaceName: '闭环注入', standardEnvelope: 'dms_eb90' };
  const direct = { ...z, wrapStandard: false };
  const routes = [vx, configured, dms, direct, { ...z, enabled: false }, { ...z, deleted: true },
    { ...z, completeDatagramOnly: true }, { ...z, revision: '' }, z];
  assert.deepEqual(batchRoutes(routes, true), [z]);
  assert.deepEqual(batchRoutes(routes, false), [configured, dms, direct, z]);
});

test('main control profiles select by layout and keep indexed commands on the unprefixed endpoint', () => {
  const generic: PendingRoute = { targetType: 'standard', enabled: true, revision: 'r1', host: '127.0.0.1',
    interfaceId: 'indexed', port: 1, wrapStandard: true, controlNode: 'VXWORKBB', standardEnvelope: 'sunwise_control' };
  const raw = { ...generic, interfaceId: 'raw', controlSplit994: false, controlPrefixHex: '001104',
    controlDefaults: { function_id: 5459, interface_id: 32, unit_id: 0 } };
  const other = { ...raw, controlPrefixHex: '001101' };
  const routes = [generic, raw, other, { ...raw, controlSplit994: true }, { ...raw, controlSuffixHex: '00' }];
  assert.deepEqual(batchRoutes(routes, true), [raw]);
  assert.equal(catalogRoute(routes, undefined, 'VXWORKBB'), generic);
  assert.equal(acceptsContent(raw, 'command_payload', 'VXWORKBB', true), false);
  assert.equal(acceptsContent(raw, 'command_payload'), true);
  assert.equal(acceptsContent(raw, 'full_datagram'), false);
  assert.notEqual(routeKey(raw), routeKey(other));
  assert.notEqual(routeKey(raw), routeKey(routes[4]));
});
