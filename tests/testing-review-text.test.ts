import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeExpectation, makeStep, preflightIssue, preflightText, summarizeDispatch, summarizeExpectation,
  type Atom, type Expectation,
} from '../packages/vtsuite-testing-ui/src/model.js';

const group: Expectation = {
  logic: 'AND',
  atoms: [
    { kind: 'STRUCTURED', telemetry_ref: 'test1', op: 'greater_equal', value: 0 },
    { kind: 'STRUCTURED', telemetry_ref: { sourceId: 'abc', packetId: '1', telemetryId: 'test2' },
      op: 'between', lower: -1, upper: 2.5 },
    { kind: 'STRUCTURED', telemetry_ref: 'abc/1/test3', value_source: 'RAW', op: 'outside',
      raw_lower: '0x00', raw_upper: '0xff', lower: 1, upper: 9 },
    { kind: 'STRUCTURED', telemetry_ref: 'test4', op: 'between', lower: 0 },
  ],
};

test('criteria use inclusive engineering bounds, exact raw literals and a visible missing limit', () => {
  assert.equal(summarizeExpectation(group), '全部满足 · 4 条判据');
  assert.equal(summarizeExpectation({ ...group, logic: 'OR' }), '任一满足 · 4 条判据');
  assert.match(summarizeExpectation({ atoms: group.atoms?.slice(0, 2) }), /全部满足.*test1 不小于 0.*test2 在 -1 至 2.5 之间/);
  const summary = describeExpectation(group).join('，');
  assert.doesNotMatch(summary, /greater_equal|between|outside|abc|&&/);
  assert.match(summary, /满足以下全部条件.*test1 不小于 0.*test2 在 -1 至 2.5 之间（含两端）/);
  assert.match(summary, /test3 的原码 小于 0x00 或大于 0xff/);
  assert.match(summary, /test4 在 0 至 待填写/);
  assert.equal(describeExpectation({ ...group, logic: 'OR' })[0], '满足以下任一条件');
  assert.equal(describeExpectation({ atoms: [], criteria: group.atoms }).length, 5);
  assert.deepEqual(describeExpectation(null), []);
});

test('tolerance, enumerations and counter increment keep their distinct semantics', () => {
  const rules: Atom[] = [
    { kind: 'STRUCTURED', telemetry_ref: 'A', op: 'approximately_equal', value: 1.25,
      tolerance_mode: 'absolute_and_percentage', absolute_tolerance: 0.15, relative_tolerance: 0.029 },
    { kind: 'STRUCTURED', telemetry_ref: 'B', op: 'enum_equal', enum_label: '正常', value: 0 },
    { kind: 'STRUCTURED', telemetry_ref: 'C', op: 'counter_increment', increment: 2 },
  ];
  const lines = describeExpectation({ atoms: rules });
  assert.match(lines[1], /1.25.*绝对容差 0.15 加 相对容差 2.9%/);
  assert.match(lines[2], /正常（0）/);
  assert.match(lines[3], /计数增加 2/);
});

test('formula overview names inputs, detail retains precise expression and sample references', () => {
  const expression = 'abs(TM.X.value - TM.X.pre1) <= 1e-5 && (a[0].raw == 0xFE || B.baseline != 0)';
  const rules: Expectation = { atoms: [{ kind: 'FORMULA', expression }] };
  const before = JSON.stringify(rules);
  assert.equal(summarizeExpectation(rules), '公式判读 · TM.X、a[0]、B');
  const [detail] = describeExpectation(rules);
  assert.ok(detail.includes(expression));
  assert.match(detail, /非零.*\n.*\n.*当前工程值.*前第 1 条有效样本.*当前原码.*发令前基线/);
  assert.equal(JSON.stringify(rules), before);
  const routed = describeExpectation({ atoms: [
    { kind: 'FORMULA', expression: '`udp-a/packet/test`.value != `udp-b/packet/test`.value' },
  ] })[0];
  assert.doesNotMatch(routed, /udp-|packet/);
  assert.match(routed, /`test·1`\.value != `test·2`\.value/);
});

test('trigger labels reflect the native time origin and both possible delays', () => {
  assert.equal(summarizeDispatch({ mode: 'IMMEDIATE' }), '立即执行');
  assert.equal(summarizeDispatch({ mode: 'DELAY', delay_ms: 1000 }), '测试开始后 1 s');
  assert.equal(summarizeDispatch({ mode: 'DELAY', delay_ms: 120, anchor: 'PREVIOUS_STEP' }), '上一步结束后 0.12 s');
  assert.equal(summarizeDispatch({ mode: 'CONDITION', anchor: 'ANCHOR_T0', delay_ms: 1001, after_condition_delay_ms: 500 }),
    'T0后 1.001 s，等待遥测条件满足，再延时 0.5 s');
});

test('preflight diagnostics use step order, branch and criterion names without raw IDs or operator keys', () => {
  const step = { ...makeStep('VERDICT'), sequence: 9, step_name: '判读四个遥测值', expectation: group };
  const steps = [makeStep(), step];
  const item = { step_id: step.step_id, field: 'expectation/1', code: 'TEST_CRITERION_INVALID', message: '操作符 equal 缺少数字 value。' };
  assert.equal(preflightIssue(item, steps).stepIndex, 1);
  const message = preflightText(item, steps);
  assert.match(message, /第 2 步 判读四个遥测值.*结果判读.*第 1 条 test1.*请填写有效的数字目标值/);
  assert.doesNotMatch(message, /step-|equal|value|TEST_CRITERION/);
  assert.match(preflightText({ ...item, field: 'dispatch', message: '条件触发需要填写判发条件。' }, steps), /步骤触发.*请添加触发条件/);
  const branch = { ...makeStep('CONDITIONAL_SINGLE'), payload: { conditional_branches: [
    { branch_id: 'branch-aaa111', criteria_group: group },
  ] } };
  const error = preflightText({ step_id: branch.step_id, field: 'branch-aaa111/criteria_group/2',
    message: '范围操作符的 lower/upper 非法。' }, [branch]);
  assert.match(error, /分支 1.*分支条件.*第 2 条 test2.*下限不能高于上限/);
  assert.deepEqual(preflightIssue({ step_id: 'step-bb56672858014c659f3e', message: '缺少必要参数。' }, steps),
    { stepIndex: -1, message: '缺少必要参数。' });
});
