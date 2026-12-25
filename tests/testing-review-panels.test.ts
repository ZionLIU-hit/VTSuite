import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { makeSpecification, makeStep, withSteps, type Publication } from '../packages/vtsuite-testing-ui/src/model.js';
import { Review } from '../packages/vtsuite-testing-ui/src/review.js';

const steps = [makeStep('VERDICT'), makeStep('VERDICT')];
const snapshot = (name: string) => ({
  profile: { groups: [{ name: '状态组', rules: [
    { rule_id: 'r1', name, judgement_interval: { requirement: 'REACH' }, timing: { continuous_satisfaction_ms: 1500 },
      assertion: { criteria: [{ telemetry_name: '信号电压', telemetry_id: 'TM_V', op: 'greater_equal', value: 12 }] } },
    { rule_id: 'r2', name: '备用通道', enabled: false, judgement_interval: { requirement: 'CHECK_ONCE' } },
  ] }] },
  step_scoped_guards: [{ rule_id: 'r1', start_step_id: steps[0].step_id, end_step_id: steps[1].step_id }],
});
const draft = { ...withSteps(makeSpecification('fixture', '示例'), steps), revision: 'rev1',
  review_status: 'PENDING_REVIEW', monitoring_snapshot: snapshot('当前规则'),
  telemetry_interruption_warning: { enabled: true, timeout_ms: 3000 } };
const render = (props: Partial<React.ComponentProps<typeof Review>>) => renderToStaticMarkup(React.createElement(Review, {
  dirty: false, busy: false, publications: [], onAuthor() {}, onCheck() {}, onApprove() {}, onSelectPublication() {}, onLaunch() {},
  ...props,
}));

test('review shows one scrollable tab panel at a time and keeps the preflight gate', () => {
  const html = render({ specification: draft, preflight: { errors: [{ message: '检查未通过' }], warnings: [], frozen_steps: [] } });
  assert.match(html, /role="tablist" aria-label="审核视图"/);
  assert.match(html, /role="tab"[^>]+aria-selected="true"[^>]*>执行步骤 <small>2/);
  assert.match(html, /role="tab"[^>]+aria-selected="false"[^>]*>过程判读 <small>2/);
  const panels = html.match(/<div role="tabpanel"[^>]+>/g) ?? [];
  assert.equal(panels.length, 2);
  assert.doesNotMatch(panels[0], /hidden/);
  assert.match(panels[1], /hidden/);
  assert.ok(panels.every(p => p.includes('vt-test-table-scroll')));
  assert.match(html, /disabled="">批准并固化发布/);
  assert.match(html, /中断提醒 3 s/);
  const monitor = html.slice(html.indexOf(panels[1]));
  assert.match(monitor, /vt-review-monitoring.*当前规则.*第 1–2 步.*连续满足 1.5s.*信号电压 ≥ 12/);
  assert.match(monitor, /信号电压 ≥ 12.*vt-criterion-id.*TM_V/);
  assert.match(monitor, /备用通道.*已禁用.*单次判读/);
  assert.doesNotMatch(monitor, /vt-test-review-steps|<button|<input|<select/);
});

test('read-only review uses the frozen rules, not the editable draft', () => {
  const publication: Publication = { specification_id: draft.specification_id, publication_revision: 3,
    specification: draft, monitoring_snapshot: snapshot('固化规则'), frozen_steps: [] };
  const html = render({ publication, publications: [publication], browsing: true });
  assert.match(html, /固化规则/);
  assert.doesNotMatch(html, /当前规则|批准并固化发布/);
});

test('a telemetry interruption warning remains visible even with no process rules', () => {
  const html = render({ specification: { ...draft, monitoring_snapshot: undefined } });
  assert.match(html, /中断提醒 3 s/);
  assert.match(html, /过程判读 <small>0.*当前细则未配置过程判读规则/);
  assert.equal(html.match(/<table /g)?.length, 1);
});

test('many telemetry variables in a process rule render in a compact grid with folded overflow', () => {
  const criteria = Array.from({ length: 12 }, (_, i) => ({
    telemetry_name: `陀螺${i + 1}安装补偿量`, telemetry_id: `ZDYK${String(i + 1).padStart(4, '0')}`,
  }));
  const spec = {
    ...draft,
    monitoring_snapshot: {
      profile: { groups: [{ name: '标定', rules: [{
        rule_id: 'plot1', name: '标定结果', judgement_interval: { requirement: 'PLOT_ONLY' },
        assertion: { criteria },
      }] }] },
    },
  };
  const html = render({ specification: spec });
  const monitor = html.slice(html.indexOf('vt-review-monitoring'));
  assert.match(monitor, /vt-monitor-criteria-grid/);
  assert.match(monitor, /vt-monitor-criteria-more.*展开其余 6 项（共 12 项）/);
  assert.match(monitor, /is-scrollable/);
  assert.doesNotMatch(monitor, /<button|<input|<select/);
});
