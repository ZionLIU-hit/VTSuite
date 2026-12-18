import assert from 'node:assert/strict';
import test from 'node:test';
import { batchRoutes } from '../packages/vtsuite-telecommand-ui/src/route-defaults.js';
import type { PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';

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
