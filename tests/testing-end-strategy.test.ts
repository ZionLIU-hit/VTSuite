import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { EndStep } from '../packages/vtsuite-testing-ui/src/end-step.js';
import type { Call } from '../packages/vtsuite-testing-ui/src/model.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { makeSpecification, makeStep, type QueueItem, type EndStrategy } from '../packages/vtsuite-testing-ui/src/model.js';
import { validateEnd, EndStrategyField, specificationEnd, describeEnd } from '../packages/vtsuite-testing-ui/src/end-strategy.js';

const spec = {...makeSpecification('demo'), steps:[makeStep('TEXT')]};
const monitoring_snapshot = {profile:{groups:[{rules:[{rule_id:'a',enabled:true}]}]}};
const monitored = {...spec,monitoring_snapshot};
const manual = {mode:'MANUAL'} as const;
const fixed = {mode:'FIXED_DURATION', durationSeconds:180.5} as const;

test('new runs monitor beyond the final step, while an explicit saved choice always wins',()=>{
  assert.equal(specificationEnd(spec).mode,'IMMEDIATE');
  assert.deepEqual(specificationEnd(monitored),manual);
  assert.deepEqual(specificationEnd(spec, monitoring_snapshot),manual);
  assert.deepEqual(specificationEnd({...monitored, end_strategy:fixed}),fixed);
  assert.equal(specificationEnd({...monitored,end_strategy:{mode:'IMMEDIATE'}}).mode,'IMMEDIATE');
  assert.equal(specificationEnd({...monitored,steps:[],end_strategy:{mode:'IMMEDIATE'}}).mode,'MANUAL');
  assert.equal(specificationEnd(spec,{profile:{groups:[{rules:[{enabled:false}]}]}}).mode,'IMMEDIATE');
  assert.equal(describeEnd(fixed),'继续监视 180.5 s');
});

test('legacy queue items and saved criteria retain their explicit end semantics',()=>{
  const end:EndStrategy = {mode:'UNTIL_CONDITION',criteriaGroup:{logic:'AND',atoms:[{kind:'STRUCTURED',telemetry_ref:'A',op:'equal',value:4}]},timeoutMs:90000};
  const draft = {...monitored,end_strategy:end};
  assert.equal(specificationEnd(draft),end);
  assert.equal(specificationEnd(draft,monitoring_snapshot,{} as QueueItem).mode,'IMMEDIATE');
  assert.deepEqual(specificationEnd(draft,monitoring_snapshot,{endStrategy:fixed} as QueueItem),fixed);
  assert.equal(specificationEnd(spec,undefined,{endStrategy:end} as QueueItem),end);
  const render = (value:EndStrategy)=>renderToStaticMarkup(React.createElement(EndStrategyField,{value,condition:end,onChange(){}}));
  assert.match(render(end),/结束方式.*UNTIL_CONDITION.*满足条件后结束/s);
  assert.match(render(fixed),/时长.*180.5/s);
});

test('terminal condition reuses only trigger criteria, with a separate timeout and no action or result',()=>{
  const value:EndStrategy = {mode:'UNTIL_CONDITION', timeoutMs:90000,
    criteriaGroup:{logic:'OR',atoms:[{kind:'STRUCTURED',telemetry_ref:'A',op:'equal',value:4},
      {kind:'STRUCTURED',telemetry_ref:'B',op:'greater_equal',value:8}]}};
  const html = renderToStaticMarkup(React.createElement(EndStep,{value, update(){},pure:false,definitions:[],browse(){}}));
  assert.match(html,/触发方式.*遥测条件.*等待上限.*value="90".*<span class="vt-seconds-inline">s<\/span>.*0 表示不限时.*结束条件.*任一满足.*＋ 单参.*＋ 公式.*浏览遥测.*data-criterion-index="0"/s);
  assert.doesNotMatch(html,/条件满足时结束测试|等待上限为 0 时不限时/);
  assert.doesNotMatch(html,/发送接口|指令来源|结果判读|报告设置|步骤名称/);
  assert.match(describeEnd(value),/任一满足.*A = 4.*B ≥ 8.*90 s/);
  assert.equal(specificationEnd({...monitored,end_strategy:value}), value);
  assert.equal(monitored.steps.length,1);
});

test('validate the end step independently without dispatching a command',async()=>{
  let count = 0;
  const check = (async (name:string) => {
    assert.equal(name,'test.spec.validateCriterion');
    return {valid: ++count === 1, error:'未绑定遥测'};
  }) as Call;
  await validateEnd(manual,check);
  await assert.rejects(validateEnd({mode:'UNTIL_CONDITION'},check),/至少一条/);
  const one = {kind:'STRUCTURED' as const,telemetry_ref:'A',op:'equal',value:0};
  const value:EndStrategy = {mode:'UNTIL_CONDITION',timeoutSeconds:0,criteriaGroup:{logic:'AND',atoms:[one,one]}};
  await assert.rejects(validateEnd({...value, timeoutSeconds:604801},check),/604800/);
  await assert.rejects(validateEnd(value,check),/第 2 条.*未绑定遥测/);
  assert.equal(count,2);
});

test('submit the saved terminal criteria for review only after telemetry validation, preserving numbered steps',async()=>{
  const end_strategy:EndStrategy = {mode:'UNTIL_CONDITION',timeoutMs:60000,criteriaGroup:{logic:'AND',atoms:[
    {kind:'STRUCTURED',telemetry_ref:'MODE',op:'equal',value:4},
  ]}};
  const draft = {...spec,end_strategy};
  const saved = {...draft,revision:'r1'};
  let valid = false;
  const methods:string[] = [];
  const controller = new TestingController(async (_,method,args)=>{
    methods.push(method);
    if (method==='test.spec.list') return {specifications:[saved]};
    if (method==='test.publish.list') return {publications:[]};
    if (method==='test.spec.saveDraft') {
      assert.deepEqual(args.specification,draft);
      return {specification:saved};
    }
    if (method==='test.spec.validateCriterion') {
      assert.deepEqual(args.criterion,end_strategy.criteriaGroup!.atoms[0]);
      return {valid,error:'协议不匹配'};
    }
    if (method==='test.spec.submitReview') return {specification:{...saved,review_status:'PENDING_REVIEW'}};
    if (method==='test.spec.preflight') return {preflight:{errors:[],warnings:[]}};
    throw Error(method);
  },async()=>{throw Error('unexpected execution')});
  controller.selectModel('demo');
  controller.patch({draft,dirty:true});
  await controller.sendReview();
  assert.match(controller.getSnapshot().error,/结束步第 1 条条件无效/);
  assert.equal(methods.includes('test.spec.submitReview'),false);
  valid = true;
  await controller.sendReview();
  assert.equal(controller.getSnapshot().phase,'review');
  assert.deepEqual(controller.getSnapshot().draft?.end_strategy,end_strategy);
  assert.deepEqual(controller.getSnapshot().draft?.steps,spec.steps);
});

test('end timing keeps start, stability and latched monitoring separate from the trigger deadline',async()=>{
  const strategy:EndStrategy = {mode:'UNTIL_CONDITION',startDelayMs:1200,stableForMs:2300,timeoutMs:3500,
    afterConditionDelayMs:10000,criteriaGroup:{atoms:[{kind:'STRUCTURED',op:'equal',telemetry_ref:'MODE',value:18}]}};
  const call = (async()=>({valid:true})) as Call;
  await validateEnd(strategy,call);
  assert.match(describeEnd(strategy),/1.2 s 后开始判断.*连续满足 2.3 s.*触发后再监视 10 s.*等待上限 3.5 s/);
  await validateEnd({...strategy,timeoutMs:0},call);
  await assert.rejects(validateEnd({...strategy,timeoutMs:3499},call),/留足连续满足/);
  await assert.rejects(validateEnd({...strategy,afterConditionDelayMs:-1},call),/触发后延时/);
  const html=renderToStaticMarkup(React.createElement(EndStep,{value:strategy,pure:true,update(){},definitions:[]}));
  assert.match(html,/监视启动后生效.*开始延迟.*连续满足.*触发后延时.*等待上限/s);
  assert.doesNotMatch(html,/立即结束/);
});
