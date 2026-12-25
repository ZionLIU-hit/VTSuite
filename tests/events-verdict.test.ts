import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EventRow } from '../packages/vtsuite-events/src/event-rows.js';
import { eventGroups, mergeEventPage, presentEvent, rowTimestamp } from '../packages/vtsuite-events/src/presentation.js';
import { groupRunSends } from '../packages/vtsuite-events/src/run-sends.js';
import { verdictView } from '../packages/vtsuite-events/src/verdict.js';
import type { VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';

const utc = (second: number) => '2026-12-23T11:12:0' + second + '.123Z';
const verdict = (seq: number, kind: string, evidence: object, extra: object = {}): VTSuiteEvent => ({
  eventId: 'row-' + seq, seq, modelId: 'M', runId: 'run', stepId: 'S', requestId: 'same',
  source: 'testing', status: kind, type: 'tm.verdict.' + kind.toLowerCase(),
  timestampUtc: utc(9), severity: 'info', summary: '母线监视 · ' + kind,
  details: { kind, occurred_at_utc: utc(8), observed_at_utc: utc(seq), rule_name: '母线监视',
    rule_id: 'R', test_monitor_scope: 'GLOBAL', evidence, ...extra },
});
const send = (seq: number, id: string): VTSuiteEvent => ({
  ...verdict(seq, 'LOCAL_UDP_WRITTEN', {}), type: 'tc.send.udpWritten', source: 'tc',
  timestampUtc: utc(seq), requestId: id, details: { commandName: '开机' },
});
const render = (event: VTSuiteEvent) => renderToStaticMarkup(React.createElement(EventRow, {
  event, onSelect() {}, flagged: event.severity !== 'info', selected: false,
}));

test('the default timeline folds sends while keeping delayed alarm edges in observation order', () => {
  const trigger = verdict(3, 'ALARM_STARTED', { criteria: [{ telemetry_name: '电压', actual_value: 0, unit: 'V' }] },
    { observed_at_utc: utc(1) });
  const recovery = verdict(4, 'ALARM_RECOVERED', { criteria: [{ telemetry_name: '电压', actual_display: '27.3 V' }] });
  const next = verdict(5, 'ALARM_STARTED', { criteria: [{ telemetry_name: '电压', actual_value: 1 }] });
  const merged = mergeEventPage([send(2, 'a'), trigger, recovery], [recovery, next, send(6, 'b')], 0);
  const groups = eventGroups(merged);
  for (const category of ['business', 'all']) {
    const result = groupRunSends(groups, category);
    assert.equal(result.runs.size, 1);
    assert.deepEqual(result.rows.map(r => 'latest' in r ? r.latest.seq : r.groups.map(g => g.latest.seq)),
      [[6, 5, 4, 2, 3]]);
  }
  const verdictResult = groupRunSends(groups, 'verdict');
  assert.equal(verdictResult.runs.size, 1);
  assert.deepEqual(verdictResult.rows.map(r => 'latest' in r ? r.latest.seq : r.groups.map(g => g.latest.seq)),
    [[6, 5, 4, 2, 3]]);
  const alertResult = groupRunSends(groups, 'alert');
  assert.equal(alertResult.runs.size, 0);
  assert.deepEqual(alertResult.rows.map(r => 'latest' in r ? r.latest.seq : 0), [6, 5, 4, 2, 3]);
  assert.equal(groupRunSends(groups, 'send').runs.size, 1);
  assert.deepEqual(groups.map(g => g.latest.seq), [6, 5, 4, 3, 2]);
  assert.equal(rowTimestamp(trigger).utc, utc(1));
  assert.match(render(trigger), /母线监视.*过程判读.*电压=0 V.*告警触发/s);
  assert.match(render(recovery), /母线监视.*电压=27.3 V.*data-recovered="true".*告警恢复/s);
  assert.doesNotMatch(render(next), /ALARM_STARTED/);
});

test('step evidence prefers the measured value and never substitutes a target or stale sample', () => {
  const failed = verdict(1, 'STEP_FAILED', { reason: 'EXPECTATION_TIMEOUT', criteria: [
    { telemetry_id: 'A', telemetryName: '工作状态', actualDisplay: '就绪（2）', value: 2, criterion: { value: 999 } },
    { telemetry_id: 'S/P/B', criterionState: 'FALSE', actual: 0, criterion: { value: 33 } },
    { telemetry_id: 'C', raw: '18446744073709551615', criterion: { value_source: 'RAW' } },
    { telemetry_id: 'D', value: 125, reason: 'STALE' },
    { telemetry_id: 'E', reason: 'NOT_RECEIVED', criterion: { value: 123 } },
    { telemetry_id: 'F', delta: '0', actualDisplay: '0x12', criterion: { op: 'counter_increment' } },
  ] }, { test_monitor_scope: 'STEP', rule_name: '检查电源', rule_id: 'step-1' });
  assert.match(render(failed), /检查电源.*步骤判读.*B=0.*工作状态=就绪（2）.*原码.*18446744073709551615.*遥测已过期.*未收到遥测.*ΔF=0.*步骤失败/s);
  assert.doesNotMatch(render(failed), /S\/P\/B|999|D=125|E=123|0x12/);
  assert.equal(presentEvent(failed).reason, '结果判读超时');
  assert.deepEqual(presentEvent(failed).parameters[0], ['工作状态 · A', '就绪（2）']);
  const unmeasured = verdict(2, 'RULE_FAILED', { criteria: [{ telemetry_id: 'A', value: 27, child_truth: 'INDETERMINATE' }] });
  assert.equal(verdictView(unmeasured)?.content, 'A=—');
  assert.equal(presentEvent(verdict(3, 'STEP_INCOMPLETE', {})).status, '步骤未完成');
  assert.equal(presentEvent(verdict(4, 'STEP_PASSED', {})).status, '步骤通过');
});

test('end conditions, intervals, changes and legacy abnormal events retain the correct measured source', () => {
  const end = verdict(1, 'END_TRIGGERED', { afterConditionDelayMs: 1250, criteria: [{ telemetry_id: 'A', value: 0 }] });
  assert.match(render(end), /结束条件.*A=0.*1.25 秒后结束.*结束条件触发/s);
  assert.equal(presentEvent(verdict(2, 'STEP_FAILED', { reason: 'POST_MONITOR_TIMEOUT' })).status, '结束等待超时');
  const changed = verdict(3, 'TELEMETRY_STATE_CHANGED', { telemetry_name: '阶段', previous_display: '准备',
    actual_display: '起飞', criteria: [{ telemetry_name: '阶段', actual_value: 10 }] }, { test_monitor_scope: 'PHASE' });
  assert.match(render(changed), /阶段判读.*阶段=准备 → 起飞.*状态变化/s);
  const cycle = verdict(4, 'JUDGEMENT_CYCLE_ENDED', { cycle_index: 2, result: 'PASS', end_criteria: [
    { telemetry_id: 'END', actual_value: 1 }], criteria: [{ telemetry_id: 'X', actual_value: 0 }] });
  assert.match(render(cycle), /第 2 次.*END=1.*X=0.*区间结束 · 通过/s);
  const old = { ...cycle, type: 'test.run.abnormal', status: 'ALARM', details: { code: 'PROCESS_MONITOR_ALARM',
    diagnostics: [verdict(5, 'ALARM_STARTED', { criteria: [{ telemetry_id: 'Y', actual_value: 3 }] }).details] } };
  assert.match(render(old), /母线监视.*Y=3.*告警触发/s);
  assert.equal(rowTimestamp(old).utc, utc(5));
});

test('failed comparisons preserve the observed enum label and counter delta',()=>{
  const row=verdict(1,'STEP_FAILED',{criteria:[
    {telemetryName:'模式',criterionState:'FALSE',reason:'CONDITION_UNMET',actualDisplay:'备用（1）'},
    {telemetryName:'计数',criterion:{op:'counter_increment'},reason:'CONDITION_UNMET',delta:'0',actualDisplay:'6'},
  ]},{test_monitor_scope:'STEP'});
  assert.match(verdictView(row)!.content,/模式=备用（1）.*Δ计数=0/);
});
