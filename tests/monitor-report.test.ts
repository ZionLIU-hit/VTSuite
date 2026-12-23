import assert from 'node:assert/strict';
import test from 'node:test';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { MonitorCompletions, monitorReportItems, readMonitorReport } from '../packages/vtsuite-monitoring/src/report-items.js';

const base = {profile_id:'P',session_id:'S',rule_id:'R',rule_name:'温度检查',cycle_id:'C'};
const start = '2026-12-02T01:01:04.225Z', finish = '2026-12-02T01:02:03.334Z';
const event = { ...base, kind:'JUDGEMENT_CYCLE_ENDED', occurred_at_utc:finish, evidence:{
  cycle_entered_at_utc:start,cycle_ended_at_utc:finish,requirement:'REACH',result:'FAIL',
  timing:{continuous_required_ms:5000,continuous_elapsed_ms:3000},
  criteria:[{telemetry_id:'T1',telemetry_name:'温度',op:'between',lower:10,upper:12,actual_value:11}],
}};

test('one result per session, rule and cycle even when a final true sample and duplicate alarms coexist',()=>{
  const rows=monitorReportItems([event,{...base,kind:'ALARM_OCCURRED',occurred_at_utc:finish},
    {...base,kind:'RULE_FAILED'}, {...event,session_id:'S2',evidence:{...event.evidence,result:'PASS'}},
    {...event,cycle_id:'C2', evidence:{...event.evidence,result:'STOPPED',cycle_end_reason:'USER_ABORTED'}},
    {...event,cycle_id:'C3', evidence:{...event.evidence,result:'ENDED',requirement:'HOLD'}},
    {...event,cycle_id:'C4',kind:'EVENT_ENDED',evidence:{requirement:'RECORD_CHANGES'}}]);
  assert.deepEqual(rows.map(row=>row.verdict),['FAIL','PASS','INCOMPLETE','INFO','INFO']);
  assert.equal(rows[0].startNs,String(BigInt(Date.parse(start))*1000000n));
  assert.equal(rows[0].endNs,String(BigInt(Date.parse(finish))*1000000n));
  assert.equal(rows[0].plot,true);
  assert.equal(rows[0].variables[0].telemetryId,'T1');
  assert.deepEqual(rows[0].thresholds,[10,12]);
  assert.match(rows[0].actual,/^T1=11，连续满足 3 s/);
  assert.match(rows[0].requirement,/连续满足 5 s/);
  assert.match(rows[2].actual,/人工停止/);
});

test('report pages include results outside the recent feed and never consult an edited profile',async()=>{
  const pages:string[]=[];
  const c = new MonitorController(async(op, args)=>{
    if (op==='sessions') return {status:'OK',session:{...base,state:'STOPPED',event_count:201,profile:{groups:[{rules:[
      {rule_id:'R',report:{plot:'never'}},{rule_id:'D',name:'禁用',enabled:false}]}]}}};
    if (op==='events' && args.reportCursor) {
      pages.push(args.reportCursor);
      return args.reportCursor==='0'
        ? {status:'OK',events:Array(200).fill({...base,kind:'SESSION_STARTED',recording_context:{databasePath:'D:/T.sqlite'}}),nextCursor:'9000'}
        : {status:'OK',events:[event],nextCursor:''};
    }
    return {status:'OK',profiles:[],templates:[]};
  });
  c.selectModel('M');
  const report=await readMonitorReport(c,'M','P','S');
  assert.deepEqual(pages,['0','9000']);
  assert.equal(report.databasePath,'D:/T.sqlite');
  assert.deepEqual(report.items.map(item=>item.verdict),['FAIL','SKIPPED']);
  assert.equal(report.items[0].plot,false);
});

test('background stop is observed once, old archived sessions are not re-exported', async()=>{
  const received:string[]=[];
  const observer=new MonitorCompletions((_model,_profile,id)=>received.push(id));
  const stopped={profileId:'P',sessionId:'S',state:'STOPPED'};
  observer.observe('M',stopped);
  assert.deepEqual(received,[]);
  observer.observe('M',{...stopped,state:'RUNNING'});
  const c=new MonitorController(async(op)=>op==='status'?{status:'OK',runtime:stopped}:{status:'OK',profiles:[]},
    (model,runtime)=>observer.observe(model,runtime));
  c.selectModel('M');
  await observer.checkBackground(c);
  observer.observe('M',stopped);
  assert.deepEqual(received,['S']);
});
