import test from 'node:test';import assert from 'node:assert/strict';
import {newCriterion,newRule,newProfile,switchOperand,normalizeCriterion,selectionBasket,persistableProfile,changeMode} from '../packages/vtsuite-monitoring/src/model.js';
import {MonitorController} from '../packages/vtsuite-monitoring/src/controller.js';
const defs=[{id:'A',name:'电压',dataType:'UInt8'},{id:'B',name:'状态',dataType:'Enum',enumMapping:{'1':'开'}}];
async function waitUntilControllerIdle(controller:MonitorController){while(controller.getSnapshot().busy)await new Promise(resolve=>setTimeout(resolve,0));}
test('operand round trip preserves separate values, invalid input, dependencies, tolerance and sample skew',()=>{
 let d:any={value:{...newCriterion(defs[0]),_input_value:'-',tolerance_mode:'percentage',relative_tolerance:.02}};
 d=switchOperand(d,'SUM');d.value.calculation.telemetry_ids=['A','B'];d.value.calculation.maximum_skew_ms=250;d.value._input_value='20';
 d=switchOperand(d,'SINGLE');assert.equal(d.value._input_value,'-');assert.equal(d.value.relative_tolerance,.02);assert.equal(d.value.telemetry_id,'A');
 d=switchOperand(d,'SUM');assert.deepEqual(d.value.calculation.telemetry_ids,['A','B']);assert.equal(d.value.calculation.maximum_skew_ms,250);assert.equal(d.value._input_value,'20');
});
test('selection basket rejects excess without replacing or truncating, preserves order and allows empty finish',()=>{
 const old=['A'];assert.throws(()=>selectionBasket(old,['B'],1));assert.deepEqual(old,['A']);assert.deepEqual(selectionBasket(['B'],['A','B'],2),['B','A']);assert.deepEqual(selectionBasket([],[],2),[]);
});
test('criterion rejects missing dependencies, invalid change thresholds, negative spread and raw counters',()=>{
 const base={...newCriterion(defs[0]),target_configured:true,value:3};
 assert.throws(()=>normalizeCriterion({...base,telemetry_id:'missing'},false,undefined,defs));
 assert.throws(()=>normalizeCriterion({...base,telemetry_id:'B',content_type:'CHANGE_EVENT',minimum_delta:1},false,defs[1],defs));
 assert.throws(()=>normalizeCriterion({...base,calculation:{method:'SPREAD',telemetry_ids:['A','B']},value:-1},false,undefined,defs));
 assert.throws(()=>normalizeCriterion({...base,op:'counter_delta',_input_value:'0x10'},false,defs[0],defs));
 assert.throws(()=>normalizeCriterion({...base,calculation:{method:'SUM',telemetry_ids:['A'],maximum_skew_ms:-2}},false,undefined,defs));
});
test('zero/combined tolerance and empty timing retain original VTM save behavior',()=>{
 const base={...newCriterion(defs[0]),target_configured:true,value:3,op:'approximately_equal',tolerance_mode:'absolute_and_percentage',absolute_tolerance:0,relative_tolerance:.02};assert.equal(normalizeCriterion(base).op,'approximately_equal');
 const p=newProfile(),r=newRule(defs[0]);p.groups[0].rules.push(r);r.timing.abnormal_confirm_ms=NaN;assert.throws(()=>persistableProfile(p));
});
test('save cannot bypass open condition/criterion dialogs or telemetry browsing, and model return restores the draft',async()=>{
 let saves=0;const c=new MonitorController(async(op)=>{if(op==='save')saves++;return {status:'OK',profiles:[],templates:[],folders:[],profile:newProfile()};});c.selectModel('one');await waitUntilControllerIdle(c);c.open();c.edit({criterion:{value:newCriterion(defs[0])}});await c.save(true);assert.equal(saves,0);assert.ok(c.getSnapshot().editor?.criterion);
 c.edit({criterion:undefined,boundary:{value:{logic:'AND',criteria:[]}}});await c.save();assert.equal(saves,0);c.edit({boundary:undefined});c.patch({browsing:true});await c.save();assert.equal(saves,0);
 c.selectModel('two');c.patch({browsing:false},'one');c.selectModel('one');assert.ok(c.getSnapshot().editor);assert.equal(c.getSnapshot().browsing,false);
});
test('template editing saves the visible template name and description rather than stale wrapper metadata',async()=>{
 let saved:any,validations=0;const c=new MonitorController(async(op,args)=>{if(op==='validate'){validations++;return {status:'OK',profile:args.profile,validation:{status:'OK',errors:[],warnings:[]}};}if(op==='template.save')saved=args.template;return {status:'OK',profiles:[],templates:[],folders:[]};});c.selectModel('one');await waitUntilControllerIdle(c);const p=newProfile();c.open(p,{templateId:'t',name:'旧模板',description:'旧说明',folder:'分类'});c.modify(p=>{p.name='新模板';p.description='新说明';});await c.save();assert.equal(validations,1);assert.equal(saved.name,'新模板');assert.equal(saved.description,'新说明');assert.equal(saved.templateId,'t');assert.equal(saved.folder,'分类');
});
test('direct profile, template-save, and template-update requests share the same Native reference validation',async()=>{
 let validations=0,writes=0;const c=new MonitorController(async(op,args)=>{if(op==='validate'){validations++;return {status:'OK',profile:args.profile,validation:{status:'ERROR',errors:['Broken rule：遥测不存在或不唯一：MISSING'],warnings:[]}};}if(['save','template.save','template.update'].includes(op))writes++;return {status:'OK',profile:args.profile};});c.selectModel('one');await waitUntilControllerIdle(c);
 const profile=newProfile(),criterion={...newCriterion(defs[0]),telemetry_id:'MISSING',target_configured:true,value:1};profile.groups[0].rules.push(newRule({...defs[0],name:'Broken rule'}));profile.groups[0].rules[0].assertion.criteria[0]=criterion;
 await assert.rejects(c.request('save',{profile}),/遥测不存在或不唯一/);
 await assert.rejects(c.request('template.save',{template:{templateId:'t',name:'T',profile}}),/遥测不存在或不唯一/);
 await assert.rejects(c.request('template.update',{templateId:'t',expectedRevision:'r1',profile}),/遥测不存在或不唯一/);
 assert.equal(validations,3);assert.equal(writes,0);
});
