import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ProcessRuleEditor, checkedProcessProfile, processDraft} from '../packages/vtsuite-testing-ui/src/process-rule-editor.js';
import {summarizeMonitoringRules} from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';

test('a direct process rule uses the common editor without library save or group controls', () => {
  const html = renderToStaticMarkup(React.createElement(ProcessRuleEditor, {
    definitions:[],validate:async()=>{},commit(){},close(){},
  }));
  assert.match(html,/新建过程判读规则.*判读时机与约束.*判读内容.*新增判据.*应用到细则/s);
  assert.match(html, /启用此规则.*关闭新建过程判读规则.*基本信息.*判读时机与约束.*新增判据.*遥测变量.*暂无判据.*报告设置/s);
  assert.doesNotMatch(html,/另存为|新增分组|监视准则编辑器/);
  const profile = processDraft();
  assert.throws(()=>checkedProcessProfile(profile),/新增判据/);
  const draft = profile.groups[0].rules[0];
  draft.assertion.criteria.push({telemetry_id:'A',value:18.5,op:'equal'});
  draft.judgement_interval.start.type='CONDITION';
  assert.throws(()=>checkedProcessProfile(profile),/开始条件/);
  draft.judgement_interval.start.criteria.push({telemetry_id:'B',op:'counter_increment',increment:1});
  draft._comparison = {};
  assert.equal(checkedProcessProfile(profile).groups[0].rules[0]._comparison,undefined);
});

test('editing a reference preserves rule identity and report options without touching source criteria', () => {
  const profile = processDraft();
  const rule = profile.groups[0].rules[0];
  rule.assertion.criteria.push({telemetry_id:'A',op:'greater',value:1});
  const original = summarizeMonitoringRules({profile,reportByRule:{[rule.rule_id]:{plot:'never'}}})[0];
  const local = processDraft(original);
  local.groups[0].rules[0].assertion.criteria[0].value = 2;
  const edited = checkedProcessProfile(local).groups[0].rules[0];
  assert.equal(edited.rule_id,rule.rule_id);
  assert.equal(edited.report.plot,'never');
  assert.equal(edited.assertion.criteria[0].value,2);
  assert.equal(rule.assertion.criteria[0].value,1);
  assert.equal(rule.report,undefined);
});
