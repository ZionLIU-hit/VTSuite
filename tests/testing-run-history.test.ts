import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {abnormalHistory,cycleHistory,eventHistory,readingVariable,stepHistory} from '../packages/vtsuite-testing-ui/src/run-history.js';
import {historySelection} from '../packages/vtsuite-history/src/event-selection.js';
import {processRows} from '../packages/vtsuite-testing-ui/src/process-runtime.js';
import {summarizeMonitoringRules} from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';
import {Running,ProcessEvents} from '../packages/vtsuite-testing-ui/src/running.js';
import {EventDetail,ProcessMonitor} from '../packages/vtsuite-testing-ui/src/process-monitor.js';
import type {Json,Run,RunStep} from '../packages/vtsuite-testing-ui/src/model.js';

const t=Date.parse('2026-12-24T23:59:55.123Z');
const at=(ms:number)=>new Date(t+ms).toISOString();
const ns=(ms:number)=>String(BigInt(t+ms)*1000000n);
const recordingContext={recordingId:'r1',databasePath:'D:/data/r1.sqlite'};
const run:Run={runId:'r',name:'供电',mode:'EXECUTE',status:'RUNNING',steps:[],abnormals:[],recordingContext};
const sample={telemetry_id:'V',telemetryName:'电压',reference:'s/p/V',criterionIndex:0,criterionState:'TRUE',value:28};
const second={...sample,reference:'s/other/V',telemetryName:'备份电压'};
const step:RunStep={stepId:'a',name:'检查电压',status:'PASS',startedAtUtc:at(100),finishedAtUtc:at(12000),
  diagnostics:[sample,second,{...sample,referenced_sample:{value:27}}]};
const refs=(entry:Json)=>(entry.evidence as {predicates:Json[]}).predicates;
const check=(entry:Json|undefined,begin:number,end:number,exact=false)=>{
  assert.ok(entry);
  assert.equal(entry.runId,'r');
  assert.equal(entry.beforeNs,ns(exact ? begin : begin-5000));
  assert.equal(entry.afterNs,exact ? String(BigInt(ns(end))+1n) : ns(end+5000));
  assert.deepEqual(entry.recordingContext,recordingContext);
  return entry;
};

test('whole step keeps distinct packets, operand shortcut takes one, and an open step ends at the click',()=>{
  const whole=check(stepHistory(run,step),100,12000,true);
  assert.deepEqual(refs(whole),[{telemetryId:'V',sourceId:'s',packetId:'p',name:'电压'},
    {telemetryId:'V',sourceId:'s',packetId:'other',name:'备份电压'}]);
  const one=check(stepHistory(run,{...step,status:'WAITING',finishedAtUtc:undefined},readingVariable(second),t+25000),100,25000,true);
  assert.deepEqual(refs(one),[refs(whole)[1]]);
  assert.match(String(one.rule_name),/检查电压.*备份电压/);
  assert.deepEqual(readingVariable({criterion:{telemetry_ref:{telemetryId:'V',sourceId:'s',packetId:'p'},
    telemetry_name:'电压'}}),refs(whole)[0]);
  assert.equal(readingVariable({telemetry_id:'V',reference:'s//V'})?.sourceId,'s');
  assert.equal(readingVariable({telemetry_id:'V',criterion:{telemetry_ref:'s/p/V'}})?.packetId,'p');
});

test('no timestamp never opens live data, valid time-only items retain the archive and judgement clocks',()=>{
  assert.equal(stepHistory(run,{...step,startedAtUtc:at(12500)}),undefined);
  assert.equal(eventHistory(run,{kind:'ALARM_STARTED'}),undefined);
  assert.equal(stepHistory(run,{stepId:'missing',status:'NOT_RUN'}),undefined);
  const archived={...run,status:'PASS'};
  const old=check(stepHistory(archived,{stepId:'old',status:'PASS',judgement:{startNs:ns(2000),endNs:ns(5000)}}),2000,5000,true);
  assert.equal(old.timeOnly,true);
  assert.deepEqual(refs(old),[]);
  check(stepHistory(archived,{...step,finishedAtUtc:undefined}),100,100,true);
  const item=check(abnormalHistory({...archived,steps:[step]},
    {abnormalId:'a',stepId:'a',timestampUtc:at(300),diagnostics:[second]}),100,300);
  assert.equal(refs(item)[0].packetId,'other');
});

const rules=summarizeMonitoringRules({profile:{groups:[{rules:[{rule_id:'rule',name:'电压判读',
  judgement_interval:{requirement:'HOLD'},assertion:{criteria:[
    {telemetry_id:'V',telemetry_name:'电压',telemetry_definition_snapshot:{dependencies:[
      {telemetry_id:'V',fields:{packetBindings:[{sourceId:'s',packetId:'p'}]}}]}},
    {telemetry_id:'A',telemetry_name:'电流'}]}}]}]}});
const event=(kind:string,time:number,id:string,related?:string)=>({event_id:id,kind,related_event_id:related,
  rule_id:'rule',occurred_at_utc:at(time),recording_context:{recordingId:'r1'},evidence:{criteria:[sample]}});
const events=[event('JUDGEMENT_CYCLE_STARTED',100,'a'),event('ALARM_STARTED',900,'b'),
  event('ALARM_RECOVERED',7800,'c','b'),event('JUDGEMENT_CYCLE_ENDED',9000,'d','a'),
  event('JUDGEMENT_CYCLE_STARTED',21000,'e'),event('ALARM_STARTED',22000,'f')];
const rows=processRows(rules,events,'RUNNING');
const [row]=rows;
const [old,current]=row.cycles;

test('selected intervals and alarm pairs keep their own bounds, inputs and recording, including drawer events',()=>{
  const all=check(cycleHistory(run,row,old),100,9000,true);
  assert.deepEqual(refs(all).map(v=>[v.telemetryId,v.name,v.packetId]),[['V','电压','p'],['A','电流',undefined]]);
  const alarm=check(cycleHistory(run,row,old,old.occurrences[0]),900,7800);
  assert.deepEqual(refs(alarm),refs(all));
  check(cycleHistory(run,row,current,current.occurrences[0],t+28000),22000,28000);
  check(cycleHistory(run,row,current,undefined,t+31000),21000,31000,true);
  for(const e of events.slice(1,3)) assert.deepEqual(refs(check(eventHistory(run,e,events,rows),900,7800)),refs(all));
  const abnormal=check(abnormalHistory(run,{abnormalId:'ab',diagnostics:[events[1]],startedAtUtc:at(0),
    timestampUtc:at(1000)},events,rows),900,7800);
  assert.deepEqual(refs(abnormal),refs(all));
  const calculated=check(eventHistory(run,{...events[1],kind:'ALARM_OCCURRED',evidence:{
    criteria:[{calculation:{telemetry_ids:['a','b']},dependencies:[{telemetry_id:'a',telemetry_name:'输入一'}]}]}}),900,900);
  assert.deepEqual(refs(calculated).map(x=>x.telemetryId),['a','b']);
});

test('shortcuts appear alongside the selected reading, alarm, interval and drawer event',()=>{
  const render=(linked:boolean)=>renderToStaticMarkup(React.createElement(Running,{modelId:'m',
    initialRun:{...run,steps:[step]},call:async()=>{throw Error('unexpected call');},
    confirmStep:async()=>{throw Error('unexpected confirmation');},onHistory:linked?()=>{}:undefined}));
  assert.match(render(true),/查历史 · 检查电压.*单项查历史 · 电压.*单项查历史 · 备份电压/s);
  assert.doesNotMatch(render(false),/查历史|vt-lookup-history/);
  const detail=renderToStaticMarkup(React.createElement(EventDetail,{row,index:0,query(){},queryEvent(){}}));
  assert.match(detail,/区间查历史.*第 1 次触发查历史.*区间事件.*查历史/s);
  assert.match(detail,/vt-pr-cycle.*区间查历史.*vt-metrics/s);
  assert.doesNotMatch(detail,/上一区间|下一区间|查看历史区间|<select/);
  assert.equal(detail.match(/区间查历史/g)?.length,1);
  assert.doesNotMatch(detail,/vt-pr-detail-bar|vt-panel-title|vt-panel-cond/);
  const unlinked=renderToStaticMarkup(React.createElement(EventDetail,{row,index:0}));
  assert.doesNotMatch(unlinked,/查历史/);
  const drawer=renderToStaticMarkup(React.createElement(ProcessEvents,{events,openHistory(){}}));
  assert.equal(drawer.match(/>查历史</g)?.length,events.length);
  const pmHtml=renderToStaticMarkup(React.createElement(ProcessMonitor,{
    run:{...run,monitorEvents:events},
    call:(async()=>({})) as never,
    sampleCall:(async()=>({})) as never,
    archived:false,
    expanded:true,
    active:false,
    onHistory(){},
  }));
  assert.match(pmHtml,/曲线 \/ 历史|过程判读/);
});

test('whole step history includes trigger, verdict, missing samples, formula inputs and only the chosen branch',()=>{
  const entry=stepHistory(run,{...step,branchId:'b',
    triggerDiagnostics:[{criterionIndex:0,reference:'s/p/READY',telemetryName:'就绪'}],
    stepPlan:{step_id:'a',dispatch:{criteria_group:{atoms:[{telemetry_ref:'READY'},{telemetry_ref:'s/q/COLD'}]}},
      branches:[{branch_id:'a',expectation:{atoms:[{telemetry_ref:'OTHER'}]}},
        {branch_id:'b',expectation:{atoms:[{expression:'`s/p/V`.value > abs(I.raw) + 2'}]}}]},
  });
  const q=historySelection(entry!);
  assert.deepEqual(q.variables.map(v=>[v.packetId,v.telemetryId]),[['p','READY'],['p','V'],['other','V'],['q','COLD'],['','I']]);
  assert.equal(q.fromNs,ns(100));
  assert.equal(q.toNs,String(BigInt(ns(12000))+1n));
  assert.deepEqual(q.markers,[ns(100),ns(12000)]);
});
