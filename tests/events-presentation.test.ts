import test from 'node:test';
import assert from 'node:assert/strict';
import { eventKind, eventGroups, mergeEventPage, presentEvent, latestSendEvents, sendEventRow } from '../packages/vtsuite-events/src/presentation.js';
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

test('the event feed and send log show the same latest phase and retain correlated verdicts and warnings', () => {
  const start = { eventId: 'a', requestId: 'r', seq: 1, timestampUtc: '2026-12-13T12:15:00.000Z',
    modelId: 'm', source: 'ui', status: 'PENDING_AUTH', severity: 'info' as const, summary: '待授权',
    type: 'tc.send.requested', details: { commandId: 'TC001', commandName: '测试', commandHexPreview: '16 01' } };
  const alarm = { ...start, seq: 2, eventId: 'b', severity: 'warning' as const, type: 'tm.verdict.alarm', status: 'ALARM' };
  const recovery = { ...start, seq: 3, eventId: 'c', severity: 'warning' as const,
    type: 'tc.send.uncertain', status: 'STATE_UNCERTAIN', details: { requestId: 'r' } };
  const groups = eventGroups([start, alarm, recovery]);
  assert.deepEqual(groups.map(g => g.phases.map(e => e.eventId)), [['c', 'a'], ['b']]);
  const row = sendEventRow(groups[0].latest);
  assert.deepEqual(row, sendEventRow(latestSendEvents([start, recovery])[0]));
  assert.equal(row.code, 'TC001');
  assert.equal(row.hex, '16 01');
  assert.match(row.status, /待确认/);
  assert.deepEqual(recovery.details, { requestId: 'r' });
  const orphan = { ...start, requestId: undefined, seq: 4, eventId: 'd' };
  const other = { ...start, modelId: 'other', seq: 5, eventId: 'e' };
  assert.equal(eventGroups([start, orphan, other]).length, 3);
});

test('duplicate pages, backfill and subscription boundaries preserve unique chronological rows', () => {
  const event = { eventId: 'a', seq: 10, timestampUtc: '2026-12-13T12:15:00.000Z',
    modelId: 'm', source: 'ui', status: 'LOCAL_UDP_WRITTEN', severity: 'info' as const,
    summary: '本机写入', type: 'tc.send.udpWritten', details: { sentAtNs: '1797135300123000000' } };
  const earlier = { ...event, seq: 3, eventId: 'b' };
  const page = mergeEventPage([event], [earlier, earlier, event], 0);
  assert.deepEqual(page.map(e => e.seq), [3, 10]);
  assert.equal(mergeEventPage(page, [], 0), page);
  assert.deepEqual(mergeEventPage(page, [earlier], 3), [event]);
  assert.equal(sendEventRow(event).time.slice(-4), '.123');
  assert.match(sendEventRow(event).reason, /设备执行结果未知/);
});

test('runtime rows have distinct kinds and retain the send identity when filtering alarms', () => {
  for (const [type, expected] of Object.entries({
    'tc.send.failed': 'send', 'tc.send.udpWritten': 'send', 'tm.verdict.rule_passed': 'verdict',
    'tm.verdict.alarm_started': 'alert', 'tm.source.interrupted': 'alert', 'tm.source.startFailed': 'alert',
    'tm.recording.failed': 'alert', 'report.exported': 'report', 'test.run.abnormal': 'test', 'ipc.reconnected': 'diagnostic',
  })) assert.equal(eventKind({ type }), expected, type);
});

test('mixed history uses a single clear boundary and newest sequence across all categories', () => {
  const entry = (seq: number, type: string) => ({
    seq, type, eventId: String(seq), requestId: 'r', modelId: 'm', source: 'ui', timestampUtc: '2026-12-13T12:15:00Z',
    status: 'OK', severity: 'info' as const, summary: '事件',
  });
  const requested = entry(1, 'tc.send.requested'), report = entry(2, 'report.exported');
  const written = entry(3, 'tc.send.udpWritten'), verdict = entry(4, 'tm.verdict.rule_passed');
  const all = mergeEventPage([requested, report], [verdict, written, report], 0);
  assert.deepEqual(eventGroups(all).map(g => g.latest.seq), [4, 3, 2]);
  assert.deepEqual(eventGroups(all)[1].phases.map(e => e.seq), [3, 1]);
  assert.deepEqual(mergeEventPage(all, [requested, written], 4), []);
  assert.deepEqual(mergeEventPage(all, [verdict, entry(5, 'tc.send.requested')], 4).map(e => e.seq), [5]);
});
