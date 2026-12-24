import test from 'node:test';
import assert from 'node:assert/strict';
import { HistoryController, liveHistoryVariable } from '../packages/vtsuite-history/src/controller.js';
import { historySelection } from '../packages/vtsuite-history/src/event-selection.js';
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

test('event → plot resolves both packet identities, exact observed time, original recording and leaves existing draft intact',async()=>{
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
  assert.equal(state.selectedVariables,before.selectedVariables);
  assert.equal(state.selectedSourceIds,before.selectedSourceIds);
  assert.equal(state.queryFrom,before.queryFrom);
  await controller.fromEvent({...payload,recordingContext:{databasePath:'d:/DATA/r.sqlite'}});
  assert.equal(controller.getSnapshot().tabs.length,2);
});

test('step → plot keeps the full padded interval and archived variable IDs',async()=>{
  const {controller,opened}=setup();
  const data=stepHistory({runId:'run',mode:'EXECUTE',status:'PASS',steps:[],abnormals:[],recordingContext:context},
    {stepId:'s',name:'供电',status:'PASS',startedAtUtc:at,finishedAtUtc:'2026-12-24T10:01:00.100Z',diagnostics:criteria});
  await controller.fromEvent(data!);
  const state=controller.getSnapshot();
  assert.deepEqual(state.tabs[0].eventMarkers,[String(time),String(time+60000000000n)]);
  assert.equal(state.exactFromNs,opened[0].fromNs);
  assert.deepEqual(state.selectedVariables.map(v=>v.id),['P-A','Q-A']);
  assert.deepEqual(opened[0].variableIds,['P-A','Q-A']);
  assert.equal(opened[0].fromNs,String(time-5000000000n));
  assert.equal(opened[0].toNs,String(time+65000000000n));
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
