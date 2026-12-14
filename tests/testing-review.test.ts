import { needsReception, startError, TelemetryStartAlert } from '../packages/vtsuite-testing-ui/src/start-alert.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Review, ReviewDetails } from '../packages/vtsuite-testing-ui/src/review.js';
import { makeSpecification, makeStep, withSteps, type Preflight, type Publication } from '../packages/vtsuite-testing-ui/src/model.js';

const command = { ...makeStep('COMMAND'), step_name: '示例指令',
  payload: { command_id: 'TC_001', parameters: { 采样间隔: 0 } } };
const verdict = { ...makeStep('VERDICT'), step_name: '电压检查',
  dispatch: { mode: 'DELAY', delay_ms: 1250, anchor: 'PREVIOUS_STEP' },
  expectation: { timeout_ms: 10000, atoms: [{ kind: 'STRUCTURED' as const, telemetry_ref: 'test1', op: 'between', lower: 0, upper: 16 }] } };
const draft = { ...withSteps(makeSpecification('fixture', '当前测试'), [command, verdict]), revision: 'local', review_status: 'PENDING_REVIEW' };
const endpoint = { host: '127.0.0.1', port: 50006, mode: 'simulation' };
const frozen = { step_id: command.step_id, compiled_commands: ['TC_001', 'TC_002'].map(command_id =>
  ({ command_id, target_type: 'standard', interface_snapshot: endpoint, wire_hex: 'ABCDEF00' })) };
const preflight: Preflight = { errors: [], warnings: [], frozen_steps: [frozen] };
const release: Publication = { specification_id: draft.specification_id, publication_revision: 1,
  specification: { ...draft, name: '已发布示例' }, frozen_steps: [frozen] };

const render = (props: Partial<React.ComponentProps<typeof Review>>) => renderToStaticMarkup(React.createElement(Review, {
  dirty: false, busy: false, publications: [], onAuthor() {}, onCheck() {}, onApprove() {}, onSelectPublication() {}, onLaunch() {},
  ...props,
}));

test('overview keeps destination details per step and omits duplicate review actions', () => {
  const html = render({ specification: draft, preflight: { ...preflight,
    errors: [{ step_id: verdict.step_id, field: 'expectation/1', message: '操作符 equal 缺少数字 value。' }],
    warnings: [{ message: '监视未启动。' }] } });
  assert.equal(html.match(/<table /g)?.length, 1);
  assert.equal(html.match(/aria-expanded="false"/g)?.length, 2);
  assert.doesNotMatch(html, /发送目标|辅助审阅|打开运行监视|127\.0\.0\.1:50006/);
  assert.match(html, /电压检查.*1.25 s.*test1 在 0 至 16 之间.*请填写有效的数字目标值/);
  assert.match(html, /监视未启动/);
  assert.match(html, /disabled="">批准并固化发布/);
  assert.doesNotMatch(html, /step-[a-z0-9]+|equal|between|DELAY|ABCDEF00|HEX/);
});

test('published views show one status and one set of operations with only their own steps', () => {
  const html = render({ specification: draft, preflight, publication: release, publications: [release] });
  assert.equal(html.match(/class="vt-test-status"/g)?.length, 1);
  assert.match(html, /第 1 版/);
  assert.match(html, /更多操作/);
  assert.match(html, /直接执行/);
  assert.doesNotMatch(html, /当前测试|当前版本已固化|批准并固化发布|重新预检|Rev #|HEX|ABCDEF00/);
  const publishedOnly = render({ publication: release, publications: [release] });
  assert.match(publishedOnly, /已发布示例/);
  assert.doesNotMatch(publishedOnly, /当前草稿/);
});

test('an edited draft cannot reuse a published snapshot or an earlier preflight', () => {
  const html = render({ dirty: true, specification: draft, preflight, publication: release, publications: [release] });
  assert.match(html, /当前测试/);
  assert.doesNotMatch(html, /已发布示例|127\.0\.0\.1:50006|直接执行/);
  assert.match(html, /未保存修改/);
  assert.match(html, /disabled="">批准并固化发布/);
});

test('row details keep parameters, trigger, result formula and encoded bytes available for inspection', () => {
  const step = { ...command, dispatch: { mode: 'CONDITION', timeout_ms: 3000, after_condition_delay_ms: 500, criteria_group: verdict.expectation },
    expectation: { timeout_ms: 15000, stable_for_ms: 100, atoms: [{ kind: 'FORMULA' as const, expression: 'test2 > test1' }] } };
  const html = renderToStaticMarkup(React.createElement(ReviewDetails, { step, index: 0, name: 'TC_001',
    frozen, issues: [], checked: true, showTargets: false }));
  assert.match(html, /等待上限 3 s/);
  assert.equal(html.match(/0\.5 s/g)?.length, 1);
  assert.match(html, /采样间隔<\/dt><dd>0/);
  assert.match(html, /test2 &gt; test1/);
  assert.match(html, /判读时限 15 s/);
  assert.match(html, /连续满足 0.1 s/);
  assert.match(html, /<details[^>]*>.*AB CD EF 00/s);
  assert.doesNotMatch(html, /127\.0\.0\.1|step-[a-z0-9]+/);
});

test('expanded call diagnostics stay on their nested step, even with a missing compiled command', () => {
  const nested = { ...verdict, step_id: 'call-12345', step_name: '子细则判读' };
  const html = render({ specification: draft, preflight: { ...preflight, expanded_steps: [command, nested],
    errors: [{ step_id: nested.step_id, message: '条件触发需要填写判发条件。' }] } });
  assert.match(html, /子细则判读.*阻断/);
  assert.doesNotMatch(html, /call-12345|电压检查/);
});

test('branch commands stay paired to their branch id when compiled results omit an invalid branch', () => {
  const step = { ...makeStep('CONDITIONAL_SINGLE'), payload: {
    conditional_branches: [
      { branch_id: 'one', name: '未找到的分支', payload: { command_id: 'TC_003' } },
      { branch_id: 'two', name: '已找到的分支', payload: { command_id: 'TC_004' } },
    ],
  } };
  const html = renderToStaticMarkup(React.createElement(ReviewDetails, { step, index: 0, name: '2 个分支',
    frozen: { compiled_branches: [{ branch_id: 'two', compiled_commands: [{ command_id: 'TC_004', wire_hex: '0011' }] }] },
    issues: [], checked: true, showTargets: false }));
  assert.doesNotMatch(html.split('已找到的分支')[0], /00 11/);
  assert.match(html.split('已找到的分支')[1], /00 11/);
});

test('missing telemetry reception opens an alert for either way of starting a run', () => {
  assert.ok(needsReception(startError({ code: 'TELEMETRY_NOT_LISTENING' })));
  assert.ok(needsReception(startError(new Error('主动执行前请开始接收遥测。'))));
  assert.ok(!needsReception(startError(new Error('队列项已切换或移除'))));
  const html = renderToStaticMarkup(React.createElement(TelemetryStartAlert, { dismiss() {} }));
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /无法启动执行/);
  assert.match(html, /开始接收遥测/);
});
