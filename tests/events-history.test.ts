import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {EventRow, EventHistoryButton} from '../packages/vtsuite-events/src/event-rows.js';
import {eventHistoryPayload, hasHistorySample} from '../packages/vtsuite-events/src/event-history.js';
import {verdictView} from '../packages/vtsuite-events/src/verdict.js';
import type {VTSuiteEvent} from '../packages/vtsuite-events/src/types.js';

const observed = '2026-12-23T10:11:12.345Z';
const changed = '2026-12-23T10:11:18.345Z';
const context = {databasePath:'demo.db', recordingId:'r'};
const alarm = (evidence:object, status='ALARM_STARTED'): VTSuiteEvent => ({
  eventId:'event', seq:1, timestampUtc:changed, modelId:'model', runId:'run', source:'testing',
  status, type:'tm.verdict.'+status.toLowerCase(), severity:'warning', summary:'告警',
  details:{rule_name:'电源判读', observed_at_utc:observed, occurred_at_utc:changed, evidence, recording_context:context},
});
const a = {telemetry_id:'A', telemetryName:'电压', reference:'S/P/A', actual:0, criterion:{value:5}};
const b = {telemetry_name:'电压', criterion:{telemetry_ref:{sourceId:'S', packetId:'Q', telemetryId:'A'}},
  referenced_sample:{telemetry_id:'A', value:6}, actualDisplay:'6 V'};
const criteria = (payload?:Record<string, unknown>) => (payload?.evidence as {criteria: Record<string,unknown>[]}).criteria;

test('event history keeps the observed time, scoped identities and a zero reading for STEP and legacy alarms', () => {
  const step = alarm({criteria:[a,b]}, 'STEP_FAILED');
  const old = {...step, type:'test.run.abnormal', details:{code:'PROCESS_MONITOR_ALARM', diagnostics:[step.details]}};
  for (const event of [step,old]) {
    const item = eventHistoryPayload(event)!;
    assert.equal(item.modelId, 'model');
    assert.equal(item.runId, 'run');
    assert.equal(item.occurred_at_utc, observed);
    assert.equal(item.rule_name, '电源判读');
    assert.equal(item.beforeMs, 5000);
    assert.equal(item.afterMs, 5000);
    assert.equal(item.timeOnly, undefined);
    assert.deepEqual(item.recordingContext, context);
    assert.deepEqual(criteria(item).map(v => [v.sourceId,v.packetId,v.telemetryId,v.name]), [
      ['S','P','A','电压'], ['S','Q','A','电压'],
    ]);
    assert.equal(criteria(item)[0].actual, 0);
    assert.equal(criteria(item)[1].actualDisplay, '6 V');
    const reading = verdictView(event)!.readings[1];
    assert.deepEqual(criteria(eventHistoryPayload(event, reading.evidence)), [criteria(item)[1]]);
  }
});

test('changes, reminders, and cycle boundaries only pass visible evidence, never an unrelated rule snapshot', () => {
  const event = alarm({telemetry_id:'S/P/C', telemetry_name:'工作状态', previous_value:0, actual_value:1,
    criteria:[a,b], start_criteria:[a], end_criteria:[b], timing:{telemetry_id:'other'}}, 'TELEMETRY_STATE_CHANGED');
  const payload = eventHistoryPayload(event);
  assert.deepEqual(criteria(payload).map(v => [v.sourceId, v.packetId, v.telemetryId, v.previous_value]), [['S','P','C',0]]);
  assert.doesNotMatch(JSON.stringify(payload), /other|电压/);
  const reminder = alarm({telemetry_id:'D', age_ms:1000}, 'TELEMETRY_UPDATE_REMINDER_STARTED');
  assert.equal(criteria(eventHistoryPayload(reminder))[0].telemetryId,'D');
  const cycle = alarm({criteria:[a], start_criteria:[{telemetry_id:'START'}], end_criteria:[{telemetry_id:'END'}]},
    'JUDGEMENT_CYCLE_ENDED');
  assert.deepEqual(criteria(eventHistoryPayload(cycle)).map(v => v.telemetryId), ['END','A']);
});

test('individual calculated and missing readings do not pick adjacent parameters or delta rows', () => {
  const calc = {calculation:{telemetry_ids:['X','Y']}, actual_value:0, dependencies:[{telemetry_id:'X'},{telemetry_id:'Y'}]};
  const event = alarm({criteria:[a,calc, {telemetry_name:'未绑定',reason:'NOT_RECEIVED'}]});
  const data = verdictView(event)!.readings;
  assert.deepEqual(criteria(eventHistoryPayload(event, data[1].evidence)).map(v => v.telemetryId), ['X','Y']);
  assert.ok(!hasHistorySample(data[2].evidence));
  assert.equal(eventHistoryPayload(event, data[2].evidence), undefined);
});

test('old change and dispatch records preserve a unique qualified binding without guessing by name', () => {
  const old = {telemetry_name:'电压',previous_value:0,actual_value:1,criteria:[a,b]};
  assert.ok(eventHistoryPayload(alarm(old))!.timeOnly);
  const scoped = alarm({...old, criterion_id:'Q', criteria:[a,{...b,criterion_id:'Q'}]});
  assert.deepEqual(criteria(eventHistoryPayload(scoped)).map(v => [v.packetId,v.telemetryId]),[['Q','A']]);
  const dispatch = {...scoped,type:'test.run.abnormal',details:{code:'DISPATCH_TIMEOUT',diagnostics:[a]}};
  assert.equal(criteria(eventHistoryPayload(dispatch))[0].packetId,'P');
});

test('commands use actual sent time with no variable inference, while diagnostics and invalid dates have no action', () => {
  const send = {...alarm({}), type:'tc.send.udpWritten', details:{commandName:'上电', recordingContext:context,
    sentAtNs:String(BigInt(Date.parse(observed))*1000000n), parameters:{telemetry_id:'unrelated'}}};
  const payload = eventHistoryPayload(send)!;
  assert.equal(payload.timeOnly,true);
  assert.equal(payload.occurred_at_utc,observed);
  assert.equal(payload.rule_name,'上电');
  assert.deepEqual(payload.recordingContext, context);
  assert.deepEqual(criteria(payload),[]);
  const render = (event:VTSuiteEvent, callback?:()=>void) => renderToStaticMarkup(React.createElement(EventRow,
    {event, nested:true, selected:true, flagged:false, onSelect() {}, onHistory:callback}));
  assert.doesNotMatch(render(send),/查历史/);
  assert.match(render(send,()=>{}),/aria-selected="true".*上电.*查历史/);
  for (const event of [{...send, type:'runtime.crash'}, {...send, type:'report.exported'},
    {...send, timestampUtc:'?', details:{}}]) {
    assert.equal(eventHistoryPayload(event),undefined);
    assert.doesNotMatch(render(event,()=>{}),/查历史/);
  }
});

test('clicking history stops propagation to the row and sends only the requested parameter', () => {
  let stopped = false, payload:Record<string,unknown>|undefined;
  const button = EventHistoryButton({event:alarm({criteria:[a,b]}), name:'电压', single:b,
    onHistory(value) { payload = value; }});
  button.props.onClick({stopPropagation() {stopped = true;}});
  assert.ok(stopped);
  assert.deepEqual(criteria(payload).map(v=>v.packetId),['Q']);
});
