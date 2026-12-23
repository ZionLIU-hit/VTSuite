import {TestingController} from '../packages/vtsuite-testing-ui/src/controller.js';
import {makeSpecification} from '../packages/vtsuite-testing-ui/src/model.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ProcessRuleEditor, checkedProcessProfile, processDraft, inlineRuleCopy, validateInlineRules} from '../packages/vtsuite-testing-ui/src/process-rule-editor.js';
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

test('an existing process rule opens in the pane with no modal or second apply action', () => {
  const profile = processDraft();
  const existing = summarizeMonitoringRules({profile})[0];
  const html = renderToStaticMarkup(React.createElement(ProcessRuleEditor,{
    existing, definitions:[],validate:async()=>{},commit(){},close(){},onSaveDraft(){},
  }));
  assert.match(html,/vtsm-inline-rule.*启用此规则.*规则名称.*判读模式.*判读时机与约束.*判读内容.*报告设置/s);
  assert.doesNotMatch(html,/<dialog|应用到细则|编辑规则|另存为/);
});

test('inline validation protects draft saves, leaves library originals intact, and ignores removed rules',async()=>{
  const source = processDraft();
  const original = summarizeMonitoringRules({profile:source})[0];
  const edited = processDraft(original);
  const rule = edited.groups[0].rules[0];
  rule.name = '状态确认';
  rule._comparison = [];
  const profile = processDraft();
  const copy = inlineRuleCopy(edited);
  profile.groups[0].rules.push(copy);
  const draft = {...makeSpecification('demo'),monitoring_snapshot:{profile}};
  let saved = 0, validated = 0;
  const c = new TestingController(async (_,method,args)=>{
    if (method==='test.spec.list') return {specifications:[]};
    if (method==='test.publish.list') return {publications:[]};
    assert.equal(method,'test.spec.saveDraft');
    saved++;
    return {specification:args.specification};
  },async()=>{throw Error('unexpected action')},(_,snapshot)=>validateInlineRules(snapshot,async p=>{
    validated++;
    assert.equal(p.groups[0].rules.length,1);
    assert.equal(p.groups[0].rules[0].name,'状态确认');
    if(validated===1) throw Error('遥测绑定不完整');
  }));
  c.selectModel('demo');
  c.patch({draft, dirty:true});
  await c.save();
  assert.match(c.getSnapshot().error,/状态确认.*新增判据/s);
  assert.equal(saved,0);
  rule.assertion.criteria.push({telemetry_id:'A',op:'greater',value:2});
  profile.groups[0].rules[1] = inlineRuleCopy(edited);
  await c.save();
  assert.match(c.getSnapshot().error,/遥测绑定不完整/);
  assert.equal(saved,0);
  await c.save();
  assert.equal(saved,1);
  assert.equal(copy._comparison,undefined);
  assert.equal(original.raw.name,'新监视规则');
  profile.groups[0].rules.pop();
  await validateInlineRules({profile},async()=>{throw Error('removed rule')});
});
