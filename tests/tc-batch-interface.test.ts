import assert from 'node:assert/strict';
import test from 'node:test';
import { batchRoutes } from '../packages/vtsuite-telecommand-ui/src/route-defaults.js';
import { acceptsContent, catalogRoute, routeLabel, routeKey, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';

test('closed-loop injection requires the ZLQ envelope, independent of endpoint name', () => {
  const z: PendingRoute = { interfaceId:'z', targetType: 'dynamics', enabled: true, revision: 'r1', host: '127.0.0.1',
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

test('BIN labels explain actual prefix handling, including saved names and custom values', () => {
  const base: PendingRoute = { targetType: 'standard', enabled: true, revision: 'r1', host: '127.0.0.1',
    port: 1, wrapStandard: true, standardEnvelope: 'sunwise_control', interfaceName: '自定义接口' };
  const label = (input: Partial<PendingRoute>) => routeLabel({ ...base, ...input }, 'command_payload');
  assert.match(label({}), /自定义接口 · 不补前缀/);
  assert.equal(label({ interfaceName: '系统管理单元 · 指令自带参数' }), '系统管理单元 · 不补前缀');
  assert.match(label({ standardEnvelope: 'zlq_eb90' }), /闭环文件注入（补 00 11 04）/);
  assert.equal(label({ interfaceName: 'B 令原码 · RT17 SA01', controlPrefixHex: '001101' }), 'B 令裸码（补 00 11 01）');
  assert.match(label({ controlPrefixHex: '000301' }), /补 00 03 01/);
  assert.match(label({ controlPrefixHex: '001101', controlSuffixHex: 'abcd' }), /补 00 11 01 · 后缀 AB CD/);
  assert.doesNotMatch(label({ interfaceName: 'B 令原码 · RT17 SA01', controlPrefixHex: '001104' }), /补 00 11 01/);
  assert.doesNotMatch(routeLabel({ ...base, controlPrefixHex: '001101' }, 'full_datagram'), /补/);
});
