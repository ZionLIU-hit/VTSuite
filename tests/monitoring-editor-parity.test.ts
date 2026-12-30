import test from 'node:test';import assert from 'node:assert/strict';
import {comparisonParts,newCriterion,newRule,newProfile,switchOperand,normalizeCriterion,selectionBasket,persistableProfile,changeMode} from '../packages/vtsuite-monitoring/src/model.js';
import {calculationExpression} from '../packages/vtsuite-monitoring/src/criterion-view.js';
import {MonitorController} from '../packages/vtsuite-monitoring/src/controller.js';
const defs=[{id:'A',name:'电压',dataType:'UInt8'},{id:'B',name:'状态',dataType:'Enum',enumMapping:{'1':'开'}}];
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
test('switching to a formula clears the raw target without losing the single-telemetry draft',()=>{
 const raw={...newCriterion(defs[0]),value_source:'RAW',op:'equal',raw_target:'0xA',_input_value:'0xA',target_configured:true};
 const draft=switchOperand({value:raw},'SUM');
 assert.equal(draft.value.value_source,'ENGINEERING');
 assert.equal(draft.value.target_configured,false);
 assert.equal(draft.value.raw_target,undefined);
 assert.equal(draft.value._input_value,undefined);
 assert.deepEqual(switchOperand(draft,'SINGLE').value,raw);
});
test('monitor formulas preserve operand order and use IDs for ambiguous names',()=>{
 const render=(method:string,ids:string[])=>calculationExpression({method,telemetry_ids:ids},defs);
 assert.equal(render('DIFFERENCE',['B','A']),'状态 − 电压');
 assert.equal(render('SPREAD',['A','B']),'abs(电压 − 状态)');
 assert.equal(render('SPREAD',['X','Y','Z']),'max(X, Y, Z) − min(X, Y, Z)');
 assert.equal(render('SUM',['A','B']),'电压 + 状态');
 for(const method of ['MIN','MAX','NORM','ABS']){
   const ids=method==='ABS'?['X']:['X','Y'];
   assert.equal(render(method,ids),method.toLowerCase()+'('+ids.join(', ')+')');
 }
 assert.equal(calculationExpression({method:'DIFFERENCE',telemetry_ids:['A','B']},[{id:'A',name:'电压'},{id:'B',name:'电压'}]),'A − B');
});
test('inline summaries use the same tolerance notation as step criteria',()=>{
 assert.deepEqual(comparisonParts({op:'approximately_equal',value:2.5,relative_tolerance:.035,tolerance_mode:'percentage'}),{operator:'≈',threshold:'2.5 ± 3.5%'});
 assert.deepEqual(comparisonParts({op:'approximately_not_equal',value:2.5,absolute_tolerance:.05,tolerance_mode:'absolute'}),{operator:'≉',threshold:'2.5 ± 0.05'});
});
test('zero/combined tolerance and empty timing retain original VTM save behavior',()=>{
 const base={...newCriterion(defs[0]),target_configured:true,value:3,op:'approximately_equal',tolerance_mode:'absolute_and_percentage',absolute_tolerance:0,relative_tolerance:.02};assert.equal(normalizeCriterion(base).op,'approximately_equal');
 const p=newProfile(),r=newRule(defs[0]);p.groups[0].rules.push(r);r.timing.abnormal_confirm_ms=NaN;assert.throws(()=>persistableProfile(p));
});
test('save cannot bypass open condition/criterion dialogs or telemetry browsing, and model return restores the draft',async()=>{
 let saves=0;const c=new MonitorController(async(op)=>{if(op==='save')saves++;return {status:'OK',profiles:[],templates:[],folders:[],profile:newProfile()};});c.selectModel('one');c.open();c.edit({criterion:{value:newCriterion(defs[0])}});await c.save(true);assert.equal(saves,0);assert.ok(c.getSnapshot().editor?.criterion);
 c.edit({criterion:undefined,boundary:{value:{logic:'AND',criteria:[]}}});await c.save();assert.equal(saves,0);c.edit({boundary:undefined});c.patch({browsing:true});await c.save();assert.equal(saves,0);
 c.selectModel('two');c.patch({browsing:false},'one');c.selectModel('one');assert.ok(c.getSnapshot().editor);assert.equal(c.getSnapshot().browsing,false);
});
test('template editing saves the visible template name and description rather than stale wrapper metadata',async()=>{
 let saved:any;const c=new MonitorController(async(op,args)=>{if(op==='template.save')saved=args.template;return {status:'OK',profiles:[],templates:[],folders:[]};});c.selectModel('one');const p=newProfile();c.open(p,{templateId:'t',name:'旧模板',description:'旧说明',folder:'分类'});c.modify(p=>{p.name='新模板';p.description='新说明';});await c.save();assert.equal(saved.name,'新模板');assert.equal(saved.description,'新说明');assert.equal(saved.templateId,'t');assert.equal(saved.folder,'分类');
});
