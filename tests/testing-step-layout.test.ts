import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { bindPickedTelemetry, makeStep, telemetryAtom, telemetryIdentity, type Step } from '../packages/vtsuite-testing-ui/src/model.js';
import { VariableList } from '../packages/vtsuite-history/src/variable-list.js';
import { ExpectationTimingBar } from '../packages/vtsuite-testing-ui/src/editor-card.js';
import { DispatchTimingBar, StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';

const atom = { ...telemetryAtom({ telemetryId: 'TM_001' }), value: 1 };
const render = (step: Step) => renderToStaticMarkup(React.createElement(StepEditor, {
  step, resources: { protocols: [], bins: [], firmware: [] }, update() {}, browse() {},
  definitions: [{ telemetryId: 'TM_001', sourceId: 'one' }, { telemetryId: 'TM_001', sourceId: 'two' }],
}));

// The editor initially mounts only the timing pill. Exercise each real
// expanded bar separately, including seconds conversion and unlimited limits.
const expanded = {open:true, onClose() {}, update() {}};
const triggerBar = (timeout_ms: number) => renderToStaticMarkup(React.createElement(DispatchTimingBar, {
  ...expanded, dispatch: {mode:'CONDITION', timeout_ms, after_condition_delay_ms:250, criteria_group:{atoms:[atom]}},
}));
const verdictBar = (timeout_ms?: number, stable_for_ms = 0) => renderToStaticMarkup(React.createElement(ExpectationTimingBar, {
  ...expanded, value:{timeout_ms, stable_for_ms, atoms:[atom]},
}));

test('trigger, command and telemetry editors group related fields with their actions', () => {
  const html = render({ ...makeStep('COMMAND'), dispatch: { mode: 'CONDITION', criteria_group: { atoms: [atom] } } });
  assert.match(html, /vt-test-step-identity.*步骤名称.*步型/s);
  assert.match(html, /触发方式.*时间锚点.*vt-timing-summary-pill" aria-expanded="false" aria-controls="[^"]+".*延时 0s · 不限时/s);
  assert.doesNotMatch(html, /class="vt-timing-bar"/);
  assert.match(triggerBar(0), /时间约束.*开始延迟.*连续满足.*满足后延时.*0 表示不限时.*等待上限（s）.*value="0".*数据有效期/s);
  assert.match(html, /data-criterion-group="trigger".*data-criterion-index="0".*data-edit-criterion.*TM_001.*工程值.*=.*1.*移除第 1 条判据/s);
  assert.match(html, /vt-test-action.*指令来源.*发送接口.*封装.*vt-test-payload.*协议指令/s);
  assert.doesNotMatch(html, /标准通道|动力学通道|目标通道/);
  assert.doesNotMatch(html, /<span>遥控协议<|请先选择协议|vt-test-criterion-fields|placeholder="目标值"/);
  assert.match(html, /data-criterion-group="expectation"/);
  assert.match(html, /浏览遥测…/);
  assert.match(html, /浏览协议指令/);
  assert.doesNotMatch(html, /vt-test-shelf/);
  assert.doesNotMatch(html, /<strong>单参数判据|查看编码预览/);
});

test('zero trigger wait is unlimited while saved limits and pure delays retain their times', () => {
  const trigger = (timeout_ms: number) => render({ ...makeStep('COMMAND'), dispatch: {
    mode: 'CONDITION', after_condition_delay_ms: 250, timeout_ms, criteria_group: { atoms: [atom] },
  } });
  assert.match(trigger(0), /延时 0\.25s · 不限时/s);
  assert.match(triggerBar(0), /满足后延时（s）.*?value="0\.25".*?等待上限（s）.*?value="0"/s);
  assert.match(trigger(15000), /延时 0\.25s · 上限 15s/s);
  assert.match(triggerBar(15000), /0 表示不限时.*等待上限（s）.*value="15"/s);
  const delay = render({ ...makeStep('COMMAND'), dispatch: { mode: 'DELAY', delay_ms: 15000 } });
  assert.match(delay, /延时 15s/);
  assert.doesNotMatch(delay.split('data-criterion-group="expectation"')[0], /等待上限|不限时/);
});

test('new, omitted and explicit zero verdict limits allow a continuous satisfaction period', () => {
  assert.match(render(makeStep('VERDICT')), /vt-timing-summary-pill" aria-expanded="false".*不限时 · 连续 0s/s);
  assert.match(verdictBar(), /时间约束.*开始延迟.*0 表示不限时.*判读时限（s）.*value="0".*连续满足.*满足后延时.*数据有效期/s);
  for (const timeout_ms of [undefined, 0]) {
    const html = render({ ...makeStep('COMMAND'), expectation: { timeout_ms, stable_for_ms: 1200, atoms: [atom] } });
    assert.match(html, /不限时 · 连续 1\.2s/s);
    assert.match(verdictBar(timeout_ms,1200), /判读时限（s）.*?value="0".*连续满足（s）.*?value="1\.2"/s);
  }
});

test('branch summaries preserve range, tolerance, counter, formula and accessible removal buttons', () => {
  const html = render({ ...makeStep('CONDITIONAL_SINGLE'), payload: { conditional_branches: [{
    branch_id: 'first', criteria_group: { atoms: [{ ...atom, op: 'between', lower: 1, upper: 2 }] },
    expectation: { atoms: [
      { ...atom, op: 'approximately_equal', tolerance_mode: 'percentage', relative_tolerance: 0.02 },
      { ...atom, op: 'counter_increment', increment: 3 },
      { kind: 'FORMULA', expression: '1 < 2' },
    ] },
  }] } });
  assert.match(html, /分支名称.*删除分支.*分支触发判据.*∈.*\[1, 2\]/s);
  assert.match(html, /分支结果判读.*组合方式.*vt-timing-summary-pill" aria-expanded="false".*不限时 · 连续 0s.*≈.*1 ± 2%.*Δ =.*3/s);
  assert.match(html, /公式.*1 &lt; 2.*报告设置/s);
  assert.match(html, /data-branch-index="0".*data-criterion-group="branch-trigger".*data-edit-criterion.*data-criterion-group="branch-expectation".*data-criterion-index="2"/s);
  assert.equal(html.match(/aria-label="移除第 \d+ 条判据"/g)?.length, 4);
});

test('column dividers restart after formula full-width criteria while all single-parameter operators stay in columns', () => {
  const html = render({ ...makeStep('VERDICT'), expectation: { atoms: [
    atom, atom, atom, { kind: 'FORMULA', expression: '1 < 2' }, atom, atom,
    { ...atom, op: 'between' }, atom, { ...atom, op: 'outside' }, { ...atom, op: 'approximately_equal' }, atom, atom,
  ] } });
  assert.deepEqual(Array.from(html.matchAll(/data-column="([^"]+)"/g), match => match[1]), [
    'left', 'right', 'left', 'full', 'left', 'right', 'left', 'right', 'left', 'right', 'left', 'right',
  ]);
});

test('idle conditions omit individual controls and preserve exact raw values and tolerance', () => {
  const html = render({ ...makeStep('VERDICT'), expectation: { timeout_ms: 1234, stable_for_ms: 15, atoms: [
    { ...atom, op: 'outside', value_source: 'RAW', raw_lower: '0x00', raw_upper: '0xff' },
    { ...atom, op: 'approximately_equal', absolute_tolerance: 0.001 },
    { ...atom, op: 'equal', value_source: 'RAW', raw_target: '18446744073709551615' },
    { ...atom, op: 'counter_increment', increment: 1 },
    { ...atom, op: 'enum_equal', value: '开启' },
  ] } });
  assert.match(html, /时限 1.234s · 连续 0.015s/);
  assert.match(html, /∉.*\[0x00, 0xff\].*≈.*1 ± 0.001.*18446744073709551615.*原码.*Δ =.*对查.*开启/s);
  assert.equal(html.match(/data-edit-criterion/g)?.length, 5);
  assert.doesNotMatch(html, /vt-test-criterion-fields|<datalist/);
});

test('the active blank or ambiguous criterion is bound first without changing its comparison', () => {
  const definition = { identity: { telemetryId: 'TM_001', sourceId: 'b', packetId: '2' } };
  const empty = telemetryAtom({});
  const approx = { ...atom, op: 'approximately_equal', absolute_tolerance: 0.001 };
  const bound = bindPickedTelemetry([empty, approx], [definition], 1);
  assert.equal(bound[0], empty);
  assert.deepEqual(telemetryIdentity(bound[1]), definition.identity);
  assert.equal(bound[1].absolute_tolerance, 0.001);
  assert.equal(bound[1].value, 1);
  const appended = bindPickedTelemetry([bound[1]], [definition], 0);
  assert.equal(appended.length, 2);
  assert.equal(appended[0], bound[1]);
  const active = bindPickedTelemetry([empty, empty], [definition], 1);
  assert.equal(active[0], empty);
  assert.deepEqual(telemetryIdentity(active[1]), definition.identity);
});

test('a row picker replaces the chosen reference, preserves its operator and appends extra picks', () => {
  const prior = { ...atom, value: 3, op: 'greater', telemetry_width_bits: 16 };
  const blank = telemetryAtom({});
  const picked = [{ telemetryId: 'TM_003', sourceId: 's1', packetId: 'p1' },
    { telemetryId: 'TM_003', sourceId: 's1', packetId: 'p2' }];
  const result = bindPickedTelemetry([blank, prior], picked, 1, 'replace');
  assert.equal(result[0], blank);
  assert.equal(result[1].value, 3);
  assert.equal(result[1].op, 'greater');
  assert.equal(result[1].telemetry_width_bits, undefined);
  assert.deepEqual(result.slice(1).map(telemetryIdentity), picked);
  assert.equal(prior.telemetry_width_bits, 16);
});

test('the inline variable list matches all search terms across packet fields', () => {
  const defs = ['工程包', '状态包'].map(packetId => ({ telemetryId: 'TM001', name: '温度',
    packetId, sourceId: 'test', variableName: 'tempA' }));
  const list = renderToStaticMarkup(React.createElement(VariableList<string>, {
    rows: defs.map(d => ({ key: d.packetId, value: d.packetId, id: d.telemetryId, name: d.name,
      detail: d.packetId, search: [d.variableName] })),
    label: '遥测参数', empty: '', selected: new Set(['工程包']), limit: 30, query: '温度 tm00 temp 工程',
    onQuery() {}, onToggle() {}, onAccept() {},
  }));
  assert.match(list, /aria-selected="true".*工程包/s);
  assert.doesNotMatch(list, /状态包/);
});
