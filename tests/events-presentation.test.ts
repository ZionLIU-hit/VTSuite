import test from 'node:test';
import assert from 'node:assert/strict';
import { presentEvent } from '../packages/vtsuite-events/src/presentation.js';
test('memory send details show actual Core data cells instead of zero-valued template placeholders', () => {
  const event = { eventId: 'e1', seq: 1, timestampUtc: '2026-10-28T17:33:02Z', modelId: 'm1', source: 'ui', type: 'tc.send.udpWritten', status: 'LOCAL_UDP_WRITTEN', severity: 'info' as const, summary: '本机 UDP 已写入；设备执行结果未知。', details: { parameters: { __vtc_memory_cells: [{ address: '0X20000000', data: 18 }], 参数个数: 1, 数据单元地址: 0, 数据单元数据: 0 }, hex: '16 01 12 52' } };
  const view = presentEvent(event);
  assert.deepEqual(view.parameters, [['数据单元数', 1], ['数据单元 1', { 地址: '0X20000000', 数据: 18 }]]);
  assert.equal(view.wireHex, event.details.hex); assert.match(view.status, /设备执行结果未知/);
  assert.equal(event.details.parameters.数据单元地址, 0, 'presentation must preserve the original immutable audit details');
});
