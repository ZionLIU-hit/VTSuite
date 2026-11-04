import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCriterion, newCriterion, newProfile, newRule, changeMode, isDiscrete,persistableProfile,calculationInputsCompatible,isSupportedScalar,isNumericResultType,criterionValueSummary,criteriaSummary } from '../packages/vtsuite-monitoring/src/model.js';
import { remediationFixture as fixture,field } from './monitoring-correctness-fixture.js';
const scalar=(id:string,dataType:string,extra:Record<string,unknown>={})=>({id,name:id,dataType,...extra});
test('decimal RAW 9007199254740993 and UInt64 maximum survive form normalization exactly',()=>{
 const inputs=['9007199254740993','18446744073709551615'];
 const values=inputs.map(_input_value=>normalizeCriterion({...newCriterion(scalar('R','UInt64')),_input_value,value_source:'RAW',op:'equal',target_configured:true}));
 assert.deepEqual(values.map(v=>v.raw_target),inputs);
 assert.ok(values.every(v=>v.value_source==='RAW'&&v.value===undefined));
 const hex=normalizeCriterion({...newCriterion(scalar('R','UInt64')),_input_value:'0xFFFFFFFFFFFFFFFF',value_source:'RAW',op:'greater_equal',target_configured:true});
 assert.equal(hex.raw_target,'0xFFFFFFFFFFFFFFFF');
 assert.equal(hex.value_source,'RAW');
});
test('criterion summaries retain enum meanings, counter comparison, and both tolerance components',()=>{
 assert.equal(criterionValueSummary({op:'enum_equal',value:1,enum_label:'运行'}),'= 1（运行）');
 assert.equal(criterionValueSummary({op:'counter_delta',delta_operator:'greater_equal',value:3}),'Δ ≥ 3（相邻有效样本）');
 assert.equal(criterionValueSummary({op:'approximately_equal',value:10,tolerance_mode:'absolute_and_percentage',absolute_tolerance:.25,relative_tolerance:.015}),'= 10 ± 0.25 / 1.5%');
 assert.equal(criteriaSummary({telemetry_name:'电压',telemetry_id:'A',op:'greater_equal',value:5},false),'≥ 5');
 const preserved=normalizeCriterion({...newCriterion(scalar('V','Float64')),op:'equal',_input_value:'10',tolerance_mode:'absolute_and_percentage',absolute_tolerance:.25,relative_tolerance:.015},false,scalar('V','Float64'));
 assert.equal(preserved.tolerance_mode,'absolute_and_percentage');
});
test('the seven VTM calculation methods validate each supported dependency separately from their Double result',()=>{
 const cases:[string,string[]][]=[['SUM',['UInt8','Int16']],['DIFFERENCE',['UInt64','Float32']],['NORM',['Float32','Float64']],['ABS',['Int8']],['MAX',['Enum','BitField']],['MIN',['Boolean','UInt16']],['SPREAD',['UInt8','UInt32']]];
 for(const [method,types] of cases){
  const telemetry=types.map((type,i)=>scalar(method+i,type,type==='Enum'?{enumMapping:{'1':'one'}}:{}));
  const c={...newCriterion(),target_configured:true,value:1,telemetry_type:'Double',calculation:{method,telemetry_ids:telemetry.map(v=>v.id)}};
  const normalized=normalizeCriterion(c,false,undefined,telemetry);
  assert.equal(normalized.telemetry_type,'Double',method);
  assert.equal(normalized.calculation.telemetry_ids.length,telemetry.length,method);
  assert.equal(calculationInputsCompatible(method,telemetry),true,method);
  assert.equal(normalized.telemetry_type,'Double','the calculation result remains Double independently of the dependency types');
  assert.equal(isNumericResultType(normalized.telemetry_type),true);
 }
 for(const method of ['SUM','DIFFERENCE','NORM','ABS','MAX','MIN','SPREAD']){
  const telemetry=[scalar('BAD','Float64Array'),scalar('OK','UInt8')];
  const c={...newCriterion(),target_configured:true,value:1,calculation:{method,telemetry_ids:method==='ABS'?['BAD']:['BAD','OK']}};
  assert.throws(()=>normalizeCriterion(c,false,undefined,telemetry),/遥测/);
  assert.equal(calculationInputsCompatible(method,[...telemetry]),false,method+' rejects unsupported array inputs');
 }
});
test('direct record-changes single and batch modes serialize as valid VTM criteria immediately',()=>{
 const rule=newRule(scalar('A','UInt8'));rule.assertion.criteria[0].value=5;rule.assertion.criteria[0].target_configured=true;
 const profile=newProfile();profile.groups[0].rules=[rule];
 profile.groups[0].rules[0]=changeMode(profile.groups[0].rules[0],'RECORD_CHANGES');
 const criterion=normalizeCriterion(profile.groups[0].rules[0].assertion.criteria[0],true,scalar('A','UInt8'));
 assert.equal(criterion.content_type,'STANDARD');assert.equal(criterion.telemetry_id,'A');assert.equal(criterion.op,'');
 assert.equal(criterion.value_source,'ENGINEERING');assert.equal(criterion.target_configured,false);
 assert.equal(criterion.calculation,undefined);assert.equal(criterion.raw_target,undefined);
 assert.equal(changeMode(rule,'RECORD_CHANGES').assertion.criteria[0].telemetry_id,'A');
 assert.equal(changeMode(rule,'RECORD_CHANGES').assertion.criteria[0].target_configured,false);
});
test('Native save accepts the single and bulk record-changes mode transition without an editor round trip',async()=>{
 const f=await fixture();try{
  await f.open(f.modelA.id,[field('A','UInt8',{streamPosition:0,declaredLength:1}),field('B','UInt16',{streamPosition:1,declaredLength:2})]);
  for(const [profileId,ids] of [['record-single',['A']],['record-bulk',['A','B']]] as [string,string[]][]){
   const profile=newProfile();profile.profile_id=profileId;profile.name=profileId;
   const rule=newRule(scalar(ids[0],'UInt8'));rule.name=profileId;rule.assertion.criteria=ids.map(id=>({...newCriterion(scalar(id,id==='B'?'UInt16':'UInt8')),_input_value:'9',value:9,target_configured:true,value_source:'RAW',raw_target:'0x09'}));
   profile.groups[0].rules=[changeMode(rule,'RECORD_CHANGES')];
   const saved=await f.call(f.modelA.id,'monitor.save',{profile:persistableProfile(profile)});
   assert.equal(saved.status,'OK',profileId);
   const result=saved.profile.groups[0].rules[0].assertion.criteria;
   assert.equal(result.length,ids.length,profileId);
   assert.deepEqual(result.map((value:any)=>value.telemetry_id),ids,profileId);
   assert.ok(result.every((value:any)=>value.op===undefined&&value.value===undefined&&value.raw_target===undefined),profileId);
  }
 }finally{await f.dispose();}
});
test('inactive start and end conditions do not make a disabled rule block profile validation inputs',()=>{
 const profile=newProfile(),rule=newRule();rule.enabled=false;
 rule.judgement_interval.start={type:'CONDITION',entry_window_ms:500,logic:'AND',criteria:[{...newCriterion(),telemetry_id:'REMOVED',telemetry_type:'UInt8'}]};
 rule.judgement_interval.end={type:'CONDITION',logic:'AND',criteria:[{...newCriterion(),telemetry_id:'REMOVED_END',telemetry_type:'UInt8'}]};
 rule.assertion.criteria=[{...newCriterion(),telemetry_id:'A',telemetry_type:'UInt8',target_configured:true,value:1}];profile.groups[0].rules=[rule];
 assert.equal(isDiscrete(scalar('FLOAT','Float64')),false);
 assert.equal(isDiscrete(scalar('BOOL','Boolean')),true);
 assert.equal(isDiscrete(scalar('ENUM','Enum')),true);
 assert.equal(isDiscrete(scalar('BITS','BitField')),true);
});
test('saveable record-change and mixed disabled-condition drafts retain formal profile schema',()=>{
 const profile=newProfile(),rule=newRule(scalar('A','UInt8'));rule.assertion.criteria[0].target_configured=false;
 const changed=changeMode(rule,'RECORD_CHANGES');changed.assertion.criteria[0]=normalizeCriterion(changed.assertion.criteria[0],true,scalar('A','UInt8'));
 profile.groups[0].rules=[changed];
 assert.equal(changed.assertion.criteria[0].op,'');assert.equal(changed.assertion.criteria[0].telemetry_id,'A');
 assert.equal(changed.assertion.criteria[0].value_source,'ENGINEERING');assert.equal(changed.assertion.criteria[0].target_configured,false);
 const disabled=newRule();disabled.enabled=false;disabled.judgement_interval.start.criteria=[{...newCriterion(),telemetry_id:'REMOVED_START'}];disabled.judgement_interval.end.criteria=[{...newCriterion(),telemetry_id:'REMOVED_END'}];
 profile.groups[0].rules.push(disabled);
 const preserved=persistableProfile(profile);assert.equal(preserved.groups[0].rules[1].judgement_interval.start.criteria[0].telemetry_id,'REMOVED_START');
});

test('Native validation checks each calculation input type and accepts the Double calculation result independently',async()=>{
 const f=await fixture();try{
  const cases:[string,string[]][]=[['SUM',['UInt8','Int16']],['DIFFERENCE',['UInt64','Float32']],['NORM',['Float32','Float64']],['ABS',['Int8']],['MAX',['Enum','BitField']],['MIN',['Boolean','UInt16']],['SPREAD',['UInt8','UInt32']]];
  let offset=0;const telemetry=cases.flatMap(([method,types])=>types.map((dataType,index)=>{
   const bytes=/64$/.test(dataType)?8:/32$/.test(dataType)?4:/16$/.test(dataType)?2:1;
   const value=field(method+index,dataType,{streamPosition:offset,declaredLength:bytes,unit:'V',...(dataType==='Enum'?{enumMapping:{'1':'one'}}:{})});offset+=bytes;return value;
  }));
  telemetry.push(field('ARRAY','UInt8Array',{streamPosition:offset,declaredLength:2,elementCount:2,elementLength:1}));
  await f.open(f.modelA.id,telemetry);
  for(const [method,types] of cases){
   const id=method+'-profile',profile=f.profile(id,[f.rule(id,
    {criterion_id:id+'-criterion',calculation:{method,telemetry_ids:types.map((_,i)=>method+i)},telemetry_type:'Double',op:method==='SPREAD'?'less_equal':'greater_equal',value:1,target_configured:true,value_source:'ENGINEERING'})]);
   const response=await f.call(f.modelA.id,'monitor.validate',{profileId:id,profile});
   assert.equal(response.validation.status,'OK',method+': '+JSON.stringify(response.validation));
  }
  const arrayProfile=f.profile('array-profile',[f.rule('array-rule',{criterion_id:'array-c',calculation:{method:'SUM',telemetry_ids:['ARRAY','SUM0']},telemetry_type:'Double',op:'greater_equal',value:1,target_configured:true,value_source:'ENGINEERING'})]);
  const rejected=await f.call(f.modelA.id,'monitor.validate',{profileId:'array-input',profile:arrayProfile});
  assert.equal(rejected.validation.status,'ERROR','array inputs must not pass simply because the result type is Double');
  const invalidResult=f.profile('invalid-result',[f.rule('invalid-result-rule',{criterion_id:'invalid-result-c',calculation:{method:'SUM',telemetry_ids:['SUM0']},telemetry_type:'Boolean',op:'greater_equal',value:1,target_configured:true,value_source:'ENGINEERING'})]);
  assert.equal((await f.call(f.modelA.id,'monitor.validate',{profileId:'invalid-result',profile:invalidResult})).validation.status,'ERROR','calculation result type remains independently validated');
 }finally{await f.dispose();}
});

test('Native calculation checks saved input type families and Double result type independently',async()=>{
 const f=await fixture();try{
  await f.open(f.modelA.id,[field('A','Float64',{streamPosition:0,declaredLength:8}),field('B','Float64',{streamPosition:8,declaredLength:8})]);
  const binding=(await f.call(f.modelA.id,'monitor.list')).binding;
  const make=(id:string,telemetryType='Double',snapshot=true):Record<string,any>=>{
   const criterion:any={criterion_id:id+'-criterion',telemetry_type:telemetryType,op:'greater_equal',value:1,target_configured:true,value_source:'ENGINEERING',calculation:{method:'SUM',telemetry_ids:['A','B']}};
   if(snapshot)criterion.telemetry_definition_snapshot={dependencies:[{telemetry_id:'A',fields:{dataType:'Boolean'}},{telemetry_id:'B',fields:{dataType:'Float64'}}]};
   const profile:Record<string,any>=f.profile(id,[f.rule(id,criterion)]);profile.telemetry_protocol=binding;return profile;
  };
  const incompatible=await f.call(f.modelA.id,'monitor.validate',{profile:make('incompatible-input')});
  assert.equal(incompatible.validation.status,'ERROR','a saved discrete input cannot silently become a numeric input');
  const wrongResult=await f.call(f.modelA.id,'monitor.validate',{profile:make('wrong-result','Float64')});
  assert.equal(wrongResult.validation.status,'ERROR','the calculation output is Double even when its inputs are Float64');
  const compatibleWidthChange=make('compatible-width-change');
  for(const dependency of compatibleWidthChange.groups[0].rules[0].assertion.criteria[0].telemetry_definition_snapshot.dependencies)dependency.fields.dataType='Float32';
  const compatible=await f.call(f.modelA.id,'monitor.validate',{profile:compatibleWidthChange});
  assert.equal(compatible.validation.status,'WARNING','numeric input width changes remain compatible but visible');
  assert.deepEqual(compatible.validation.errors,[]);
  const legacy=await f.call(f.modelA.id,'monitor.validate',{profile:make('legacy-input-snapshot','Double',false)});
  assert.equal(legacy.validation.status,'WARNING','legacy profiles without per-input snapshots retain current scalar validation');
  assert.ok(legacy.validation.warnings.some((value:string)=>value.includes('缺少输入类型快照')));
  const persistedLegacy=make('legacy-unbound-input-snapshot','Double',false);
  await f.call(f.modelA.id,'monitor.save',{profile:persistedLegacy});
  const reopened=make('legacy-unbound-input-snapshot','Double',false);delete reopened.telemetry_protocol;
  const reopenedValidation=await f.call(f.modelA.id,'monitor.validate',{profile:reopened});
  assert.equal(reopenedValidation.validation.status,'WARNING','automatic binding of a persisted legacy profile must not fabricate its old calculation input types');
  assert.ok(reopenedValidation.validation.warnings.some((value:string)=>value.includes('缺少输入类型快照')));
 }finally{await f.dispose();}
});

test('Native monitoring isolates profile files and active sessions by model scope',async()=>{
 const f=await fixture();try{
  await f.open(f.modelA.id,[field('A','UInt8',{streamPosition:0,declaredLength:1})]);
  await f.open(f.modelB.id,[field('B','UInt8',{streamPosition:0,declaredLength:1})]);
  const first=f.profile('same',[f.rule('first',{criterion_id:'first-c',telemetry_id:'A',telemetry_type:'UInt8',op:'greater_equal',value:1,target_configured:true})]);
  const second=f.profile('same',[f.rule('second',{criterion_id:'second-c',telemetry_id:'B',telemetry_type:'UInt8',op:'greater_equal',value:1,target_configured:true})]);
  assert.equal((await f.call(f.modelA.id,'monitor.save',{profile:first})).status,'OK');
  assert.equal((await f.call(f.modelB.id,'monitor.save',{profile:second})).status,'OK');
  assert.equal((await f.call(f.modelA.id,'monitor.start',{profileId:'same'})).status,'OK');
  assert.equal((await f.call(f.modelA.id,'monitor.status',{profileId:'same'})).runtime.state,'RUNNING');
  assert.equal((await f.call(f.modelB.id,'monitor.status',{profileId:'same'})).runtime.state,'STOPPED');
  assert.deepEqual((await f.call(f.modelB.id,'monitor.get',{profileId:'same'})).profile.groups[0].rules.map((r:any)=>r.rule_id),['second']);
  await assert.rejects(f.call(f.modelA.id,'protocol.close'),(error:any)=>error.code==='MONITOR_RUNNING');
  assert.equal((await f.call(f.modelB.id,'protocol.close')).status,'OK');
 }finally{await f.dispose();}
});

