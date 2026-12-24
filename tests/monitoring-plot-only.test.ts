import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { ProfileEditor } from '../packages/vtsuite-monitoring/src/editor.js';
import { changeMode, criteriaSummary, newProfile, newRule, persistableProfile, plotVariables, plotReport, type Json } from '../packages/vtsuite-monitoring/src/model.js';
import { checkedProcessProfile, inlineRuleCopy } from '../packages/vtsuite-testing-ui/src/process-rule-editor.js';
import { buildSpecificationFromSimpleDraft } from '../packages/vtsuite-testing/src/draft-upsert.js';
import { eventStatus } from '../packages/vtsuite-events/src/presentation.js';

const defs = [{ id: 'H', name: '高度', dataType: 'Double' }, { id: 'S', name: '飞行阶段标志', dataType: 'Enum' }];
function profileWith(rule: Json) {
  const profile = newProfile();
  profile.groups[0].rules = [rule];
  return profile;
}

test('plotting preserves independent comparison and record drafts without persisting inactive options', () => {
  const compare = newRule(defs[0]);
  compare.report = { include: false, plot: 'failure', title: '高度' };
  compare.assertion.criteria[0].target_configured = true;
  compare.assertion.criteria[0].value = 123;
  const recording = changeMode(compare, 'RECORD_CHANGES');
  Object.assign(recording.assertion.criteria[0], { minimum_delta: 3, minimum_event_interval_ms: 500 });
  const plot = changeMode(recording, 'PLOT_ONLY');
  assert.equal(plot.report.plot, 'always');
  assert.equal(plot.report.include, true);
  assert.equal(plot.report.plotLayout, 'separate');
  assert.equal(plot.assertion.criteria[0].minimum_delta, undefined);
  plot.assertion.criteria = plotVariables(defs, plot.assertion.criteria);
  plot.report = { ...plot.report, title: '高度和阶段', plotLayout: 'overlay', stepIds: ['S'] };
  const restored = changeMode(plot, 'RECORD_CHANGES');
  assert.deepEqual(restored.assertion, recording.assertion);
  assert.deepEqual(restored.report, compare.report);
  const judged = changeMode(restored, 'HOLD');
  assert.deepEqual(judged.assertion, compare.assertion);
  const plotted = changeMode(judged, 'PLOT_ONLY');
  assert.deepEqual(plotted.report, plot.report);
  assert.deepEqual(plotted.assertion, plot.assertion);
  const profile = profileWith(plotted);
  const persisted = persistableProfile(profile).groups[0].rules[0];
  assert.deepEqual(persisted, inlineRuleCopy(profile));
  assert.ok(Object.keys(persisted).every(key => !key.startsWith('_')));
  assert.deepEqual(persisted.assertion.criteria.map(criteriaSummary), ['高度', '飞行阶段标志']);
});

test('ordered multi-selection preserves variable keys, filters removed steps and rejects unsupported inputs', () => {
  const old = plotVariables(defs);
  const selected = plotVariables([defs[1], defs[0], defs[1]], old);
  assert.deepEqual(selected.map(c => c.criterion_id), [old[1].criterion_id, old[0].criterion_id]);
  const report = plotReport({ include: false, plot: 'never', stepIds: ['H','S','S'] }, selected.slice(0, 1));
  assert.deepEqual(report, { include:true, plot:'always', stepIds:['S'], plotLayout:'separate' });
  assert.throws(() => plotVariables([{ id:'bad', dataType:'String' }]), /数值或状态/);
  const comparison = newRule();
  comparison.assertion.criteria = [{ calculation:{ method:'SUM', telemetry_ids:['H','S'] } }, {telemetry_id:'H'}];
  const plot = changeMode(comparison, 'PLOT_ONLY');
  assert.deepEqual(plot.assertion.criteria.map((c:Json)=>c.telemetry_id), ['H','S']);
  assert.deepEqual(changeMode(plot,'HOLD').assertion, comparison.assertion);
});

test('both editors reject empty, duplicate, calculated and threshold-bearing plot rows; conditions still require criteria', () => {
  const plot = changeMode(newRule(), 'PLOT_ONLY');
  const profile = profileWith(plot);
  const rows = plotVariables(defs);
  for (const invalid of [[], [rows[0],rows[0]], [{...rows[0],op:'equal'}], [{...rows[0],minimum_delta:1}],
    [{...rows[0],calculation:{method:'SUM'}}], [{...rows[0],criterion_id:''}], [{...rows[0],value_source:'RAW'}]]) {
    plot.assertion.criteria = invalid;
    assert.throws(() => persistableProfile(profile), /绘图/);
    assert.throws(() => checkedProcessProfile(profile), /绘图/);
  }
  plot.assertion.criteria = rows;
  plot.judgement_interval.start.type = 'CONDITION';
  assert.throws(() => checkedProcessProfile(profile), /开始条件/);
  plot.judgement_interval.start.criteria = newRule(defs[0]).assertion.criteria;
  assert.equal(checkedProcessProfile(profile).groups[0].rules[0].report.plot, 'always');
});

test('library and inline forms share the plot controls without comparison, logic or alarm fields', () => {
  const plot = changeMode(newRule(), 'PLOT_ONLY');
  plot.assertion.criteria = plotVariables(defs);
  plot.report.stepIds = ['S'];
  const controller = new MonitorController(async () => { throw Error('unexpected call'); });
  controller.open(profileWith(plot));
  for (const single of [undefined, { onSaveDraft() {} }]) {
    const html = renderToStaticMarkup(React.createElement(ProfileEditor, {
      controller, state:controller.getSnapshot(), single, picker:{definitions:()=>defs,browse(){}},
    }));
    assert.match(html, /仅绘图.*绘图时段.*开始.*结束.*浏览选取绘图变量.*图表标题.*上下分图.*同图叠加/s);
    assert.match(html, /aria-label="飞行阶段标志阶梯线"[^>]*checked/);
    assert.doesNotMatch(html, /新增判据|异常处理|组合逻辑|变化记录|异常确认|数据有效期|仅失败时出图/);
  }
});

test('simplified drafts and monitoring events use the same plot bindings and lifecycle labels', () => {
  const spec = buildSpecificationFromSimpleDraft('model', { name:'飞行测试', monitors:[
    { name:'高度', requirement:'PLOT_ONLY', telemetry:['H','S','H'], stepIds:['S'], plot:'never' },
  ] });
  const snapshot = spec.monitoring_snapshot as Json;
  const rule = checkedProcessProfile(snapshot.profile).groups[0].rules[0];
  assert.equal(rule.assertion.criteria.length, 2);
  assert.deepEqual(rule.report, snapshot.reportByRule[rule.rule_id]);
  assert.equal(rule.report.plot, 'always');
  assert.equal(rule.alarm_action, undefined);
  const details = { evidence: { mode: 'PLOT_ONLY' } };
  assert.equal(eventStatus('JUDGEMENT_CYCLE_STARTED', details), '开始绘图');
  assert.equal(eventStatus('JUDGEMENT_CYCLE_ENDED', details), '结束绘图');
  assert.equal(eventStatus('JUDGEMENT_CYCLE_STARTED'), '判读区间开始');
});
