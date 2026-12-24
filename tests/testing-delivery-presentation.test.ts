import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryStepPresentation } from '../packages/vtsuite-testing/src/delivery.js';

test('delivery uses the dispatch wait limit and ignores nested verdict defaults in trigger groups', () => {
  const group = { timeout_ms: 10000, atoms: [{ kind: 'STRUCTURED' as const, telemetry_ref: 'A', op: 'equal', value: 1 }] };
  const present = (timeout_ms?: number) => deliveryStepPresentation({
    sequence: 1, step_id: 'a', step_name: '等待', step_kind: 'VERDICT',
    dispatch: { mode: 'CONDITION', timeout_ms, criteria_group: group },
    expectation: group,
  });
  assert.equal(present().conditions.at(-1), '等待上限 不限时');
  assert.equal(present(0).conditions.at(-1), '等待上限 不限时');
  assert.equal(present(250).conditions.at(-1), '等待上限 0.25 s');
  assert.ok(!present().conditions.includes('时限 10000 ms'));
  assert.ok(present().expectations.includes('时限 10000 ms'));
});

test('delivery distinguishes unlimited result groups from absent verdicts', () => {
  const atoms = [{ kind: 'STRUCTURED' as const, telemetry_ref: 'A', op: 'equal', value: 1 }];
  const result = deliveryStepPresentation({
    sequence: 1, step_id: 's', step_name: '分支', step_kind: 'CONDITIONAL_SINGLE',
    payload: { conditional_branches: [
      { branch_id: 'a', expectation: { atoms, timeout_ms: 0 } },
      { branch_id: 'b', expectation: { atoms, stable_for_ms: 30 } },
      { branch_id: 'c' },
    ] },
  });
  assert.deepEqual(result.expectations, []);
  assert.deepEqual(result.branches?.map(b => b.expectations.at(-1)), ['不限时', '不限时', undefined]);
});
