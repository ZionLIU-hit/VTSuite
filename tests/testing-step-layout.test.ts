import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { bindPickedTelemetry, makeStep, telemetryAtom, telemetryIdentity, type Step } from '../packages/vtsuite-testing-ui/src/model.js';
import { browserCatalog, TelemetryBrowser } from '../packages/vtsuite-testing-ui/src/telemetry-browser.js';
import { createSearchMatcher } from '../packages/vtsuite-library/src/search/matcher.js';
import { VariableList } from '../packages/vtsuite-history/src/variable-list.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';

const atom = { ...telemetryAtom({ telemetryId: 'TM_001' }), value: 1 };
const render = (step: Step) => renderToStaticMarkup(React.createElement(StepEditor, {
  step, resources: { protocols: [], bins: [], firmware: [] }, update() {}, browse() {},
  definitions: [{ telemetryId: 'TM_001', sourceId: 'one' }, { telemetryId: 'TM_001', sourceId: 'two' }],
}));

test('trigger, command and telemetry editors group related fields with their actions', () => {
  const html = render({ ...makeStep('COMMAND'), dispatch: { mode: 'CONDITION', criteria_group: { atoms: [atom] } } });
  assert.match(html, /vt-test-step-identity.*步骤名称.*步型/s);
  assert.match(html, /触发方式.*延时 0s · 上限 15s.*条件满足后延时.*触发条件等待上限/s);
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
  assert.match(html, /分支结果判读.*组合方式.*结果判读时限.*连续满足时长.*≈.*1 ± 2%.*Δ =.*3/s);
  assert.match(html, /公式.*1 &lt; 2.*报告设置/s);
  assert.match(html, /data-branch-index="0".*data-criterion-group="branch-trigger".*data-edit-criterion.*data-criterion-group="branch-expectation".*data-criterion-index="2"/s);
  assert.equal(html.match(/aria-label="移除第 \d+ 条判据"/g)?.length, 4);
});

test('column dividers restart after full-width criteria, even when the preceding row was unpaired', () => {
  const html = render({ ...makeStep('VERDICT'), expectation: { atoms: [
    atom, atom, atom, { kind: 'FORMULA', expression: '1 < 2' }, atom, atom,
    { ...atom, op: 'between' }, atom, { ...atom, op: 'outside' }, { ...atom, op: 'approximately_equal' }, atom, atom,
  ] } });
  assert.deepEqual(Array.from(html.matchAll(/data-column="([^"]+)"/g), match => match[1]), [
    'left', 'right', 'left', 'full', 'left', 'right', 'full', 'left', 'full', 'full', 'left', 'right',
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
  assert.match(html, /∉.*\[0x00, 0xff\].*≈.*1 ± 0.001.*18446744073709551615.*原码.*Δ =.*枚举.*开启/s);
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

test('offline telemetry selection uses a packet table and floating basket with multi-term matching', () => {
  const defs = ['工程包', '状态包'].map(packetId => ({ telemetryId: 'TM001', name: '温度',
    packetId, sourceId: 'test', variableName: 'tempA' }));
  const dialog = renderToStaticMarkup(React.createElement(TelemetryBrowser, {
    definitions: defs, onClose() {}, onSelect() {},
  }));
  assert.match(dialog, /<dialog.*vt-telemetry-browser.*浏览选取遥测/s);
  assert.match(dialog, /<nav.*全部遥测.*工程包.*状态包.*<table.*编号.*遥测名称.*单位.*变量名.*分包.*来源/s);
  assert.equal((dialog.match(/>TM001<\/button>/g) || []).length, 2);
  assert.match(dialog, /tempA.*工程包.*状态包.*vtm-selection-basket.*尚未添加遥测.*取消.*完成并返回/s);
  assert.doesNotMatch(dialog, /vh-variables|vh-variable-row/);
  const list = renderToStaticMarkup(React.createElement(VariableList<string>, {
    rows: defs.map(d => ({ key: d.packetId, value: d.packetId, id: d.telemetryId, name: d.name,
      detail: d.packetId, search: [d.variableName] })),
    label: '遥测参数', empty: '', selected: new Set(['工程包']), limit: 30, query: '温度 tm00 temp 工程',
    onQuery() {}, onToggle() {}, onAccept() {},
  }));
  assert.match(list, /aria-selected="true".*工程包/s);
  assert.doesNotMatch(list, /状态包/);
});

test('offline browser indexes archive-only fields and all packet bindings independently', () => {
  const data = browserCatalog([
    { id: 'A', name: '温度', variableName: 'TempMain', unit: '℃', packetBindings: [
      {sourceId:'仪器一', packetId:'工程包'}, {sourceId:'仪器二', packetId:'工程包'},
    ] },
    { telemetryId:'B', name:'温度参考', sourceId:'旧档案', packetId:'状态包' },
  ]);
  assert.equal(data.groups.size, 3);
  assert.equal(data.byKey.size, 3);
  const match = createSearchMatcher('温度 工程 仪器二 ℃ main');
  assert.deepEqual(data.rows.filter(row => match(row.fields)).map(row => row.source), ['仪器二']);
  assert.equal(data.rows.find(row => row.id === 'B')?.packet, '状态包');
});

test('step editor places the initial_state checkbox directly in the visible header bar', () => {
  const html = render({ ...makeStep('COMMAND'), initial_state: true });
  assert.match(html, /步骤配置.*vt-step-initial-toggle.*<input type="checkbox"[^>]*checked=""\/>\s*初始状态/s);
});
