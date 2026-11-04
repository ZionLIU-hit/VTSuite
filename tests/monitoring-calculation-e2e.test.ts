import test from 'node:test';
import assert from 'node:assert/strict';
import {newCriterion,newProfile,newRule,normalizeCriterion,persistableProfile} from '../packages/vtsuite-monitoring/src/model.js';
import {remediationFixture,field} from './monitoring-correctness-fixture.js';

const methods:[string,string[],number,string,number][]=[
 ['SUM',['A','B'],3,'greater_equal',3],
 ['DIFFERENCE',['A','B'],-1,'greater_equal',-1],
 ['NORM',['A','B'],Math.sqrt(5),'greater_equal',2.2],
 ['ABS',['A'],1,'greater_equal',1],
 ['MAX',['A','B'],2,'greater_equal',2],
 ['MIN',['A','B'],1,'greater_equal',1],
 ['SPREAD',['A','B'],1,'less_equal',1],
];

test('all seven VTM calculation methods cross UI normalization, Native validation and live monitoring',async()=>{
 const f=await remediationFixture();
 try{
  const definitions=[field('A','Float64',{streamPosition:0,declaredLength:8,unit:'V'}),field('B','Float64',{streamPosition:8,declaredLength:8,unit:'V'})];
  const resourceId=await f.open(f.modelA.id,definitions);
  const bytes=new Uint8Array(16),view=new DataView(bytes.buffer);view.setFloat64(0,1,false);view.setFloat64(8,2,false);
  const hex=[...bytes].map(value=>value.toString(16).padStart(2,'0')).join('').toUpperCase();

  for(const [method,telemetryIds,result,op,target] of methods){
   const profileId='calculation-'+method,ruleId='rule-'+method;
   const criterion=normalizeCriterion({
    ...newCriterion(),op,value:target,target_configured:true,value_source:'ENGINEERING',
    calculation:{method,telemetry_ids:telemetryIds},
   },false,undefined,definitions);
   const rule=newRule();rule.rule_id=ruleId;rule.name=method;rule.judgement_interval.requirement='CHECK_ONCE';rule.assertion={logic:'AND',criteria:[criterion]};
   const draft=newProfile();draft.profile_id=profileId;draft.name=method;draft.groups[0].rules=[rule];
   const profile=persistableProfile(draft);

   const validation=await f.call(f.modelA.id,'monitor.validate',{profile});
   assert.equal(validation.validation.status,'OK',method+': '+JSON.stringify(validation.validation));
   assert.equal((await f.call(f.modelA.id,'monitor.save',{profile})).status,'OK',method+' save');
   assert.equal((await f.call(f.modelA.id,'monitor.start',{profileId})).status,'OK',method+' start');
   const decoded=await f.call(f.modelA.id,'decode',{resourceId,hex,apply:true});
   assert.equal(decoded.applied,true,method+' sample injection');
   const snapshot=await f.call(f.modelA.id,'monitor.status',{profileId});
   const actual=snapshot.runtime.rules.find((item:any)=>item.ruleId===ruleId);
   assert.ok(actual,method+' runtime rule exists');
   assert.equal(actual.state,'PASSED',method+' result='+result+' evidence='+JSON.stringify(actual.evidence));
   assert.equal((await f.call(f.modelA.id,'monitor.stop',{profileId})).status,'OK',method+' stop');
  }
 }finally{await f.dispose();}
});
