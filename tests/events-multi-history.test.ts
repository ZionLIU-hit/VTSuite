import assert from 'node:assert/strict';
import test from 'node:test';
import { historySelection } from '../packages/vtsuite-history/src/event-selection.js';
import { canMultiHistory, multiHistoryPayload } from '../packages/vtsuite-events/src/multi-history.js';
import type { EventRequest, VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';

const t=Date.parse('2026-12-24T10:11:12.345Z');
const iso=(ms=0)=>new Date(t+ms).toISOString();
const ns=(n=0)=>String(BigInt(t)*1000000n+BigInt(n));
const model='model';
const context={recordingId:'run-1',databasePath:'D:/data/run-1.sqlite'};
function send(seq:number,delta:number,name='上电'):VTSuiteEvent {
  return {eventId:'event-'+seq,seq,timestampUtc:iso(60000),modelId:model,runId:'r',source:'tc',
    type:'tc.send.udpWritten',status:'LOCAL_UDP_WRITTEN',severity:'info',summary:'本机 UDP 已写入',
    requestId:'request-'+seq,detailsDeferred:true,
    details:{sentAtNs:ns(delta),commandName:name,recordingContext:context,parameters:{telemetry_id:'not-input'}}};
}
function verdict(seq:number,observed:string,criteria:object[]):VTSuiteEvent {
  return {...send(seq,0),source:'testing',type:'tm.verdict.step_failed',status:'STEP_FAILED',
    details:{recording_context:context,observed_at_utc:observed,occurred_at_utc:iso(10000),evidence:{criteria}}};
}
const empty:EventRequest=async()=>({status:'OK',events:[]});
const unexpected:EventRequest=async()=>{throw Error('unexpected request');};
const reading={telemetry_id:'V',reference:'s/p/V',telemetryName:'电压',actual:0};
const evidence=(item:Record<string,unknown>)=>(item.evidence as {criteria:Record<string,unknown>[]}).criteria;

test('multiple selection follows all successful sends across cursors, trims by exact physical time and includes both ends',async()=>{
  const first=send(6,47,'甲'),last=send(1,86,'乙');
  const middle=send(4,50,'丙');
  const unconfirmed=[
    {...send(2,52),status:'LOCAL_SEND_FAILED',type:'tc.send.failed'},
    {...send(3,52),status:'PENDING_AUTH',type:'tc.send.requested'},
    {...send(7,52),status:'CANCELLED',type:'tc.send.cancelled'},
    {...send(8,52),status:'STATE_UNCERTAIN',type:'tc.send.uncertain'},
  ];
  for (const event of unconfirmed) assert.equal(canMultiHistory(event),false);
  const calls:number[]=[];
  const request:EventRequest=async(op,args,signal)=>{
    assert.equal(op,'query');
    const after=calls.length===0 ? 0 : 12;
    calls.push(after);
    assert.deepEqual(args,{modelId:model,category:'send',status:'LOCAL_UDP_WRITTEN',includeCleared:true,
      latest:false,after,limit:200,sentFromNs:ns(47),sentToNs:ns(86)});
    assert.equal(signal,stop.signal);
    if (!after) return {status:'OK',events:[last,...unconfirmed,middle,first,
      {...send(9,60),modelId:'other'},send(10,46),send(11,87),{...middle,eventId:'copy',seq:12}],cursor:12,hasMore:true};
    return {status:'OK',events:[send(13,50,'丙'),send(14,85,'丁')],cursor:14,hasMore:false};
  };
  const stop=new AbortController();
  const payload=await multiHistoryPayload(request,model,[last,first],stop.signal);
  assert.deepEqual(calls,[0,12]);
  assert.equal(payload.modelId,model);
  assert.equal(payload.runId,'r');
  assert.equal(payload.receiveNs,ns(47));
  assert.equal(payload.beforeNs,ns(47));
  assert.equal(payload.afterNs,ns(87));
  assert.equal(payload.intervalEndNs,ns(86));
  assert.equal(payload.multiRecord,true);
  assert.equal(payload.timeOnly,true);
  assert.deepEqual(payload.recordingContext,context);
  assert.deepEqual(evidence(payload),[]);
  assert.deepEqual(payload.commandMarkers,[
    {timeNs:ns(47),name:'甲'},{timeNs:ns(50),name:'丙'},{timeNs:ns(50),name:'丙'},
    {timeNs:ns(85),name:'丁'},{timeNs:ns(86),name:'乙'},
  ]);
});

test('observed times, legacy abnormal diagnostics, nested calculation inputs and route-specific readings are merged',async()=>{
  const start=verdict(4,'2026-12-24T10:11:12.345000007Z',[reading]);
  const end=verdict(6,iso(2500),[reading,{...reading,reference:'s/q/V'},
    {calculation:{telemetry_ids:['x','y']},dependencies:[{telemetry_id:'x'},{telemetry_id:'y'}]}]);
  const old={...start,type:'test.run.abnormal',details:{code:'PROCESS_MONITOR_ALARM',diagnostics:[start.details]}};
  const result=await multiHistoryPayload(empty,model,[{...end,runId:'other'},old,send(3,33)]);
  assert.equal(result.beforeNs,ns(7));
  assert.equal(result.intervalEndNs,ns(2500000000));
  assert.equal(result.afterNs,ns(2500000001));
  assert.equal(result.timeOnly,undefined);
  assert.equal(result.runId,undefined);
  assert.deepEqual(evidence(result).map(v=>[v.telemetryId,v.packetId]),[['V','p'],['V','q'],['x',''],['y','']]);
  assert.equal(evidence(result)[0].actual,0);
  assert.deepEqual(result.commandMarkers,[{timeNs:ns(33),name:'上电'}]);
  const history=historySelection(result);
  assert.equal(history.multiRecord,true);
  assert.equal(history.recordingId,'run-1');
  assert.equal(history.databasePath,context.databasePath);
  assert.deepEqual(history.variables.map(v=>v.telemetryId),['V','V','x','y']);
  assert.deepEqual(history.markers,[ns(7),ns(2500000000)]);
  assert.deepEqual(history.commandMarkers,result.commandMarkers);
});

test('equal timestamps retain a one-nanosecond interval and old commands use their event clock and code',async()=>{
  const old={...send(8,0),timestampUtc:iso(),details:{commandId:'CMD123'}};
  const event={...send(4,0),details:{sentAtNs:'0',commandName:'旧记录'},timestampUtc:iso()};
  const payload=await multiHistoryPayload(empty,model,[old,event]);
  assert.equal(payload.beforeNs,ns());
  assert.equal(payload.intervalEndNs,ns());
  assert.equal(payload.afterNs,ns(1));
  const history=historySelection(payload);
  assert.equal(history.fromNs,ns());
  assert.equal(history.toNs,ns(1));
  assert.deepEqual(history.commandMarkers,payload.commandMarkers);
  assert.deepEqual(payload.commandMarkers,[{name:'旧记录',timeNs:ns()},{name:'CMD123',timeNs:ns()}]);
  assert.equal((await multiHistoryPayload(empty,model,[old])).afterNs,ns(1));
});

test('context aliases recognize the same archive while conflicting models, IDs, files or invalid rows stop before reading',async()=>{
  const event=send(1,1);
  const other=(c:object)=>({...send(2,2),details:{sentAtNs:ns(2),recording_context:c}});
  const item=await multiHistoryPayload(empty,model,[event,other({session_id:'run-1',database_path:'d:\\DATA\\run-1.sqlite'})]);
  assert.equal((item.recordingContext as typeof context).recordingId,'run-1');
  for (const c of [{recordingId:'different'},{databasePath:'D:/other.sqlite'}])
    await assert.rejects(multiHistoryPayload(unexpected,model,[event,other(c)]),/不同的录制/);
  await assert.rejects(multiHistoryPayload(unexpected,model,[event,{...event,modelId:'other'}]),/型号/);
  await assert.rejects(multiHistoryPayload(unexpected,model,[]),/选择/);
  for (const invalid of [{...event,details:{},timestampUtc:'bad'},{...event,type:'report.exported'},
    {...event,type:'tc.send.failed',status:'LOCAL_SEND_FAILED'}]) {
    assert.equal(canMultiHistory(invalid),false);
    await assert.rejects(multiHistoryPayload(unexpected,model,[event,invalid]),/有效时间|成功发令/);
  }
});

test('failed pages, non-progressing cursors and cancellation cannot yield a partial marker list',async()=>{
  const pair=[send(1,1),send(2,2)];
  await assert.rejects(multiHistoryPayload(async()=>({status:'ERROR',message:'查询失败'}),model,pair),/查询失败/);
  await assert.rejects(multiHistoryPayload(async()=>({status:'OK',events:[send(1,1)],hasMore:true,cursor:0}),model,pair),/分页/);
  const signal=new AbortController();
  await assert.rejects(multiHistoryPayload(async()=>{signal.abort();return {status:'OK',events:[]};},model,pair,signal.signal),
    {name:'AbortError'});
  await assert.rejects(multiHistoryPayload(unexpected,model,pair,signal.signal),{name:'AbortError'});
});
