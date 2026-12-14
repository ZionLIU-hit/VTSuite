import test from 'node:test';
import assert from 'node:assert/strict';
import { presentEvent, latestSendEvents, sendEventRow } from '../packages/vtsuite-events/src/presentation.js';
test('memory send details show actual Core data cells instead of zero-valued template placeholders', () => {
  const event = { eventId: 'e1', seq: 1, timestampUtc: '2026-10-28T17:33:02Z', modelId: 'm1', source: 'ui', type: 'tc.send.udpWritten', status: 'LOCAL_UDP_WRITTEN', severity: 'info' as const, summary: '本机 UDP 已写入；设备执行结果未知。', details: { parameters: { __vtc_memory_cells: [{ address: '0X20000000', data: 18 }], 参数个数: 1, 数据单元地址: 0, 数据单元数据: 0 }, hex: '16 01 12 52' } };
  const view = presentEvent(event);
  assert.deepEqual(view.parameters, [['数据单元数', 1], ['数据单元 1', { 地址: '0X20000000', 数据: 18 }]]);
  assert.equal(view.wireHex, event.details.hex); assert.match(view.status, /设备执行结果未知/);
  assert.equal(event.details.parameters.数据单元地址, 0, 'presentation must preserve the original immutable audit details');
});

test('manual send history groups phases by request and uses recorded command identity and logical bytes', () => {
  const event = { eventId:'e1', seq:1, timestampUtc:'2026-10-28T17:33:02.555Z', modelId:'m1', source:'ui',
    type:'tc.send.requested', status:'PENDING_AUTH', severity:'info' as const, summary:'等待授权', requestId:'a' };
  const written = { ...event, eventId:'e3', seq:3, type:'tc.send.udpWritten', status:'LOCAL_UDP_WRITTEN', summary:'本机已写入',
    details:{ commandId:'TC01', commandName:'demo', commandHexPreview:'12 34', commandHexTruncated:true, hex:'EE 12 34',
      targetType:'standard',target:{interfaceName:'接口 1',host:'127.0.0.1',port:123} } };
  const log = [event,{...event, requestId:'b',eventId:'e2',seq:2},written];
  assert.deepEqual(latestSendEvents(log).map(r=>r.eventId),['e3','e2']);
  const row = sendEventRow(written);
  assert.equal(row.hex,'12 34 …');
  assert.equal(row.name,'demo');
  assert.equal(row.code,'TC01');
  assert.equal(row.endpoint,'接口 1');
  assert.match(row.time,/555/);
  assert.match(row.reason,/设备执行结果未知/);
  assert.equal(log.length,3);
});
