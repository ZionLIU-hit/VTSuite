import {RuleScope} from '../packages/vtsuite-testing-ui/src/phase-outline.js';
import {TestingController} from '../packages/vtsuite-testing-ui/src/controller.js';
import {makeSpecification} from '../packages/vtsuite-testing-ui/src/model.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ProcessRuleEditor, checkedProcessProfile, processDraft, insertProcessRule, inlineRuleCopy, validateInlineRules} from '../packages/vtsuite-testing-ui/src/process-rule-editor.js';
import {summarizeMonitoringRules} from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';

test('a new row uses the inline editor without a rule modal', () => {
  const profile = processDraft();
  const existing = summarizeMonitoringRules({profile})[0];
  const html = renderToStaticMarkup(React.createElement(ProcessRuleEditor, {
    existing, definitions:[],commit(){},onSaveDraft(){},
  }));
  assert.match(html, /vtsm-inline-rule.*启用此规则.*规则名称.*判读时机与约束.*遥测变量.*暂无判据.*新增判据.*浏览遥测.*报告设置/s);
  assert.doesNotMatch(html,/<dialog|应用到细则|另存为|新增分组|监视准则编辑器/);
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
    existing, definitions:[],commit(){},onSaveDraft(){},
  }));
  assert.match(html,/vtsm-inline-rule.*启用此规则.*规则名称.*判读模式.*判读时机与约束.*判读内容.*报告设置/s);
  assert.doesNotMatch(html,/<dialog|应用到细则|编辑规则|另存为/);
});

test('phase scope appears once before timing constraints in the inline editor', () => {
  const existing = summarizeMonitoringRules({profile:processDraft()})[0];
  const html = renderToStaticMarkup(React.createElement(ProcessRuleEditor, {
    existing, definitions:[], phaseBound:true, commit(){}, onSaveDraft(){},
    schedule:React.createElement(RuleScope,{phases:[{phase_id:'p',name:'准备'}],binding:{phase_id:'p',end_mode:'PHASE_END'},change(){}}),
  }));
  assert.match(html,/基本信息.*判读时机与约束.*起始阶段.*进入后延迟.*结束方式.*时间约束.*判读内容/s);
  assert.equal(html.split('aria-label="起始阶段"').length, 2);
  assert.doesNotMatch(html,/vtsm-interval-line/);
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

test('empty and consecutive insertions produce distinct unsaved rules and validate untouched rows', async () => {
  const first = insertProcessRule([], '');
  const second = insertProcessRule(first.groups, first.rule.rule_id);
  assert.deepEqual(second.groups[0].rules, [first.rule, second.rule]);
  assert.notEqual(first.rule.rule_id, second.rule.rule_id);
  assert.notEqual(first.rule.name, second.rule.name);
  assert.notEqual(first.rule.assertion, second.rule.assertion);
  assert.equal(first.groups[0].rules.length, 1);
  await assert.rejects(validateInlineRules({profile:{groups:second.groups}},async()=>{}),/新增判据/);
});

test('insert after the selection in its group without changing a referenced profile', () => {
  const source = [{group_id:'A',rules:[{rule_id:'a'}]}, {group_id:'B',rules:[{rule_id:'b'},{rule_id:'c'}]}];
  const {groups, rule} = insertProcessRule(source,'b');
  assert.equal(groups[0], source[0]);
  assert.equal(groups[1].group_id,'B');
  assert.deepEqual(groups[1].rules,[source[1].rules[0],rule,source[1].rules[1]]);
  assert.deepEqual(source[1].rules,[{rule_id:'b'},{rule_id:'c'}]);
});

test('the embedded rule editor shares step sizing without restyling standalone monitoring dialogs', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../packages/vtsuite-testing-ui/src/step-config.css', import.meta.url), 'utf8');
  const selectors = css.split('\n').filter(line => line.includes('.vtsm-'));
  assert.ok(selectors.length > 0);
  for (const line of selectors) assert.match(line, /\.vt-test-inspector-body\b.*\.vtsm-/, line);
  assert.match(css, /\.vt-test-step-identity[^{}]+\{[^}]*min-height:\s*var\(--step-control-height\)/);
  assert.match(css, /\.vtsm-dialog :is\(input[^{}]+\{[^}]*min-height:\s*var\(--step-control-height\)/);
  assert.match(css, /\.vtsm-rule-form\s*\{[^}]*--label-width:\s*var\(--step-label\)/);
  assert.match(css, /\.vtsm-criteria-scroll\s*\{[^}]*height:\s*auto/);
});

test('start and end conditions render clickable summaries without edit buttons or a modal', () => {
  const profile = processDraft();
  const interval = profile.groups[0].rules[0].judgement_interval;
  const defs = [{id:'T80',name:'状态',dataType:'UInt8'}, {id:'T90',name:'计数',dataType:'UInt16'}];
  interval.start = {...interval.start, type:'CONDITION', logic:'OR',
    criteria:[{criterion_id:'a',telemetry_id:'T80',telemetry_name:'状态',op:'between',lower:5,upper:15}]};
  interval.end = {...interval.end, type:'CONDITION',
    criteria:[{criterion_id:'b',telemetry_id:'T90',telemetry_name:'计数',op:'counter_increment',increment:3,increment_mode:'exact'}]};
  const existing = summarizeMonitoringRules({profile})[0];
  const html = renderToStaticMarkup(React.createElement(ProcessRuleEditor, {
    existing, definitions:defs, commit(){}, onSaveDraft(){},
  }));
  assert.match(html,/开始延迟.*进入窗口/s);
  assert.doesNotMatch(html, /<dialog|编辑条件|保存条件|vtsm-inline-condition/);
  assert.match(html,/开始方式.*结束方式.*开始判据.*新增开始条件.*vtsm-boundary-table.*开始条件列表.*vt-condition-read.*状态.*T80.*删除开始条件 1/s);
  assert.match(html,/结束判据.*新增结束条件.*结束条件列表.*vt-condition-read.*计数.*T90.*删除结束条件 1/s);
});

test('inline condition edits keep partial values editable, validate before saving and preserve raw targets', async () => {
  const profile = processDraft(), rule = profile.groups[0].rules[0];
  rule.assertion.criteria.push({telemetry_id:'T80',op:'greater',value:1});
  const defs = [{id:'T80', name:'状态',dataType:'UInt8'}];
  const {start,end} = rule.judgement_interval;
  const initial = {criterion_id:'a', telemetry_id:'T80',op:'equal',_editingCondition:true,_input_value:'0x'};
  start.type = end.type = 'CONDITION';
  start.criteria.push(initial);
  end.criteria.push({...initial,criterion_id:'b',op:'counter_increment',increment_mode:'exact',_input_value:'3'});
  const invalid = inlineRuleCopy(profile,defs);
  await assert.rejects(validateInlineRules(structuredClone({profile:{groups:[{rules:[invalid]}]}}),
    async()=>assert.fail('invalid condition sent for approval')), /开始条件第 1 项.*十六进制/);
  start.type='IMMEDIATE';
  assert.deepEqual(inlineRuleCopy(profile,defs).judgement_interval.start.criteria,[]);
  start.type='CONDITION';
  initial._input_value='0x80';
  const valid = inlineRuleCopy(profile,defs);
  assert.equal(valid.judgement_interval.start.criteria[0].raw_target,'0x80');
  assert.equal(valid.judgement_interval.end.criteria[0].increment,3);
  assert.doesNotMatch(JSON.stringify(valid),/_input_|_editingCondition/);
  assert.equal(start.criteria[0]._input_value,'0x80');
  assert.equal(start.criteria[0].raw_target,undefined);
});

test('inline assertion drafts keep incomplete input out of saved criteria and normalize valid edits',async()=>{
  const profile=processDraft(),rule=profile.groups[0].rules[0];
  const defs=[{id:'A',name:'电流',dataType:'UInt8'}];
  const input={criterion_id:'c',telemetry_id:'A',op:'between',_input_lower:'2',_input_upper:'',_editingCondition:true};
  rule.assertion.criteria=[input];
  const invalid=inlineRuleCopy(profile,defs);
  await assert.rejects(validateInlineRules(structuredClone({profile:{groups:[{rules:[invalid]}]}}),
    async()=>assert.fail('invalid assertion reached runtime')),/判读内容第 1 项.*上下限/);
  input._input_upper='8';
  const clean=inlineRuleCopy(profile,defs);
  assert.equal(clean.assertion.criteria[0].lower,2);
  assert.equal(clean.assertion.criteria[0].upper,8);
  assert.doesNotMatch(JSON.stringify(clean),/_input_|_editingCondition/);
  assert.equal(input._input_lower,'2');
});
