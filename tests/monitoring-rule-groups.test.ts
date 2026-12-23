import test from 'node:test';
import assert from 'node:assert/strict';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { moveRules, newProfile, newRule, ungroupedId, type Json } from '../packages/vtsuite-monitoring/src/model.js';

function fixture() {
  const profile=newProfile();
  const rules=['温度','湿度','气压','电压'].map((name,i)=>{
    const rule=newRule({id:'TM'+i,name,dataType:'Float'});
    Object.assign(rule.assertion.criteria[0],{value:i+1,target_configured:true});
    return rule;
  });
  profile.groups[0].rules=rules.slice(0,2);
  profile.groups.push({group_id:'b',name:'第二组',rules:rules.slice(2)},{group_id:'c',name:'第三组',rules:[]});
  return {profile,rules};
}

test('group moves retain rule order, identity, settings and empty source groups',()=>{
  const {profile,rules}=fixture();
  const [a,b,c,d]=rules;
  moveRules(profile,[b.rule_id,a.rule_id,c.rule_id],'b');
  assert.deepEqual(profile.groups.map((g:Json)=>g.rules),[[],[c,d,a,b],[]]);
  assert.equal(profile.groups[1].rules[2],a);
  moveRules(profile,[a.rule_id],'stale-id');
  moveRules(profile,[a.rule_id],'b');
  assert.deepEqual(profile.groups.map((g:Json)=>g.rules),[[],[c,d,a,b],[]]);
  moveRules(profile,[a.rule_id],ungroupedId);
  moveRules(profile,[b.rule_id],ungroupedId);
  assert.deepEqual(profile.groups.map((g:Json)=>g.rules),[[],[c,d],[],[a,b]]);
});

test('a moved rule can be saved and reopened in its named destination',async()=>{
  const {profile,rules}=fixture();
  let saved:Json|undefined;
  const controller=new MonitorController(async(op,args)=>{
    if(op==='save')saved=structuredClone(args.profile);
    return {status:'OK',profile:saved,profiles:saved?[saved]:[],templates:[],folders:[]};
  });
  controller.selectModel('mock');
  controller.open(profile);
  controller.modify(p=>moveRules(p,[rules[0].rule_id],'c'));
  await controller.save(true);
  assert.ok(saved);
  assert.equal(controller.getSnapshot().editor,undefined);
  controller.open(saved);
  const groups=controller.getSnapshot().editor!.profile.groups;
  assert.deepEqual(groups[2],{group_id:'c',name:'第三组',rules:[rules[0]]});
  assert.deepEqual(groups[0].rules,[rules[1]]);
});
