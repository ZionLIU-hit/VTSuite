import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonitorRulePickerDialog, pickMonitorRules, ruleCatalog } from '../packages/vtsuite-testing-ui/src/monitor-rule-picker.js';

const group = (name:string, id:string, mode:string) => ({
  group_id: id, name, rules: [
    { rule_id: id, name: '规则' + name, judgement_interval: {requirement: mode},
      assertion: {criteria: [{telemetry_id: 'A23', telemetry_name:'电流', op:'equal', value:0}]} },
    { rule_id: id+'-disabled', name: '停用', enabled:false },
  ],
});
const profiles = [
  {profile_id:'A', name:'上电检查', groups:[group('开关','g1','CHECK_ONCE'), group('电源','g2','HOLD')]},
  {profile_id:'B', name:'控制检查', groups:[group('姿态','g1','REACH')]},
];

test('rule picker scopes rows to one profile and keeps compact mode labels and disabled filtering', () => {
  const html = renderToStaticMarkup(React.createElement(MonitorRulePickerDialog, {
    profiles, existingIds:new Set(['g1']), onConfirm() {}, onClose() {},
  }));
  assert.match(html, /上电检查.*控制检查/s);
  assert.equal(html.match(/class="vt-rule-picker-row"/g)?.length,2);
  assert.match(html,/规则开关.*已引用.*电流 = 0.*单次判读.*规则电源.*持续监视/s);
  assert.doesNotMatch(html,/CHECK_ONCE|规则姿态|停用/);
  const entries = ruleCatalog(profiles);
  assert.equal(entries.length,3);
  assert.equal(entries.filter(r => r.search.includes('a23')).length,3);
  assert.equal(entries.find(r => r.search.includes('姿态'))?.profileId,'B');
});

test('picks survive hidden profiles and searches, and duplicate rule IDs become independent copies', () => {
  const entries = ruleCatalog(profiles);
  const choice = new Set([entries[0].key,entries[2].key]);
  const picked = pickMonitorRules(entries, choice, new Set());
  assert.deepEqual(picked.map(r=>[r.sourceProfileId,r.sourceGroupName]), [['A','开关'],['B','姿态']]);
  assert.equal(picked[0].rule.rule_id,'g1');
  assert.notEqual(picked[1].rule.rule_id,'g1');
  assert.notEqual(picked[0].rule.assertion,entries[0].rule.assertion);
  assert.equal(entries[2].rule.rule_id,'g1');
  const copies = pickMonitorRules(entries,choice,new Set(['g1']));
  assert.ok(copies.every(item => item.rule.rule_id !== 'g1'));
  assert.notEqual(copies[0].rule.rule_id,copies[1].rule.rule_id);
});
