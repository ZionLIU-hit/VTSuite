import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { planReader, PlanRules, RunPlan } from '../packages/vtsuite-testing-ui/src/run-plan.js';
import { Running } from '../packages/vtsuite-testing-ui/src/running.js';
import type { Call, Run, RunStep } from '../packages/vtsuite-testing-ui/src/model.js';

const atom = { kind: 'STRUCTURED' as const, telemetry_ref: '姿态模式', op: 'enum_equal', value: 2, enum_label: '定向' };
const expectation = { timeout_ms: 5000, stable_for_ms: 300, atoms: [atom] };

test('pending and unselected steps can be expanded without runtime evidence or automatic requests', () => {
  const never = async (): Promise<never> => { throw Error('unexpected action'); };
  const run: Run = { runId: 'demo', mode: 'EXECUTE', status: 'RUNNING', abnormals: [], steps:
    ['PENDING', 'SKIPPED_BY_SELECTION', 'SKIPPED_BY_FLOW', 'NOT_RUN'].map(status => ({ stepId: status, status })) };
  const html = renderToStaticMarkup(React.createElement(Running, {
    modelId: 'demo', initialRun: run, call: never, confirmStep: never,
  }));
  assert.equal(html.match(/class="vt-run-toggle" aria-expanded="false">/g)?.length, 4);
  assert.doesNotMatch(html, /定位步骤|vt-run-plan|正在读取步骤/);
});

test('step plan requests are scoped to the run, deduplicated across refreshes, and retry after stale replies', async () => {
  let attempts = 0;
  const call: Call = async <T extends object>(method: string, args = {}) => {
    assert.equal(method, 'test.run.snapshot');
    assert.deepEqual(args, { runId: 'run', planStepId: 'future' });
    attempts++;
    return { runId: attempts === 1 ? 'other' : 'run', stepPlan: { step_id: attempts === 2 ? 'other' : 'future' } } as unknown as T;
  };
  const read = planReader(call, 'run');
  await assert.rejects(read('future'), /未找到/);
  await assert.rejects(read('future'), /未找到/);
  const [one, two] = await Promise.all([read('future'), read('future')]);
  assert.equal(one, two);
  assert.equal(await read('future'), one);
  assert.equal(attempts, 3);
});

test('expanded plan shows all rules, anchor, timing, manual gate and branch overrides', () => {
  const html = renderToStaticMarkup(React.createElement(PlanRules, { selected: 'b', plan: {
    step_id: 'future', require_manual_confirm: true, expectation,
    dispatch: { mode: 'CONDITION', anchor: 'PREVIOUS_STEP', delay_ms: 3000, after_condition_delay_ms: 50,
      timeout_ms: 12000, criteria_group: { logic: 'OR', atoms: [atom, { ...atom, telemetry_ref: '备份机' },
        { kind: 'FORMULA', expression: 'x.raw > 5' }] } },
    branches: [{ branch_id: 'a', name: '分支甲', criteria_group: { atoms: [atom] } },
      { branch_id: 'b', name: '分支乙', criteria_group: { atoms: [atom] },
        expectation: { atoms: [{ ...atom, telemetry_ref: '速度', op: 'less', value: 10 }] } }],
  } }));
  assert.match(html, /上一步结束后 3 s.*再延时 0.05 s.*人工确认.*满足以下任一条件.*定向（2）.*备份机.*x.raw &gt; 5.*时限 12 s/s);
  assert.match(html, /分支甲.*判读准则.*连续满足 0.3 s.*时限 5 s.*分支乙 · 已选中.*速度 &lt; 10/s);
});

test('trigger and verdict defaults are unlimited without changing branch-only deadlines', () => {
  for (const timeout_ms of [undefined, 0]) {
    const html = renderToStaticMarkup(React.createElement(PlanRules, { plan: {
      step_id: 's', dispatch: { mode: 'CONDITION', timeout_ms, criteria_group: { atoms: [atom] } },
      expectation: { atoms: [atom], timeout_ms, stable_for_ms: 1000 },
    } }));
    assert.match(html, /步骤触发.*不限时.*判读准则.*连续满足 1 s.*不限时/s);
  }
  const branches = renderToStaticMarkup(React.createElement(PlanRules, { plan: {
    step_id: 's', branches: [{ branch_id: 'a', criteria_group: { atoms: [atom] } }],
  } }));
  assert.match(branches, /等待唯一分支满足.*时限 15 s/s);
  assert.doesNotMatch(branches, /不限时/);
});

test('archive uses only its own plan and does not invent triggers for legacy records', () => {
  const step: RunStep = { stepId: 's', status: 'NOT_RUN', expectation };
  const show = () => renderToStaticMarkup(React.createElement(RunPlan, { step, steps: [step] }));
  assert.match(show(), /定向（2）.*缺少完整/);
  assert.doesNotMatch(show(), /立即执行/);
  step.stepPlan = { step_id: 's', dispatch: { delay_ms: 5050, anchor: 'ANCHOR_T0' } };
  assert.match(show(), /T0后 5.05 s/);
  assert.doesNotMatch(show(), /缺少完整|定向/);
});
