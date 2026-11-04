import test from 'node:test';
import assert from 'node:assert/strict';
import {groupRulesAfterRemoval,profileIsReadOnly,availableCriterionOperations,criterionTargetText} from '../packages/vtsuite-monitoring/src/editor.js';
import {newRule,newProfile,changeMode,newCriterion,normalizeCriterion,persistableProfile,calculationInputsCompatible} from '../packages/vtsuite-monitoring/src/model.js';
test('removing a populated group retains its rules in the VTM ungrouped group',()=>{
 const profile=newProfile(),group=profile.groups[0];group.rules=[newRule(),newRule()];const result=groupRulesAfterRemoval(profile,group.group_id);
 assert.equal(result.groups.some((g:any)=>g.group_id===group.group_id),false);const ungrouped=result.groups.find((g:any)=>g.group_id==='__vtm_internal_ungrouped__');assert.equal(ungrouped.rules.length,2);assert.deepEqual(ungrouped.rules.map((r:any)=>r.rule_id),group.rules.map((r:any)=>r.rule_id));
});
test('running and paused states lock editing and counter delta is only selectable for direct HOLD assertions',()=>{
 assert.equal(profileIsReadOnly('RUNNING'),true);assert.equal(profileIsReadOnly('PAUSED'),true);assert.equal(profileIsReadOnly('STOPPED'),false);
 assert.equal(availableCriterionOperations('SINGLE','HOLD','assertion').includes('counter_delta'),true);assert.equal(availableCriterionOperations('SUM','HOLD','assertion').includes('counter_delta'),false);assert.equal(availableCriterionOperations('SINGLE','REACH','assertion').includes('counter_delta'),false);assert.equal(availableCriterionOperations('SINGLE','HOLD','start').includes('counter_delta'),false);
});
test('switching to record changes preserves a usable maximum-data-age field',()=>{
 const r=newRule();r.timing.maximum_data_age_ms=1250;const changed=changeMode(r,'RECORD_CHANGES');assert.ok(changed.judgement_interval.requirement==='RECORD_CHANGES');assert.equal(changed.timing.maximum_data_age_ms,1250);
});
test('RAW decimal and hexadecimal targets keep exact text through editor display, normalization, and save projection',()=>{
 const definition={id:'U64',name:'Unsigned 64',dataType:'UInt64'};
 for(const target of ['9007199254740993','18446744073709551615','0x20000000000001','0xFFFFFFFFFFFFFFFF']){
  const draft={...newCriterion(definition),op:'equal',target_configured:true,value_source:'RAW',raw_target:target};
  const shown=criterionTargetText(draft,'value');assert.equal(shown,target);
  const normalized=normalizeCriterion({...draft,_input_value:shown},false,definition,[definition]);
  const profile=newProfile(),rule=newRule(definition);rule.assertion.criteria=[normalized];profile.groups[0].rules=[rule];
  const saved=persistableProfile(profile).groups[0].rules[0].assertion.criteria[0];
  assert.equal(saved.value_source,'RAW');assert.equal(saved.raw_target,target);assert.equal(saved.value,undefined);
 }
});
test('each calculated operand is checked as an input and DOUBLE remains the calculated result type',()=>{
 const types=[{id:'a',dataType:'Float64'},{id:'b',dataType:'UInt16'}];
 assert.equal(calculationInputsCompatible('SUM',types),true);
 assert.equal(calculationInputsCompatible('SUM',[...types,{id:'array',dataType:'Float64Array'}]),false);
 assert.equal(calculationInputsCompatible('SINGLE',types),false);
});
