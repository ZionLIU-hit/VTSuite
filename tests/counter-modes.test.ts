import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { counterChoice, modeForChoice, sampleText } from '../packages/vtsuite-monitoring/src/counter.js';
import { criterionView } from '../packages/vtsuite-monitoring/src/criterion-view.js';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { ProfileEditor } from '../packages/vtsuite-monitoring/src/editor.js';
import { criteriaSummary, newCriterion, newProfile, newRule, normalizeCriterion, switchOperand, type Json } from '../packages/vtsuite-monitoring/src/model.js';
import { buildSpecificationFromSimpleDraft } from '../packages/vtsuite-testing/src/draft-upsert.js';
import { summarizeCriteriaGroup } from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';
import { counterAtom, describeExpectation, telemetryAtom, type Atom } from '../packages/vtsuite-testing-ui/src/model.js';
import { ExpectationEditor, RowEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';

const definition = { id: 'TM_01', name: '启动计数', dataType: 'UInt8' };
const old = { ...telemetryAtom(definition), op: 'counter_increment', increment: 7, counter_increment: 7 };

function stepHtml(atom: Atom, group: string) {
  return renderToStaticMarkup(React.createElement(RowEditor.Provider, {
    value: { editing: { group, index: 0 }, edit() {}, definitions: [definition] },
  }, React.createElement(ExpectationEditor, {
    expectation: { atoms: [atom] }, update() {}, definitions: [definition], groupKey: group, criteriaOnly: group === 'trigger',
  })));
}

function profileHtml(value: Json, which: string) {
  const profile = newProfile(), rule = newRule(definition);
  profile.groups[0].rules.push(rule);
  rule.assertion.criteria = [value];
  const c = new MonitorController(async () => { throw Error('unexpected call'); });
  const criterion = { index: 0, which, ruleId: rule.rule_id, value };
  const boundary = which === 'assertion' ? undefined : { which, value: { logic: 'AND', criteria: [value] } };
  c.patch({ editor: { profile, selected: rule.rule_id, criterion, boundary } });
  return renderToStaticMarkup(React.createElement(ProfileEditor, {
    controller: c, state: c.getSnapshot(), picker: { definitions: () => [definition], browse() {} },
  }));
}

test('counter dropdown binds trigger, expectation, start/end and assertion to the same three modes', () => {
  for (const mode of ['any', 'none', 'exact'] as const) {
    const choice = counterChoice(mode);
    assert.equal(modeForChoice(choice), mode);
    const atom = counterAtom(old, mode);
    const value = normalizeCriterion({ ...newCriterion(definition), op: atom.op, increment_mode: mode,
      increment: 7, counter_increment: 7, _input_value: '7' }, false, definition);
    for (const criterion of [atom, value]) {
      assert.equal(criterion.op, 'counter_increment');
      assert.equal(criterion.value_source, 'RAW');
      assert.equal(criterion.increment_mode, mode);
      assert.equal(criterion.increment, mode === 'exact' ? 7 : undefined);
      assert.equal('counter_increment' in criterion, false);
      if (mode !== 'exact') assert.equal('increment' in criterion, false);
    }
    assert.deepEqual(normalizeCriterion(value, false, definition), value);
    const label = mode === 'any' ? '计数增加' : mode === 'none' ? '计数不增加' : '计数增加 7';
    assert.equal(criteriaSummary(value), '启动计数 ' + label);
    assert.equal(summarizeCriteriaGroup({ criteria: [value] }), '启动计数 ' + label);
    const text = describeExpectation({ atoms: [atom] }).join(' ');
    assert.ok(text.includes(mode === 'any' ? 'Δ > 0' : mode === 'none' ? 'Δ = 0' : 'Δ = 7'));
    assert.equal(sampleText({ ...value, actual_value: 0 }, '计算值', true), 'ΔTM_01=0（' + label + '）');
    const calculation = switchOperand({ value }, 'SUM');
    assert.equal(calculation.value.increment_mode, undefined);
    assert.equal(switchOperand(calculation, 'SINGLE').value.increment_mode, mode);
    for (const html of [stepHtml(atom, 'trigger'), stepHtml(atom, 'expectation'),
      ...['assertion', 'start', 'end'].map(which => profileHtml(value, which))]) {
      assert.match(html, /计数增加.*计数不增加.*精确增加 N/s);
      assert.match(html, new RegExp('<option[^>]*value="' + choice + '"[^>]*selected=""'));
      assert.equal(html.includes('增加次数'), mode === 'exact');
    }
    assert.match(profileHtml(value, 'assertion'), /启动计数<small class="vtsm-variable-id"> · TM_01<\/small>.*vtsm-chip.*启动计数<small class="vtsm-variable-id"> · TM_01<\/small>/s);
  }
  assert.match(stepHtml(old, 'trigger'), /增加次数.*value="7"/s);
  assert.throws(() => normalizeCriterion({ ...newCriterion(definition), op: old.op, increment_mode: 'other' }), /计数/);
  assert.throws(() => normalizeCriterion({ ...newCriterion(definition), op: old.op, increment_mode: 'none' }, false, { dataType: 'Float32' }), /无符号/);
});

test('simple drafts preserve exact counts and remove stale targets from any and none', () => {
  const exact = { telemetry: 'A', op: 'counter_increment', counterIncrement: 7 };
  const spec: Json = buildSpecificationFromSimpleDraft('M', {
    name: '计数试验',
    steps: [{ name: '检查', trigger: { ...exact, incrementMode: 'any' }, expect: [exact, { ...exact, increment_mode: 'none' }] }],
    monitors: [{ ...exact, name: '计数不增加', increment_mode: 'none', value: 5 }, { ...exact, name: '增加七次' }],
  });
  const { dispatch, expectation } = spec.steps[0];
  const rules = spec.monitoring_snapshot.profile.groups[0].rules;
  for (const c of [expectation.atoms[0], rules[1].assertion.criteria[0]]) {
    assert.equal(c.increment, 7);
    assert.equal(c.increment_mode, 'exact');
  }
  for (const c of [dispatch.criteria_group.atoms[0], expectation.atoms[1], rules[0].assertion.criteria[0]]) {
    assert.equal(c.op, 'counter_increment');
    assert.equal(c.increment_mode, c === dispatch.criteria_group.atoms[0] ? 'any' : 'none');
    assert.equal(c.value_source, 'RAW');
    for (const key of ['increment', 'counter_increment', 'value']) assert.equal(key in c, false);
  }
  assert.throws(() => buildSpecificationFromSimpleDraft('M', { name: '无效', monitors: [{ ...exact, name: '无效', counterIncrement: 0 }] }), /正整数/);
});

test('criterion names include IDs, fall back to saved names, and never replace calculation bindings', () => {
  const calc = { calculation: { method: 'SUM', telemetry_ids: ['TM_01', 'B'] }, op: 'equal', value: 2 };
  const view = criterionView(calc, [definition]);
  assert.equal(view.name, '启动计数、B');
  assert.equal(view.detail, 'TM_01');
  assert.equal(view.summary, '求和(启动计数, B) = 2');
  assert.deepEqual(calc.calculation.telemetry_ids, ['TM_01', 'B']);
  assert.equal(criterionView(newCriterion(definition), []).name, '启动计数');
  assert.equal(criterionView({ telemetry_id: 'A' }, []).detail, '');
});
