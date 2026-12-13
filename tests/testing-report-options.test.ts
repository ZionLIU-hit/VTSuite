import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { addReportVariables, ReportSettings } from '../packages/vtsuite-library-ui/src/judgement-output.js';
import { companionMonitoring } from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';
import { makeSpecification, makeStep, type Expectation, type Step } from '../packages/vtsuite-testing-ui/src/model.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';

const expectation: Expectation = { atoms: [{ kind: 'STRUCTURED', telemetry_ref: 'A', op: 'equal', value: 12 }] };
const renderStep = (step: Step) => renderToStaticMarkup(React.createElement(StepEditor, {
  step, update() {}, browse() {}, resources: { protocols: [], bins: [], firmware: [] }, definitions: [],
}));

test('report options are collapsed, apply to judgements only, and leave old steps intact', () => {
  const step = { ...makeStep('VERDICT'), dispatch: { mode: 'CONDITION', criteria_group: expectation }, expectation };
  const before = structuredClone(step);
  const html = renderStep(step);
  assert.equal(html.split('报告设置').length, 2);
  assert.match(html, /<details(?![^>]* open)[^>]*><summary[^>]*>报告设置/);
  assert.match(html, /<option value="failure" selected="">仅失败时出图/);
  assert.match(html, /前置时间（s）<input[^>]*value="5"/);
  assert.match(html, /后置时间（s）<input[^>]*value="5"/);
  assert.match(html, /叠加对比曲线.*只用于同图对比，不参与判读/);
  assert.deepEqual(step, before);
  assert.doesNotMatch(renderStep({ ...makeStep('COMMAND'), dispatch: step.dispatch }), /报告设置/);
});

test('each conditional branch keeps its own result settings without changing the trigger', () => {
  const html = renderStep({ ...makeStep('CONDITIONAL_SINGLE'), payload: { conditional_branches: [
    { branch_id: 'x', criteria_group: expectation, expectation: { ...expectation, report: { plot: 'always', beforeSec: 0, afterSec: 2.5 } } },
    { branch_id: 'y', criteria_group: expectation, expectation: { ...expectation, report: { plot: 'never' } } },
  ] } });
  assert.equal(html.split('报告设置').length, 3);
  assert.match(html, /<option value="always" selected="">始终出图/);
  assert.match(html, /<option value="never" selected="">不出图/);
  assert.match(html, /前置时间（s）<input[^>]*value="0"/);
  assert.match(html, /后置时间（s）<input[^>]*value="2.5"/);
});

test('reference curves use source and packet identities and never store a live value or full definition', () => {
  const def = { identity: { sourceId: 'source-A', packetId: 'data', telemetryId: 'temperature' },
    value: 17, raw: 18, name: '温度', unit: '℃' };
  const picked = addReportVariables([], [def, def, {}, { ...def, identity: { ...def.identity, sourceId: 'source-B' } }]);
  assert.equal(picked.length, 2);
  assert.deepEqual(picked[0], { ...def.identity, name: def.name, unit: def.unit });
  const html = renderToStaticMarkup(React.createElement(ReportSettings, { value: { variables: picked }, onChange() {} }));
  assert.match(html, /移除对比曲线 温度 · temperature/);
  assert.doesNotMatch(html, /source-A|source-B/);
});

test('the authored report override stays with its monitor rule when the same rule spans multiple stages', () => {
  const profile = { profile_id: 'p', groups: [{ rules: [
    { rule_id: 'global', report: { plot: 'always' } },
    { rule_id: 'phase', report: { plot: 'never' } },
  ] }] };
  const spec = { ...makeSpecification('model'), monitoring_snapshot: {
    profile_id: 'p', reportByRule: { phase: { plot: 'failure', title: '阶段曲线' } },
    step_scoped_guards: ['s1','s2'].map(step => ({ rule_id: 'phase', start_step_id: step, end_step_id: step })),
  } };
  const monitoring = companionMonitoring(spec, [profile]);
  assert.deepEqual(monitoring.globalRules[0].report, { plot: 'always' });
  assert.deepEqual(monitoring.rules.find(r => r.id === 'phase')?.report, spec.monitoring_snapshot.reportByRule.phase);
  assert.equal(monitoring.stages.length, 2);
  assert.equal(profile.groups[0].rules[1].report.plot, 'never');
});
