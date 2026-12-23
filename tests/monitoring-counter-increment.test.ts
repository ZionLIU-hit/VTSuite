import test from 'node:test';
import assert from 'node:assert/strict';
import { criteriaSummary, newCriterion, normalizeCriterion, switchOperand } from '../packages/vtsuite-monitoring/src/model.js';

const d={id:'TM001',name:'计数',dataType:'UInt8'};
const base={...newCriterion(d),op:'counter_increment',value_source:'RAW',increment:1};

test('counter increments use a positive integer below the raw modulus and survive editing',()=>{
  const saved=normalizeCriterion({...base,_input_value:'3'},false,d);
  assert.equal(saved.increment,3);
  assert.equal(saved.value_source,'RAW');
  assert.equal(saved.raw_target,undefined);
  assert.deepEqual(normalizeCriterion(saved,false,d),saved);
  assert.equal(criteriaSummary(saved),'计数 计数增加 3');
  for(const value of ['', '0', '-2', '1.5', '256','Infinity'])
    assert.throws(()=>normalizeCriterion({...base,_input_value:value},false,d));
  assert.throws(()=>normalizeCriterion(base,false,{...d,dataType:'Float32'}));
  assert.throws(()=>normalizeCriterion({...base,increment:16},false,{...d,bitWidth:4}));
  const calculation=switchOperand({value:saved},'SUM');
  assert.equal(calculation.value.op,'equal');
  assert.equal(calculation.value.increment,undefined);
  assert.equal(switchOperand(calculation,'SINGLE').value.increment,3);
});

test('counter, adjacent sample and lookup summaries remain distinct',()=>{
  const adjacent=normalizeCriterion({...base,op:'counter_delta',value_source:'ENGINEERING',_input_value:'0',delta_operator:'greater'},false,d);
  assert.equal(criteriaSummary(adjacent),'计数 相邻计数变化 > 0');
  assert.equal(adjacent.increment,undefined);
  assert.equal(criteriaSummary({telemetry_name:'工作状态',op:'enum_equal',value:1,enum_label:'正常'}),'工作状态 = 1 · 正常');
});
