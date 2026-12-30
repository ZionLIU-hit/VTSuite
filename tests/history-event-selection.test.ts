import test from 'node:test';
import assert from 'node:assert/strict';
import { HistoryController, liveHistoryVariable } from '../packages/vtsuite-history/src/controller.js';
import { historySelection } from '../packages/vtsuite-history/src/event-selection.js';
import { multiHistoryPayload } from '../packages/vtsuite-events/src/multi-history.js';
import type {VTSuiteEvent} from '../packages/vtsuite-events/src/types.js';
import { eventHistoryPayload } from '../packages/vtsuite-events/src/event-history.js';
import { stepHistory } from '../packages/vtsuite-testing-ui/src/run-history.js';
import type { HistoryCall } from '../packages/vtsuite-history/src/remote.js';

const at = '2026-12-24T10:00:00.100Z';
const time = BigInt(Date.parse(at))*1000000n;
const context = {recordingId:'R', databasePath:'D:/Data/R.sqlite'};
const criteria = ['P','Q','P'].map(packetId => ({telemetry_id:'A', reference:'S/'+packetId+'/A',
  telemetryName:packetId+'电压', actual:0, criterion:{value:5}}));
const payload = eventHistoryPayload({eventId:'E', seq:1, modelId:'M', source:'testing', severity:'warning',
  timestampUtc:'2026-12-24T10:04:00Z', type:'tm.verdict.step_failed', status:'STEP_FAILED', summary:'电压',
  details:{rule_name:'供电', observed_at_utc:at, recordingContext:context, evidence:{criteria}}})!;
function setup(ids=['X','R'], override?:HistoryCall) {
  const opened:Record<string,any>[] = [];
  const closed:unknown[] = [];
  const controller=new HistoryController(async (operation,args,signal) => {
    assert.equal(args.modelId,'M');
    if (operation==='sources.list') return {status:'OK',directory:'D:/Data',
      sources:ids.map(id=>({id,databasePath:'D:\\Data\\'+id+'.sqlite'}))};
    if (operation==='variables.list') return {status:'OK', variables:['P','Q'].map(packetId=>({
      id:packetId+'-A',telemetryId:'A',recordingId:args.recordingId,packetId,referenceSourceId:'S',name:packetId+'电压'}))};
    if (operation==='query.open') {
      opened.push(args);
      return override ? override(operation,args,signal) : {status:'OK',queryId:'Q'+opened.length};
    }
    if (operation==='query.close') {closed.push(args.queryId); return {status:'OK'};}
    throw new Error('unexpected '+operation);
  },'M');
  return {controller,opened,closed};
}

test('event → plot resolves both packet identities, exact observed time, original recording and fills left draft conditions',async()=>{
  const {controller,opened}=setup();
  controller.appendPending([liveHistoryVariable({id:'other'})]);
  controller.patch({selectedVariables:[liveHistoryVariable({id:'draft'})],selectedSourceIds:['X']});
  const before=controller.getSnapshot();
  await controller.fromEvent(payload);
  const state=controller.getSnapshot();
  assert.equal(state.eventLink,undefined);
  assert.equal(state.activeTabId,'Q1');
  assert.equal(state.tabs[0].view,'plot');
  assert.deepEqual(state.tabs[0].eventMarkers,[String(time)]);
  assert.deepEqual(opened[0].sourceIds,['R']);
  assert.equal(opened[0].useRecordingProtocol,true);
  assert.deepEqual(opened[0].variableIds,['P-A','Q-A']);
  assert.equal(opened[0].fromNs,String(time-5000000000n));
  assert.equal(opened[0].toNs,String(time+5000000001n));
  assert.equal(state.pendingVariables,before.pendingVariables);
  assert.deepEqual(state.selectedSourceIds,['R']);
  assert.deepEqual(state.selectedVariables.map(v=>v.id),['P-A','Q-A']);
  assert.equal(state.exactFromNs,String(time-5000000000n));
  assert.equal(state.exactToNs,String(time+5000000001n));
  await controller.fromEvent({...payload,recordingContext:{databasePath:'d:/DATA/r.sqlite'}});
  assert.equal(controller.getSnapshot().tabs.length,2);
});

test('clearing selected variables does not break open tabs, and activating a tab restores its time range and variables without drift',async()=>{
  const {controller,opened}=setup();
  controller.patch({
    selectedSourceIds:['R'],
    selectedVariables:[{id:'P-A',telemetryId:'A',name:'P电压',sourceId:'R',recordingId:'R'}],
    queryFrom:'2026-12-24T18:00:00',
    queryTo:'2026-12-24T18:00:10',
    exactFromNs:undefined,
    exactToNs:undefined,
  });
  await controller.openQuery('plot');
  const firstTab=controller.getSnapshot().tabs[0];
  const savedFrom=controller.getSnapshot().queryFrom;
  const savedTo=controller.getSnapshot().queryTo;
  assert.equal(opened[0].sourceIds[0],'R');
  controller.clearVariables();
  assert.equal(controller.getSnapshot().selectedVariables.length,0);
  assert.equal(firstTab.queryVariables?.length,1);
  controller.patch({queryFrom:'2026-12-24T00:00:00',queryTo:'2026-12-24T00:00:05'});
  controller.activateTab(firstTab.queryId);
  const restored=controller.getSnapshot();
  assert.equal(restored.selectedVariables.length,1);
  assert.equal(restored.selectedVariables[0].id,'P-A');
  assert.equal(restored.queryFrom,savedFrom);
  assert.equal(restored.queryTo,savedTo);
  assert.deepEqual(restored.selectedSourceIds,['R']);
});

test('event → plot fills time range and fallback variables even when recording lookup fails',async()=>{
  const missing=setup(['X']);
  await missing.controller.fromEvent(payload);
  const state=missing.controller.getSnapshot();
  assert.match(state.eventLink!.issue!,/未找到/);
  assert.equal(state.exactFromNs,String(time-5000000000n));
  assert.equal(state.exactToNs,String(time+5000000001n));
  assert.ok(state.selectedVariables.length>=2);
  assert.deepEqual(state.selectedVariables.map(v=>v.name),['P电压','Q电压']);
});

test('step → plot keeps the exact start and inclusive end plus archived variable IDs',async()=>{
  const {controller,opened}=setup();
  const data=stepHistory({runId:'run',mode:'EXECUTE',status:'PASS',steps:[],abnormals:[],recordingContext:context},
    {stepId:'s',name:'供电',status:'PASS',startedAtUtc:at,finishedAtUtc:'2026-12-24T10:01:00.100Z',diagnostics:criteria});
  await controller.fromEvent(data!);
  const state=controller.getSnapshot();
  assert.deepEqual(state.tabs[0].eventMarkers,[String(time),String(time+60000000000n)]);
  assert.equal(state.exactFromNs,opened[0].fromNs);
  assert.deepEqual(state.selectedVariables.map(v=>v.id),['P-A','Q-A']);
  assert.deepEqual(opened[0].variableIds,['P-A','Q-A']);
  assert.equal(opened[0].fromNs,String(time));
  assert.equal(opened[0].toNs,String(time+60000000000n+1n));
});

test('legacy overlapping sources require a choice, missing ID cannot silently use the only other recording',async()=>{
  const {controller,opened}=setup();
  await controller.fromEvent({...payload,recordingContext:undefined});
  assert.match(controller.getSnapshot().eventLink!.issue!,/多个录制/);
  assert.equal(opened.length,0);
  await controller.openEvent(controller.getSnapshot().eventLink!.selection,'R');
  assert.equal(opened.length,1);
  const missing=setup(['X']);
  await missing.controller.fromEvent(payload);
  assert.match(missing.controller.getSnapshot().eventLink!.issue!,/未找到/);
  assert.equal(missing.opened.length,0);
  await missing.controller.fromEvent({...payload,recordingContext:undefined});
  assert.equal(missing.opened.length,1);
});

test('time-only records set the exact interval and matching source without running a query',async()=>{
  const {controller,opened}=setup();
  await controller.fromEvent({...payload,timeOnly:true});
  const state=controller.getSnapshot();
  assert.deepEqual(state.selectedSourceIds,['R']);
  assert.equal(state.exactFromNs,String(time-5000000000n));
  assert.equal(state.exactToNs,String(time+5000000001n));
  assert.deepEqual(state.selectedVariables,[]);
  assert.equal(opened.length,0);
});

test('bad range, other model, ambiguous variables and partial resolution cannot silently open a plot',async()=>{
  const {controller,opened}=setup();
  await controller.fromEvent({...payload,modelId:'other'});
  assert.match(controller.getSnapshot().error,/型号/);
  assert.throws(()=>historySelection({}),/时间/);
  await controller.fromEvent({...payload,evidence:{telemetry_id:'A'}});
  assert.match(controller.getSnapshot().eventLink!.issue!,/多个匹配/);
  await controller.fromEvent({...payload,evidence:[{telemetryId:'A',packetId:'P'},{telemetryId:'bad'}]});
  assert.match(controller.getSnapshot().eventLink!.issue!,/bad/);
  assert.equal(opened.length,0);
});

test('late responses close their query handle in the old model and never take focus',async()=>{
  let done!:()=>void;
  const {controller,closed}=setup(['R'],()=>new Promise(resolve=>{done=()=>resolve({status:'OK',queryId:'late'});}));
  const opening=controller.fromEvent(payload);
  await new Promise(r=>setImmediate(r));
  controller.selectModel('N');
  done();
  await opening;
  assert.deepEqual(closed,['late']);
  assert.deepEqual(controller.getSnapshot().tabs,[]);
});

async function interval() {
  const events:VTSuiteEvent[] = ['开始','中间','结束'].map((name,i)=>({
    modelId:'M',eventId:name,seq:i+1,status:'LOCAL_UDP_WRITTEN',type:'tc.send.udpWritten',
    timestampUtc:at,source:'tc',severity:'info',summary:name,details:{
      commandName:name,recordingContext:context,sentAtNs:String(time+BigInt(i)*3000000000n+13n)}
  }));
  return multiHistoryPayload(async()=>({status:'OK',events}),'M',[events[2],events[0]]);
}

test('selected sends → choose variables → plot preserves both endpoints and intervening commands after window transfer',async()=>{
  const {controller,opened}=setup();
  const event=await interval();
  await controller.fromEvent(event);
  assert.equal(opened.length,0);
  const draft=controller.getSnapshot();
  assert.equal(draft.exactFromNs,String(time+13n));
  assert.equal(draft.exactToNs,String(time+6000000014n));
  assert.equal(draft.commandDraft?.markers.length,3);
  const other=setup();
  other.controller.restoreWindow(controller.windowSnapshot());
  await new Promise(r=>setImmediate(r));
  const target=other.controller;
  target.toggleVariable(target.getSnapshot().variables[0]);
  await target.openQuery('plot');
  assert.equal(other.opened[0].fromNs,event.beforeNs);
  assert.equal(other.opened[0].toNs,event.afterNs);
  assert.equal(other.opened[0].useRecordingProtocol,true);
  const tab=target.getSnapshot().tabs[0];
  assert.deepEqual(tab.commandMarkers,event.commandMarkers);
  assert.deepEqual(tab.commandMarkers?.map(m=>m.name),['开始','中间','结束']);
  target.patch({exactFromNs:undefined});
  assert.equal(target.getSnapshot().commandDraft,undefined);
  await target.openQuery('plot');
  assert.equal(target.getSnapshot().tabs[1].commandMarkers,undefined);
  assert.equal(tab.commandMarkers?.length,3);
  target.applyEventTab(tab);
  assert.deepEqual(target.getSnapshot().commandDraft?.markers,event.commandMarkers);
  await target.setSelectedSources(['X']);
  assert.equal(target.getSnapshot().commandDraft,undefined);
});

test('reuses compatible telemetry for a multi-send interval, never adds unrelated draft to a mixed selection',async()=>{
  const {controller,opened}=setup();
  await controller.setSelectedSources(['R']);
  controller.toggleVariable(controller.getSnapshot().variables[1]);
  const event=await interval();
  await controller.fromEvent(event);
  assert.deepEqual(opened[0].variableIds,['Q-A']);
  assert.deepEqual(controller.getSnapshot().tabs[0].commandMarkers,event.commandMarkers);
  await controller.fromEvent({...event,timeOnly:false,evidence:{criteria:[{telemetryId:'A',packetId:'P'}]}});
  assert.deepEqual(opened[1].variableIds,['P-A']);
  assert.deepEqual(controller.getSnapshot().tabs[1].commandMarkers,event.commandMarkers);
  assert.equal(controller.getSnapshot().tabs[1].eventMarkers,undefined);
  await controller.fromEvent({...payload,timeOnly:true});
  assert.equal(opened.length,2);
  assert.equal(controller.getSnapshot().commandDraft,undefined);
});

test('ambiguous recording does not apply the send interval to another open query',async()=>{
  const {controller,opened}=setup();
  const event={...await interval(),recordingContext:undefined};
  await controller.fromEvent(event);
  const link=controller.getSnapshot().eventLink!;
  assert.match(link.issue!,/多个录制/);
  assert.equal(controller.getSnapshot().exactFromNs,undefined);
  await controller.openQuery('plot');
  assert.equal(opened.length,0);
  await controller.openEvent(link.selection,'R');
  assert.equal(controller.getSnapshot().commandDraft?.markers.length,3);
  controller.dismissEvent();
  assert.equal(controller.getSnapshot().commandDraft,undefined);
});

test('a stale telemetry choice can be replaced without losing command times',async()=>{
  const {controller,opened}=setup();
  controller.patch({selectedVariables:[liveHistoryVariable({id:'removed'})]});
  await controller.fromEvent(await interval());
  const link=controller.getSnapshot().eventLink!;
  assert.match(link.issue!,/removed/);
  assert.equal(opened.length,0);
  await controller.openEvent(link.selection,undefined,true);
  assert.deepEqual(controller.getSnapshot().selectedVariables,[]);
  controller.toggleVariable(controller.getSnapshot().variables[0]);
  await controller.openQuery('plot');
  assert.equal(controller.getSnapshot().tabs[0].commandMarkers?.length,3);
});
