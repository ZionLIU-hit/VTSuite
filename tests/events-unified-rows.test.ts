import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EventRow, RunSendRows } from '../packages/vtsuite-events/src/event-rows.js';
import { eventGroups, rowTimestamp } from '../packages/vtsuite-events/src/presentation.js';
import { groupRunSends } from '../packages/vtsuite-events/src/run-sends.js';
import { readRunNames } from '../packages/vtsuite-events/src/run-names.js';
import type { VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';

const command: VTSuiteEvent = {
  eventId: 'send-a', seq: 2, timestampUtc: '2026-12-19T01:04:05.678Z', modelId: 'M',
  type: 'tc.send.udpWritten', severity: 'info', status: 'LOCAL_UDP_WRITTEN', source: 'tc',
  summary: '本机已写入', runId: 'test-a', details: { commandId: 'BZ2001', commandName: '示例指令', commandHex: '01 02' },
};
const start = { ...command, eventId: 'start', seq: 1, type: 'test.run.started', status: 'EXECUTE', timestampUtc: '2026-12-18T01:02:03.456Z' };
const end = { ...command, eventId: 'end', seq: 3, type: 'test.run.finished', status: 'FAIL', summary: '状态不符' };
const batch = { runId: 'test-a', flagged: 1, groups: eventGroups([command]) };
function run(from?: VTSuiteEvent, to?: VTSuiteEvent) {
  return renderToStaticMarkup(React.createElement(RunSendRows, { batch, start: from, end: to, onSelect() {} }));
}
function render(event: VTSuiteEvent, nested = false) {
  return renderToStaticMarkup(React.createElement(EventRow, { event, nested, flagged: false, selected: false, onSelect() {} }));
}

test('run headers and timeline entries use identical columns and timestamp precision', () => {
  const header = run(start, end);
  for (const row of [header, render(command), render(command, true)]) {
    assert.equal(row.match(/<td\b/g)?.length, 7);
    assert.doesNotMatch(row, /colSpan/i);
    assert.match(row, /class="vte-event-time"><span>\d{4}-\d\d-\d\d<\/span><span>\d\d:\d\d:\d\d\.\d{3}/);
  }
  assert.match(header, /aria-expanded="false"/);
  assert.match(header, /data-kind="test".*细则/);
  assert.ok(header.includes(rowTimestamp(start).time));
  assert.ok(header.includes(rowTimestamp(end).date + ' ' + rowTimestamp(end).time));
  assert.match(header, /1 条异常/);
  assert.match(header, /data-severity="error">测试失败/);
  assert.doesNotMatch(header, /BZ2001/);
  assert.match(render(command, true), /data-run-command="true".*data-kind="send".*BZ2001.*示例指令.*01 02.*本机已写入/);
});

test('partial pages and stopped runs never imply a successful completion', () => {
  assert.match(run(), /已加载首条.*已加载末条.*部分记录/);
  assert.match(run(start), /尚无结束记录/);
  assert.match(run(start, { ...end, status: 'STOPPED' }), /data-severity="warning">已停止/);
  assert.doesNotMatch(run(), /测试通过/);
});

test('run row shows the exact specification name without a loaded count or command fallback', () => {
  const renderBatch = (specificationName: string, current = batch) => renderToStaticMarkup(
    React.createElement(RunSendRows, { batch: current, start, end, specificationName, onSelect() {} }));
  const header = renderBatch('分组 A 功能检查');
  assert.match(header, /<\/span>分组 A 功能检查<\/button>/);
  assert.doesNotMatch(header, /已加载|示例指令|细则发令/);
  assert.match(header, /测试失败/);
  assert.match(renderBatch(''), /细则发令 · test-a/);
  assert.match(run({ ...start, details: { specification_name: '旧名' } }, end), /<\/span>旧名<\/button>/);
  const groups = eventGroups([{ ...command, details: { specificationName: '已发布时的名称' } }]);
  const captured = [...groupRunSends(groups, 'send').runs.values()][0];
  assert.match(renderBatch('别名', captured), /<\/span>已发布时的名称<\/button>/);
});

test('live and archived names are strictly matched by model and run, with partial page recovery', async () => {
  const calls: string[] = [];
  const summary = (runId: string, name: string, modelId = 'M') => ({ modelId, runId, name });
  const result = await readRunNames('M', ['a','b','b','c','d','e'], new AbortController().signal, async (method, args) => {
    calls.push(method);
    if (method === 'test.run.snapshot') return { status: 'OK', runs: [
      summary('x', '不相关'), summary('a',' 同一批次 '), summary('b','另一型号','X')] };
    if (method === 'test.record.list') return { status: 'OK', records: [summary('b','旧名称'), summary('a','重复')] };
    assert.equal(args.limit, 1);
    if (args.runId === 'c') throw new Error('已删除');
    if (args.runId === 'd') return { status: 'OK', summary: summary('e','错误编号') };
    return { status: 'OK', summary: summary('e','历史名称') };
  });
  assert.deepEqual(calls, ['test.run.snapshot', 'test.record.list', 'test.record.get', 'test.record.get', 'test.record.get']);
  assert.deepEqual(result.names, [{runId:'a',name:'同一批次'},{runId:'b',name:'旧名称'},{runId:'e',name:'历史名称'}]);
});

test('live runs need one read and cancellation never continues to archives', async () => {
  const stop = new AbortController();
  let calls = 0;
  const result = await readRunNames('M', ['a','b'], stop.signal, async () => {
    calls++;
    return { status: 'OK', runs: ['a','b'].map(runId => ({ modelId:'M',runId,name:'同名细则' })) };
  });
  assert.equal(result.names.length, 2);
  assert.equal(calls, 1);
  await assert.rejects(readRunNames('M', ['../invalid'], stop.signal, async () => { throw Error(); }), /编号无效/);
  await assert.rejects(readRunNames('M', ['b'], stop.signal, async () => {
    calls++; stop.abort(); return {};
  }), {name: 'AbortError'});
  assert.equal(calls, 2);
});

test('category and severity are independent for commands, verdicts and alarms', () => {
  assert.match(render({ ...command, status: 'LOCAL_SEND_FAILED' }), /data-kind="send".*data-severity="error">本机发送失败/);
  assert.match(render({ ...command, type: 'tm.verdict.rule', status: 'RULE_FAILED' }), /data-kind="verdict".*data-severity="error">判读失败/);
  assert.match(render({ ...command, type: 'tm.verdict.alarm', status: 'ALARM', severity: 'warning' }), /data-kind="alert".*data-severity="warning">告警/);
});
