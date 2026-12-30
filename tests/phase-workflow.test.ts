import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSpecificationFromSimpleDraft } from '../packages/vtsuite-testing/src/draft-upsert.js';
import { movePhase } from '../packages/vtsuite-testing-ui/src/phase-outline.js';
import { applyPhaseRuleBinding, createTestPhase, describePhaseBoundary, describePhaseRuleBinding } from '../packages/vtsuite-core/src/testing/phases.js';
import { describeWorkflow } from '../packages/vtsuite-core/src/testing/workflow-text.js';
import { buildPhaseMonitoringTemplate, duplicatePhaseSubtree, insertTemplateIntoSpecification, readPhaseBindings, type Step, type TestPhase } from '../packages/vtsuite-core/src/testing/step.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TestingService } from '../packages/vtsuite-testing/src/service.js';
import { readReportRun } from '../packages/vtsuite-testing-ui/src/report-run.js';
import type { Call, Specification } from '../packages/vtsuite-testing-ui/src/model.js';

const example = {
  name:'多阶段检查', initialSetup:{description:'准备基准',steps:[{name:'初始化'}]},
  globalMonitors:[{name:'无复位',telemetry:'reset',op:'==',value:0}],
  phases:[{name:'待机',phaseId:'a',enter:{criteria:{telemetry:'mode',op:'==',value:1},holdSeconds:.2,withinSeconds:5},
    steps:[{name:'确认电压',anchor:'PHASE_ENTERED' as const,delaySeconds:1,expect:{telemetry:'v',op:'>=',value:20}}],
    monitors:[{ruleId:'local',name:'限时检查',telemetry:'v',op:'>',value:20,durationSeconds:10},
      {ruleId:'cross',name:'持续检查',telemetry:'v',op:'<',value:30,untilPhase:'b'}]},
    {name:'检查',phaseId:'b',subphases:[{name:'启动',steps:[{name:'第二项'}]}]}],
};
test('initial setup, local time, cross-phase scope and readable draft share one model',()=>{
  const spec=buildSpecificationFromSimpleDraft('m',example) as Specification;
  const p=spec.phases!;
  assert.deepEqual(p.map(r=>r.name),['初始设置','待机','检查','启动']);
  assert.equal(p[3].parent_phase_id,'b');
  assert.equal(p[1].enter?.atoms?.[0].op,'equal');
  assert.equal(p[1].enter?.stable_for_ms,200);
  assert.equal(spec.steps[1].dispatch?.anchor,'ANCHOR_PHASE');
  assert.equal(spec.steps[1].expectation?.atoms[0].op,'greater_equal');
  const bindings=readPhaseBindings(spec.monitoring_snapshot);
  assert.equal(bindings.local.duration_ms,10000);
  assert.equal(bindings.cross.until_phase_id,'b');
  const summary=describeWorkflow(spec);
  for(const term of ['初始设置','待机','持续 10 秒','直到「检查」结束','本阶段进入','结束条件']) assert.ok(summary.includes(term),summary);
  assert.doesNotMatch(summary,/请核对判读方式/);
  assert.throws(()=>buildSpecificationFromSimpleDraft('m',{...example,phases:[example.phases[0],example.phases[0]]}),/phaseId/);
  assert.throws(()=>buildSpecificationFromSimpleDraft('m',{...example,phases:[...example.phases].reverse()}),/后续阶段/);
  assert.throws(()=>buildSpecificationFromSimpleDraft('m',{name:'x',monitors:[{name:'m',op:'bad',telemetry:'A'}]}),/运算符/);
});
test('a phase rule keeps its telemetry end criteria when the start delay changes',()=>{
  const binding=readPhaseBindings({phaseBindings:{watch:{phase_id:'a',end_mode:'CONDITION',start_delay_ms:500}}}).watch;
  const end={type:'CONDITION',logic:'OR',criteria:[{telemetry_id:'mode',op:'equal',value:2}]};
  const rule={judgement_interval:{start:{type:'CONDITION',entry_window_ms:5000},end,requirement:'REACH'}};
  const updated=applyPhaseRuleBinding(applyPhaseRuleBinding(rule,binding),{...binding,start_delay_ms:750});
  assert.deepEqual(updated.timing,{start_delay_ms:750});
  assert.deepEqual(updated.judgement_interval,{
    start:{type:'IMMEDIATE',entry_window_ms:0,logic:'AND',criteria:[]},end,requirement:'REACH'
  });
  assert.match(describePhaseRuleBinding(binding,[]),/结束条件满足或本阶段结束/);
});
test('phase copies and templates re-key the subtree; templates never carry commands',()=>{
  const spec=buildSpecificationFromSimpleDraft('m',example) as Specification;
  const copy=duplicatePhaseSubtree(spec,'b')!;
  assert.equal(copy.specification.steps.length,4);
  assert.equal(copy.specification.phases![5].parent_phase_id,copy.newPhaseId);
  assert.notEqual(copy.specification.steps.at(-1)?.step_id,spec.steps.at(-1)?.step_id);
  const tpl=buildPhaseMonitoringTemplate(spec,{name:'模板'});
  const inserted=insertTemplateIntoSpecification({steps:[] as Step[],phases:[] as TestPhase[],monitoring_snapshot:{}},tpl);
  assert.equal(inserted.specification.steps.length,0);
  assert.equal(inserted.insertedRuleIds.length,3);
  const binding=Object.values(readPhaseBindings(inserted.specification.monitoring_snapshot)).find(b=>b.end_mode==='UNTIL_PHASE_END')!;
  assert.equal(binding.until_phase_id,inserted.insertedPhaseIds[1]);
  assert.equal(binding.phase_id,inserted.insertedPhaseIds[0]);
  assert.notEqual(binding.phase_id,'a');
});
test('DSH session can preview without writing, save and read back a staged draft and its model templates',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'vt-phase-'));
  const signal=new AbortController().signal;
  const library=createServices({catalogPath:path.join(root,'catalog.json')});
  const model=await library.catalog.create({name:'合成试验'},signal);
  const dir=path.join(root,'model'); await mkdir(dir);
  await library.catalog.change(signal,c=>{c.models.find(m=>m.id===model.id)!.rootPath=dir});
  await library.catalog.bindSession(model.id,'synthetic-session',signal);
  const runtime=new RuntimeManager({executable:process.env.VTSUITE_TEST_RUNTIME??path.resolve('packages/vtsuite-all/runtime/vtsuite-runtime.exe'),stateDirectory:path.join(root,'runtime'),tcEnabled:false,tmEnabled:false});
  const service=new TestingService(runtime,library);
  t.after(async()=>{await service.dispose();await runtime.stop();await rm(root,{recursive:true,force:true})});
  const agent=(op:string,args:Record<string,unknown>)=>service.forAgent('test.'+op,args,'synthetic-session',signal) as Promise<Record<string,any>>;
  const draft={name:'零发送流程',initialSetup:{steps:[{name:'准备'}]},phases:[{phaseId:'a',name:'待机',steps:[{name:'检查'}]}]};
  const preview=await agent('draft.preview',{draft});
  assert.match(preview.workflow,/待机/);assert.equal(runtime.status().state,'STOPPED');
  const saved=await agent('draft.upsert',{draft});
  assert.equal(saved.status,'OK');assert.deepEqual(saved.preflight.errors,[]);
  const fetched=await agent('spec.get',{specificationId:saved.specification.specification_id});
  assert.equal(fetched.workflow,preview.workflow);
  const reordered=movePhase(saved.specification,saved.specification.phases[0].phase_id,1);
  const {specification}=await service.forModel(model.id,'test.spec.saveDraft',
    {specification:reordered,expectedRevision:saved.specification.revision},signal) as {specification:Specification};
  assert.equal(specification.phases?.[1].name,'初始设置');
  const {preflight}=await service.forModel(model.id,'test.spec.preflight',
    {specificationId:specification.specification_id},signal) as {preflight:{errors:unknown[]}};
  assert.deepEqual(preflight.errors,[]);
  const template=buildPhaseMonitoringTemplate(preview.specification,{name:'待机模板'});
  await service.forModel(model.id,'test.phaseTemplate.save',{template},signal);
  const list=await agent('phaseTemplate.list',{});
  assert.equal(list.templates.length,1);
  const imported=await agent('draft.preview',{draft:{name:'新细则',templateIds:[list.templates[0].templateId]}});
  assert.equal(imported.specification.phases[0].name,'待机');
  await assert.rejects(agent('execute.start',{}),/不对 Agent 开放/);
});
test('archived report includes stage boundaries and condition signals on a common time axis',async()=>{
  const shape=(id:string)=>({kind:'STRUCTURED',telemetry_ref:id,op:'equal',value:1});
  const row={summary:{modelId:'m',runId:'r',status:'PASS'},run:{phases:[{phase_id:'p',status:'COMPLETED',durationMs:750}]},
    phasePlan:[{phase_id:'p',name:'自检',enter:{mode:'CONDITION',atoms:[shape('mode')]},exit:{mode:'CONDITION',atoms:[shape('done')]}}],
    evidenceSha256:'synthetic',stepTotal:1,abnormalTotal:0,monitorEventTotal:0,abnormalities:[],monitorEvents:[],
    steps:[{stepId:'s',name:'检查',stepPlan:{phase_id:'p'},status:'PASS',expectation:{atoms:[shape('current')]}}]};
  const report=await readReportRun((async()=>row) as Call,'m','r');
  assert.equal(report.phases?.[0].durationMs,750);
  assert.equal(report.items[0].phaseName,'自检');
  assert.deepEqual(report.items[0].variables.map(v=>v.telemetryId),['current','mode','done']);
});

test('workflow reading distinguishes priority constraints from sequential actions without rewriting a legacy draft',()=>{
  const draft=buildSpecificationFromSimpleDraft('m',{
    name:'无阶段检查',steps:[{name:'记录基准'},{name:'信号稳定',expect:{telemetry:'A',op:'==',value:2},timeoutSeconds:3}],
    monitors:[{name:'电流上限',telemetry:'I',op:'<=',value:4.2}],
    endStrategy:{mode:'FIXED_DURATION',durationSeconds:1},
  });
  const before=structuredClone(draft);
  const text=describeWorkflow(draft);
  assert.ok(text.indexOf('重点判读')<text.indexOf('执行步骤'));
  assert.ok(text.includes('I不得超过 4.2') && text.includes('继续监视 1 秒'));
  assert.equal(text.match(/电流上限/g)?.length,1);
  assert.doesNotMatch(text,/未命名阶段|下一阶段进入|初始化步骤/);
  assert.deepEqual(draft,before);
});

test('workflow reading prioritizes stage windows, names the end phase, and describes the actual transition',()=>{
  const text=describeWorkflow(buildSpecificationFromSimpleDraft('m',example));
  assert.match(text,/从「待机」开始，直到「检查」结束/);
  assert.match(text,/持续 10 秒/);
  assert.match(text,/mode = 1 连续满足 0.2 秒/);
  assert.ok(text.indexOf('重点判读')<text.indexOf('初始设置\n'));
  assert.equal(text.match(/持续检查：/g)?.length,1);
});

test('legacy setup retains its boundaries and accepts ordinary editing, nesting, copying and reordering',()=>{
  const spec=buildSpecificationFromSimpleDraft('m',example) as Specification;
  const setup=spec.phases![0];
  const moved=movePhase(spec,setup.phase_id,1);
  assert.deepEqual(moved.phases!.map(p=>p.name),['待机','初始设置','检查','启动']);
  assert.equal(moved.steps[1].phase_id,setup.phase_id);
  assert.deepEqual(moved.phases![1].exit,setup.exit);
  assert.equal(describePhaseBoundary({mode:'DURATION',duration_ms:2500},'exit',true),'持续 2.5s');
  const nested=createTestPhase(spec.phases!,{parentPhaseId:setup.phase_id});
  assert.equal(nested.phases[1].parent_phase_id,setup.phase_id);
  const copy=duplicatePhaseSubtree({...spec,phases:nested.phases},setup.phase_id)!;
  assert.equal(copy.specification.phases[2].kind,'PHASE');
  assert.equal(copy.specification.phases[3].parent_phase_id,copy.newPhaseId);
  assert.equal(copy.specification.steps[1].phase_id,copy.newPhaseId);
});
