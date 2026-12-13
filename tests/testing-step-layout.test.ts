import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { makeStep, telemetryAtom, type Step } from '../packages/vtsuite-testing-ui/src/model.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';

const atom = { ...telemetryAtom({ telemetryId: 'TM_001' }), value: 1 };
const render = (step: Step) => renderToStaticMarkup(React.createElement(StepEditor, {
  step, resources: { protocols: [], bins: [], firmware: [] }, update() {}, browse() {},
  definitions: [{ telemetryId: 'TM_001', sourceId: 'one' }, { telemetryId: 'TM_001', sourceId: 'two' }],
}));

test('trigger, command and telemetry editors group related fields with their actions', () => {
  const html = render({ ...makeStep('COMMAND'), dispatch: { mode: 'CONDITION', criteria_group: { atoms: [atom] } } });
  assert.match(html, /vt-test-step-identity.*步骤名称.*步型/s);
  assert.match(html, /vt-test-timing.*触发方式.*条件满足后延时.*触发条件等待上限/s);
  assert.match(html, /vt-test-criterion-fields.*遥测标识.*值类型.*运算符.*目标值.*移除第 1 条判据.*选择绑定…/s);
  assert.match(html, /vt-test-payload.*指令来源.*目标通道.*协议指令/s);
  assert.doesNotMatch(html, /<span>遥控协议<|请先选择协议/);
  assert.match(html, /≈.*∈.*∉.*= 枚举.*Δ =/s);
  assert.match(html, /data-criterion-group="trigger".*data-criterion-index="0".*placeholder="遥测标识".*placeholder="目标值"/s);
  assert.match(html, /data-criterion-group="expectation"/);
  assert.doesNotMatch(html, /<strong>单参数判据|查看编码预览/);
});

test('branch criteria keep range, tolerance, counter and formula controls and accessible removal buttons', () => {
  const html = render({ ...makeStep('CONDITIONAL_SINGLE'), payload: { conditional_branches: [{
    branch_id: 'first', criteria_group: { atoms: [{ ...atom, op: 'between', lower: 1, upper: 2 }] },
    expectation: { atoms: [
      { ...atom, op: 'approximately_equal', tolerance_mode: 'percentage', relative_tolerance: 0.02 },
      { ...atom, op: 'counter_increment', increment: 3 },
      { kind: 'FORMULA', expression: '1 < 2' },
    ] },
  }] } });
  assert.match(html, /分支名称.*删除分支.*分支触发判据.*下限.*上限/s);
  assert.match(html, /分支结果判读.*结果判读时限.*连续满足时长.*组合方式.*容差类型.*相对容差.*增加次数/s);
  assert.match(html, /表达式.*插入遥测引用.*插入引用.*允许部分逻辑短路.*报告设置/s);
  assert.match(html, /data-branch-index="0".*data-criterion-group="branch-trigger".*vt-test-range.*至.*data-criterion-group="branch-expectation".*data-criterion-index="2"/s);
  assert.equal(html.match(/aria-label="移除第 \d+ 条判据"/g)?.length, 4);
});
