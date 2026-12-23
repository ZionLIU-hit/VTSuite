import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { changeProcessRules } from '../packages/vtsuite-testing-ui/src/rule-selection.js';
import { pickAuthorRow, singleStep } from '../packages/vtsuite-testing-ui/src/step-selection.js';
import { StepContextMenu } from '../packages/vtsuite-testing-ui/src/step-context-menu.js';
import { insertProcessRule, validateInlineRules } from '../packages/vtsuite-testing-ui/src/process-rule-editor.js';
import { summarizeMonitoringRules } from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';
import type { Json } from '../packages/vtsuite-testing-ui/src/model.js';

const ids = [...'ABCDEF'];
const batch = { ids: new Set(['D', 'B']), active: 'B', anchor: 'D' };
function fixture() {
  const groups = ['ABC','DEF'].map((group, i) => ({
    group_id: 'g' + i, name: '分组' + i,
    rules: [...group].map(id => ({
      rule_id: id, name: id, assertion: { criteria: [{criterion_id: id + '-assert', telemetry_id: 'T', value: 3}] },
      judgement_interval: { start: { type: 'CONDITION', criteria: [{criterion_id: id + '-start', telemetry_id: 'X'}] } },
    })),
  }));
  const snapshot = {
    profile: {groups}, sourceByRule: {B: {profileName:'原准则', groupName:'温度'}},
    reportByRule: {B: {plot:'always'}, C: {plot:'never'}},
  };
  const guards = ['B','C','D'].map(rule_id => ({rule_id, start_step_id:'s1', end_step_id:'s2'}));
  return {groups, snapshot, rules:summarizeMonitoringRules(snapshot), guards};
}
const order = (groups:Json[]) => summarizeMonitoringRules({profile:{groups}}).map(r => r.id).join('');

test('rule selection shares Step preview, toggling, anchored range and additive range behavior', () => {
  const ctrl = { ctrlKey:true }, shift = { shiftKey:true };
  const first = pickAuthorRow(ids, undefined, 'D', ctrl);
  assert.deepEqual(first.value.ids, new Set('D'));
  const two = pickAuthorRow(ids, first.value, 'B', ctrl);
  assert.deepEqual(two.value.ids, batch.ids);
  assert.deepEqual(pickAuthorRow(ids, two.value, 'B', ctrl).value.ids, new Set('D'));
  assert.deepEqual(pickAuthorRow(ids, first.value, 'D', ctrl).value.ids, new Set());
  assert.deepEqual(pickAuthorRow(ids, undefined, 'C', shift).value.ids, new Set('ABC'));
  assert.deepEqual(pickAuthorRow(ids, two.value, 'A', {...shift,...ctrl}).value.ids, new Set('ABD'));
  const range = pickAuthorRow(ids, two.value, 'E', shift);
  assert.deepEqual(range.value.ids, new Set('BCDE'));
  assert.deepEqual(pickAuthorRow(ids, range.value, 'A', shift).value.ids, new Set('AB'));
  assert.deepEqual(pickAuthorRow(ids, range.value, 'C', {}), { value: singleStep('C'), selecting:false });
});

test('rule copies follow list order, get new IDs, preserve overrides and guards, and delete independently', async () => {
  const {groups, rules, guards, snapshot} = fixture();
  const copy = changeProcessRules(groups,rules,batch,'copy',snapshot,guards)!;
  const all = summarizeMonitoringRules({profile:{groups:copy.groups}, reportByRule:copy.reports, sourceByRule:copy.sources});
  assert.deepEqual(all.map(r=>r.name), ['A','B','C','D','B（副本）','D（副本）','E','F']);
  const [b,d] = all.slice(4,6);
  assert.equal(copy.selection.active,b.id);
  assert.equal(copy.selection.anchor,d.id);
  assert.deepEqual(copy.selection.ids,new Set([b.id,d.id]));
  assert.equal(new Set(all.map(r=>r.id)).size,8);
  assert.equal(b.sourceName,'原准则');
  assert.equal(d.groupName,'分组1');
  assert.deepEqual(b.report, snapshot.reportByRule.B);
  assert.notEqual(b.report,snapshot.reportByRule.B);
  assert.deepEqual(copy.guards.slice(3),[{...guards[0],rule_id:b.id},{...guards[2],rule_id:d.id}]);
  const local = (copy.groups[1].rules as typeof groups[1]['rules'])[1];
  assert.notEqual(local.assertion.criteria[0].criterion_id,'B-assert');
  assert.notEqual(local.judgement_interval.start.criteria[0].criterion_id,'B-start');
  local.assertion.criteria[0].value = 99;
  assert.equal(groups[0].rules[1].assertion.criteria[0].value,3);
  let validated = 0;
  await validateInlineRules({profile:{groups:copy.groups}},async profile=>{validated = profile.groups[0].rules.length;});
  assert.equal(validated,2);
  const removed = changeProcessRules(copy.groups,all,copy.selection,'delete',
    {reportByRule:copy.reports,sourceByRule:copy.sources},copy.guards)!;
  assert.deepEqual(removed.groups,groups);
  assert.deepEqual(removed.guards,guards);
  assert.deepEqual(removed.sources,snapshot.sourceByRule);
  assert.deepEqual(removed.reports,snapshot.reportByRule);
  assert.equal(removed.selection.active,'E');
  assert.deepEqual({groups, rules, guards, snapshot},fixture());
});

test('cross-group moves keep stationary rules in place and reorder only the local snapshot', () => {
  const {groups,rules,guards,snapshot} = fixture();
  for (const [action, expected] of [
    [{direction:-1}, 'BADCEF'], [{direction:1},'ACBEDF'], [{at:0},'BDACEF'], [{at:6},'ACEFBD'],
  ] as const) {
    const result = changeProcessRules(groups,rules,batch,action,snapshot,guards)!;
    assert.equal(order(result.groups),expected);
    assert.deepEqual(result.groups.map(g=>g.group_id),['g0','g1']);
    assert.equal(order([result.groups[0]]).replace(/[BD]/g,''),'AC');
    assert.equal(order([result.groups[1]]).replace(/[BD]/g,''),'EF');
    assert.equal(result.selection,batch);
    assert.deepEqual(result.guards,guards);
    assert.equal(order(groups),'ABCDEF');
  }
  assert.equal(changeProcessRules(groups,rules,singleStep('A'),{direction:-1},snapshot,guards),undefined);
  assert.equal(changeProcessRules(groups,rules,singleStep('C'),{at:3},snapshot,guards),undefined);
  const removed = changeProcessRules(groups,rules,{...batch,ids:new Set(ids)},'delete',snapshot,guards)!;
  assert.equal(removed.selection.active,'');
  assert.deepEqual(removed.guards,[]);
  assert.deepEqual(removed.reports,{});
  assert.deepEqual(removed.sources,{});
});

test('rule menus include batch count, disable boundaries and offer safe blank-area insertion', () => {
  const menu = (blank?:true) => renderToStaticMarkup(React.createElement(StepContextMenu,{
    target:{stepId:'A', trigger:{} as HTMLElement, x:0,y:0,blank},index:0,count:3,selectedCount:2,
    rules:{reference(){},disabled:false},close(){},insertAt(){},duplicate(){},remove(){},reorder(){},
  }));
  assert.match(menu(),/在上方新增规则.*在下方新增规则.*复制 2 条规则.*disabled="">上移 2 条规则.*下移 2 条规则.*删除 2 条规则/s);
  assert.match(menu(true),/新建规则.*引用规则/s);
  assert.doesNotMatch(menu(true),/删除|复制|发令|步骤/);
  const {groups} = fixture();
  const inserted = insertProcessRule(groups,'D',true);
  assert.equal(inserted.groups[1].rules[0], inserted.rule);
  assert.equal(groups[1].rules[0].rule_id,'D');
});
