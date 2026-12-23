import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { makeSpecification, makeStep, type QueueItem, type EndStrategy } from '../packages/vtsuite-testing-ui/src/model.js';
import { EndStrategyField, specificationEnd, describeEnd } from '../packages/vtsuite-testing-ui/src/end-strategy.js';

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
