import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as drain } from 'node:timers/promises';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { monitorReports } from '../packages/vtsuite-monitoring/src/report-items.js';
import { WindowBridgeHost } from '../packages/vtsuite-library-ui/src/window-bridge-host.js';
import { createWindowBridge } from '../packages/vtsuite-library-ui/src/window-bridge-client.js';
import type { VTSuiteWorkbench } from '../packages/vtsuite-library-ui/src/workbench.js';
import type { ReportPolicy } from '../packages/vtsuite-core/src/report/report-types.js';

test('saving and controlling a monitor retain their busy label until the nested refresh completes', async () => {
  let fail = false;
  const controller = new MonitorController(async op => {
    if (fail && op === 'list') throw Error('read failed');
    if (op === 'save') return {status:'OK',profile:{profile_id:'p'}};
    return {status:'OK',profiles:[{profile_id:'p'}],templates:[],folders:[]};
  });
  controller.selectModel('m');
  await drain();
  controller.open();
  const busy:string[] = [];
  controller.subscribe(()=>{
    const label = controller.getSnapshot().busy;
    if (busy.at(-1) !== label) busy.push(label);
  });
  await controller.save();
  await controller.control('stop');
  fail = true;
  await controller.save();
  assert.equal(controller.getSnapshot().error,'read failed');
  assert.deepEqual(busy,['保存准则','','更新监视状态','','保存准则','']);
  await controller.refresh();
  assert.deepEqual(busy.slice(-2),['读取监视准则','']);
});

function fixture(monitor:string, testing:string) {
  const host = new WindowBridgeHost();
  const state = {backendInstanceId:'host',modelRevision:1,activeModelId:'m',disposed:false,
    windows:[monitor,testing].filter(id=>id!=='main').map(windowId=>({
      modelId:'m',pluginId:'vtsuite-'+windowId,windowId,ready:true,
    }))};
  const manager = {getSharedState:()=>state,isOwner:(_panel:string,id:string,_backend:string,client:string)=>client===id+'-client'};
  let policy:ReportPolicy = 'manual';
  const actions:string[] = [], calls:unknown[][] = [], notices:string[] = [];
  const client = (windowId:string) => {
    const windowContext = () => ({windowId,clientId:windowId+'-client',
      backendInstanceId:state.backendInstanceId,modelRevision:state.modelRevision});
    const detachedWindow = (panel:string)=>state.windows.find(w=>w.pluginId.replace(/-run$/,'')===panel);
    const workbench = {library:{
      getSnapshot:()=>({selectedId:state.activeModelId}), windowContext, detachedWindow,
      isPanelOwner:(panel:string)=>(detachedWindow(panel)?.windowId??'main')===windowId,
      windowNotify:(s:string)=>notices.push(s),
      call:async (_op:string,args:Record<string,unknown>)=>{
        if (args.kind!=='poll') actions.push(String(args.kind));
        const result=host.handle(args,manager);
        assert.equal(result.status,'OK');
        return result;
      },
    }} as unknown as VTSuiteWorkbench;
    const bridge = createWindowBridge(workbench,s=>notices.push(s));
    workbench.links = bridge.links;
    return {workbench,poll:bridge.poll};
  };
  const origin = client(monitor), target = monitor===testing ? origin : client(testing);
  target.workbench.report = {policy:()=>policy,open(){},setPolicy:p=>{policy=p;}};
  target.workbench.monitoringReport = async (...args)=>{ calls.push(args); };
  const observer = monitorReports(origin.workbench,()=>state.activeModelId);
  const finish = (sessionId:string) => {
    for (const status of ['RUNNING','STOPPED','STOPPED'])
      observer.observe('m',{state:status,profileId:'p',sessionId});
  };
  const cycle = async () => {
    // Baseline, new owner policy, then delivery and acknowledgement, all via normal polls.
    for (let i=0;i<3;i++) {
      await target.poll(); await drain(); await origin.poll(); await drain();
    }
  };
  return {cycle,finish,origin,target,state,actions,calls,notices};
}

for (const monitor of ['main','monitoring']) for (const testing of ['main','testing-run']) {
  test('report preference belongs to the testing owner, '+monitor+' to '+testing, async()=>{
    const f=fixture(monitor,testing);
    for (const policy of ['manual','preview'] as const) {
      f.target.workbench.report!.setPolicy(policy);
      f.finish(policy);
      await f.cycle();
      assert.deepEqual(f.actions,[]);
      assert.deepEqual(f.calls,[]);
      assert.deepEqual(f.notices,[]);
    }
    f.target.workbench.report!.setPolicy('auto');
    f.finish('on');
    await f.cycle();
    assert.deepEqual(f.calls,[['m','p','on',true]]);
    f.target.workbench.report!.setPolicy('manual');
    f.actions.length=0;
    f.finish('off');
    await f.origin.poll();
    await f.cycle();
    assert.deepEqual(f.actions,[]);
    const manual=f.origin.workbench.links!.monitoringReport!('m','p','requested',false);
    await f.cycle(); await manual;
    assert.deepEqual(f.calls.at(-1),['m','p','requested',false]);
  });
}

test('pending monitor completion does not cross a model revision or a disconnected owner', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture('monitoring','testing-run');
  f.target.workbench.report!.setPolicy('auto');
  await f.cycle();
  f.finish('old-model');
  f.state.modelRevision++;
  await f.cycle();
  f.finish('paused');
  await f.origin.poll();
  t.mock.timers.tick(6000);
  await f.cycle();
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.actions,[]);
  assert.deepEqual(f.notices,[]);
});

test('an unseen auto sample queued before switching to manual never opens a remote report', async()=>{
  const f=fixture('monitoring','testing-run');
  f.target.workbench.report!.setPolicy('auto');
  await f.target.poll(); // The host has an older sample this monitor has never seen.
  f.target.workbench.report!.setPolicy('manual');
  f.finish('switched');
  await f.origin.poll();
  await drain();
  await f.cycle();
  assert.deepEqual(f.actions,[]);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.notices,[]);
});
