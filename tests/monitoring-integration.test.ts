import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdir,readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {createServices} from '../packages/vtsuite-library/src/tools/index.js';
import {RuntimeManager} from '../packages/vtsuite-runtime-host/src/manager.js';
import {TelemetryService} from '../packages/vtsuite-telemetry/src/service.js';
import {EventsService} from '../packages/vtsuite-events/src/index.js';
import {newProfile,newRule,changeMode,independent,normalizeCriterion,newCriterion} from '../packages/vtsuite-monitoring/src/model.js';
import {resourceId} from '../packages/vtsuite-library/src/search/resources.js';
import {MonitorController} from '../packages/vtsuite-monitoring/src/controller.js';
async function fixture(){
 const directory=path.resolve('.local/tests/monitoring',randomUUID());await mkdir(directory,{recursive:true});const signal=new AbortController().signal,library=createServices({catalogPath:path.join(directory,'catalog.json')});
 const model=await library.catalog.create({name:'监视集成验收'},signal);await library.catalog.change(signal,c=>{c.models.find(m=>m.id===model.id)!.rootPath=directory;});
 const source=await library.catalog.register({modelId:model.id,path:directory,resourceKind:'tm_protocol',category:'试验数据'},signal);
 const manager=new RuntimeManager({executable:path.resolve(process.env.VTSUITE_TEST_RUNTIME??'packages/vtsuite-all/runtime/vtsuite-runtime.exe'),stateDirectory:path.join(directory,'state')});const tm=new TelemetryService(manager,library),events=new EventsService(manager,library);await tm.initialize();
 const call=(op:string,args:Record<string,unknown>={})=>tm.forModel('tm.'+op,{modelId:model.id,...args},signal);
 const p=newProfile(),r=changeMode(newRule({id:'A',name:'电压',dataType:'UInt8'}),'HOLD');r.judgement_interval.start.entry_window_ms=0;r.judgement_interval.end.type='SESSION_END';r.assertion.criteria[0].value=10;r.assertion.criteria[0].target_configured=true;p.groups[0].rules.push(r);
 await call('protocol.create',{protocol:{schemaVersion:'2.0',protocolName:'集成协议',protocolId:'monitor',telemetry:[{id:'A',name:'电压',dataType:'UInt8',streamPosition:0,declaredLength:1}]},saveTo:{sourceId:source.id,relativePath:'tm.json'},activate:true});
 return {directory,model,source,p,tm,manager,call,event:(op:string,args:Record<string,unknown>={})=>events.forModel(op,{modelId:model.id,...args},signal),async dispose(){await tm.dispose();await manager.stop();}};
}
test('monitoring publishes persistent public events while multiple profiles run without a client',async()=>{
 const f=await fixture();try{
  await f.call('monitor.save',{profile:f.p});const second=independent(f.p);second.name='第二准则';await f.call('monitor.save',{profile:second});
  for(const p of [f.p,second])assert.equal((await f.call('monitor.start',{profileId:p.profile_id})).status,'OK');
  await f.call('decode',{hex:'05',apply:true});
  const results=await Promise.all([f.p,second].map(p=>f.call('monitor.status',{profileId:p.profile_id})));assert.ok(results.every(r=>r.runtime.rules[0].activeAlarm));
  const alarmEvents=await f.event('query',{category:'verdict',limit:100}) as any;assert.equal(alarmEvents.events.filter((e:any)=>e.type==='tm.verdict.alarm_started').length,2);
  await f.event('clear');assert.equal(((await f.event('query',{category:'verdict'})) as any).events.length,0);
  await f.call('decode',{hex:'14',apply:true});const after=await f.event('subscribe',{category:'verdict',after:0}) as any;assert.ok(after.events.some((e:any)=>e.type==='tm.verdict.alarm_recovered'));assert.ok(after.events.every((e:any)=>e.seq>after.displayBoundary));
  const exported=await f.event('export',{category:'verdict',destination:{sourceId:f.source.id,relativePath:''},fileName:'events.jsonl'}) as any;assert.equal(exported.status,'OK');const lines=(await readFile(exported.path,'utf8')).trim().split('\n').map(line=>JSON.parse(line));assert.equal(lines.filter(e=>e.type==='tm.verdict.alarm_started').length,2,'clearing display must not erase exported history');
  await f.call('monitor.stopAll');
 }finally{await f.dispose();}
});
test('monitor editor saves canonical profiles and template instances preserve criteria independently',async()=>{
 const f=await fixture();try{const saved=await f.call('monitor.save',{profile:f.p});await f.call('monitor.template.save',{template:{templateId:'voltage',name:'电压',folder:'电源',profile:saved.profile}});const instance=await f.call('monitor.template.instantiate',{templateId:'voltage',name:'模板实例'});assert.notEqual(instance.profile.profile_id,f.p.profile_id);assert.notEqual(instance.profile.groups[0].rules[0].rule_id,f.p.groups[0].rules[0].rule_id);assert.equal(instance.profile.groups[0].rules[0].assertion.criteria[0].value,10);await f.call('monitor.save',{profile:instance.profile});assert.equal((await f.call('monitor.list')).profiles.length,2);const unfinished=newProfile();unfinished.groups[0].rules.push(newRule({id:'A',name:'待设置'}));const composed=await f.call('monitor.template.compose',{profile:unfinished,templateIds:['voltage']});assert.equal(composed.profile.groups[0].rules[0].assertion.criteria[0].target_configured,false);assert.ok(composed.profile.groups.length>1);await f.call('monitor.template.export',{templateId:'voltage',saveTo:{sourceId:f.source.id,relativePath:'voltage-template.json'}});const imported=await f.call('monitor.template.import',{resourceId:resourceId(f.source.id,'voltage-template.json')});assert.equal(imported.template.name,'电压');await f.call('monitor.template.update',{templateId:'voltage',profile:instance.profile});await f.call('monitor.start',{profileId:f.p.profile_id});await assert.rejects(f.call('monitor.save',{profile:saved.profile}),(error:any)=>error.code==='MONITOR_RUNNING');await f.call('monitor.stopAll');}finally{await f.dispose();}
});
test('quick-add and mode changes preserve comparison drafts and avoid duplicate empty groups',()=>{
 const c=new MonitorController(async()=>({status:'OK'}));c.selectModel('one');c.compose([{id:'A',name:'电压',dataType:'UInt8'},{id:'B',name:'状态',dataType:'UInt8'}],'实时页');c.composed();const p=c.getSnapshot().editor!.profile;assert.equal(p.groups.length,1);assert.equal(p.groups[0].rules.length,2);assert.equal(p.groups[0].rules[0].assertion.criteria[0].target_configured,false);
 const original=p.groups[0].rules[0];original.assertion.criteria[0].value=123;original.assertion.criteria[0].target_configured=true;const changed=changeMode(original,'RECORD_CHANGES');assert.equal(changed.assertion.criteria[0].target_configured,false);const restored=changeMode(changed,'HOLD');assert.equal(restored.assertion.criteria[0].value,123);assert.equal(restored.assertion.criteria[0].target_configured,true);
 c.selectModel('two');assert.equal(c.getSnapshot().editor,undefined);c.selectModel('one');assert.equal(c.getSnapshot().editor!.profile.groups[0].rules[0].assertion.criteria[0].value,123);
});
test('criterion editor translates tolerance and raw targets to VTM semantics without losing invalid input',()=>{
 const c={...newCriterion({id:'A',dataType:'UInt64'}),op:'equal',_input_value:'20',tolerance_mode:'absolute',absolute_tolerance:2};
 assert.equal(normalizeCriterion(c).op,'approximately_equal');
 assert.equal(normalizeCriterion({criterion_id:'saved',telemetry_id:'A',op:'equal',value:10,tolerance_mode:'percentage',relative_tolerance:.02},false,{id:'A',name:'电压',dataType:'UInt64'}).op,'approximately_equal','canonical saved profiles omit target_configured=true');
 assert.throws(()=>normalizeCriterion({...c,_input_value:'-'}),/有效数字/);
 const raw=normalizeCriterion({...c,op:'greater_equal',_input_value:'0xFFFFFFFFFFFFFFFF'});assert.equal(raw.raw_target,'0xFFFFFFFFFFFFFFFF');assert.equal(raw.value_source,'RAW');
 const rawRange=normalizeCriterion({...c,op:'between',_input_lower:'0x01',_input_upper:'20',value_source:'RAW'});
 assert.equal(rawRange.value_source,'RAW');assert.equal(rawRange.raw_lower,'0x01');assert.equal(rawRange.raw_upper,'20');
 assert.equal(normalizeCriterion({...c,tolerance_mode:'none',_input_value:'1'},false,{id:'A',name:'状态',dataType:'Enum',enumMapping:{'1':'运行'}}).op,'enum_equal');
});
