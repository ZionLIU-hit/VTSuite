import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSpecification, withSteps, type Step } from '../packages/vtsuite-testing-ui/src/model.js';
import {
  clickStep, dropSteps, duplicateSteps, moveSteps, pickAuthorStep, removeSteps, singleStep, stepReferenceWarning,
} from '../packages/vtsuite-testing-ui/src/step-selection.js';

function rows(): Step[] {
  return Array.from('ABCDEFG', (id, i) => ({ step_id: id, step_name: id, sequence: i + 1, step_kind: 'TEXT' }));
}
const order = (steps: Step[]) => steps.map(step => step.step_id).join('');
const select = (steps: Step[], ids: string) => Array.from(ids).reduce(
  (state, id) => clickStep(steps, state, id, { ctrlKey: true }), singleStep(''),
);

test('modified clicks select without opening the active row editor or adding an untouched preview', () => {
  const steps = rows();
  const ctrl = { ctrlKey: true };
  const first = pickAuthorStep(steps, undefined, 'C', ctrl);
  assert.deepEqual(first, { value: singleStep('C'), selecting: true });
  const next = pickAuthorStep(steps, first.value, 'F', ctrl);
  assert.deepEqual(next.value.ids, new Set('CF'));
  const only = pickAuthorStep(steps, next.value, 'C', ctrl);
  assert.equal(only.selecting, true);
  assert.deepEqual(only.value.ids, new Set('F'));
  assert.deepEqual(pickAuthorStep(steps, only.value, 'F', {}), { value: singleStep('F'), selecting: false });
  assert.deepEqual(pickAuthorStep(steps, undefined, 'C', { shiftKey: true }).value.ids, new Set('ABC'));
  const range = pickAuthorStep(steps, next.value, 'B', { shiftKey: true });
  assert.equal(range.selecting, true);
  assert.deepEqual(range.value.ids, new Set('BCDEF'));
  assert.deepEqual(pickAuthorStep(steps, range.value, 'F', { shiftKey: true }), { value: singleStep('F'), selecting: true });
});

test('Ctrl toggles only the clicked row, including the last selected row, and plain click resets selection', () => {
  const steps = rows();
  const start = select(steps, 'DAF');
  const next = clickStep(steps, start, 'A', { ctrlKey: true });
  assert.deepEqual(start.ids, new Set('DAF'));
  assert.deepEqual(next, { ids: new Set('DF'), anchor: 'A', active: 'F' });
  assert.deepEqual(clickStep(steps, next, 'D'), singleStep('D'));
  const one = clickStep(steps, next, 'F', { metaKey: true });
  assert.equal(one.active, 'D');
  const none = clickStep(steps, one, 'D', { ctrlKey: true });
  assert.deepEqual(none, { ids: new Set(), anchor: 'D', active: '' });
  assert.deepEqual(clickStep(steps, none, 'B', { shiftKey: true }).ids, new Set('BCD'));
});

test('Shift extends or shrinks an inclusive range in either direction from a fixed anchor', () => {
  const steps = rows();
  const start = select(steps, 'AD');
  const forward = clickStep(steps, start, 'G', { shiftKey: true });
  assert.deepEqual(forward, { ids: new Set('DEFG'), anchor: 'D', active: 'G' });
  const reverse = clickStep(steps, forward, 'B', { shiftKey: true });
  assert.deepEqual(reverse, { ids: new Set('BCD'), anchor: 'D', active: 'B' });
  assert.deepEqual(clickStep(steps, reverse, 'D', { shiftKey: true }), singleStep('D'));
  assert.deepEqual(clickStep(steps, start, 'F', { ctrlKey: true, shiftKey: true }).ids, new Set('ADEF'));
  assert.deepEqual(clickStep(steps, singleStep(''), 'D', { shiftKey: true }), singleStep('D'));
});

test('copy inserts a deep copy in document order and remaps only internal jumps, including legacy targets', () => {
  const steps = rows();
  Object.assign(steps[0], { step_kind: 'JUMP', target_step_id: 'E' });
  Object.assign(steps[2], { step_kind: 'JUMP', payload: { target_step_id: 'A' } });
  Object.assign(steps[3], { step_kind: 'JUMP', target_step_id: 'B' });
  Object.assign(steps[4], { step_kind: 'COMMAND', establishes_anchor: 'T0', payload: { parameters: { value: 1 } } });
  const before = structuredClone(steps);
  const result = duplicateSteps(steps, select(steps, 'EDAC'));
  assert.equal(result.steps.map(step => step.step_name).join(''), 'ABCDEACDEFG');
  assert.equal(new Set(result.steps.map(step => step.step_id)).size, result.steps.length);
  const [a, c, d, e] = result.steps.slice(5, 9);
  assert.equal(a.target_step_id, e.step_id);
  assert.equal(c.payload?.target_step_id, a.step_id);
  assert.equal(d.target_step_id, 'B');
  assert.deepEqual(result.selection, {
    ids: new Set([a.step_id, c.step_id, d.step_id, e.step_id]), anchor: c.step_id, active: c.step_id,
  });
  assert.equal(e.establishes_anchor, undefined);
  assert.equal(steps[4].establishes_anchor, 'T0');
  e.payload!.parameters!.value = 2;
  assert.deepEqual(steps, before);
  const updated = withSteps(makeSpecification('model'), result.steps);
  assert.deepEqual(updated.steps.map(step => step.sequence), Array.from({ length: 11 }, (_, i) => i + 1));
});

test('remove selects the successor at the first gap, the final remaining row, or nothing', () => {
  const steps = rows();
  const result = removeSteps(steps, select(steps, 'EBC'));
  assert.equal(order(result.steps), 'ADFG');
  assert.deepEqual(result.selection, singleStep('D'));
  assert.deepEqual(removeSteps(steps, select(steps, 'FG')).selection, singleStep('E'));
  assert.deepEqual(removeSteps(steps, select(steps, 'ABCDEFG')), { steps: [], selection: singleStep('') });
  assert.equal(order(steps), 'ABCDEFG');
});

test('up and down shift each block one position except blocks already at the edge', () => {
  const steps = rows();
  const selected = select(steps, 'GDCA');
  const up = moveSteps(steps, selected, -1);
  const down = moveSteps(steps, selected, 1);
  assert.equal(order(up.steps), 'ACDBEGF');
  assert.equal(order(down.steps), 'BAECDFG');
  assert.deepEqual(up.selection, selected);
  assert.deepEqual(down.selection, selected);
  assert.equal(moveSteps(steps, select(steps, 'AB'), -1).steps, steps);
  assert.equal(moveSteps(steps, select(steps, 'FG'), 1).steps, steps);
  assert.equal(order(steps), 'ABCDEFG');
});

test('drag uses gaps in the original list and keeps selected rows in document order', () => {
  const steps = rows();
  const selected = select(steps, 'DB');
  assert.equal(order(dropSteps(steps, selected, 0).steps), 'BDACEFG');
  assert.equal(order(dropSteps(steps, selected, 3).steps), 'ACBDEFG');
  assert.equal(order(dropSteps(steps, selected, 5).steps), 'ACEBDFG');
  assert.equal(order(dropSteps(steps, selected, 7).steps), 'ACEFGBD');
  for (const gap of [1, 2, 3, 4]) assert.equal(dropSteps(steps, select(steps, 'BCD'), gap).steps, steps);
  assert.equal(order(steps), 'ABCDEFG');
});

test('empty selections do not modify the document', () => {
  const steps = rows();
  const empty = singleStep('');
  assert.equal(duplicateSteps(steps, empty).steps, steps);
  assert.equal(removeSteps(steps, empty).steps, steps);
  assert.equal(moveSteps(steps, empty, 1).steps, steps);
  assert.equal(dropSteps(steps, empty, 0).steps, steps);
});

test('edits report dangling or reversed references without dropping monitoring scopes', () => {
  const steps = rows();
  Object.assign(steps[0], { step_kind: 'JUMP', target_step_id: 'C' });
  const guards = [{ rule_id: 'R1', start_step_id: 'D', end_step_id: 'F' }];
  assert.equal(stepReferenceWarning(steps, guards), '');
  assert.match(stepReferenceWarning(removeSteps(steps, select(steps, 'BC')).steps, guards), /第 1 步/);
  assert.match(stepReferenceWarning(dropSteps(steps, select(steps, 'AB'), 4).steps, guards), /跳转/);
  assert.match(stepReferenceWarning(removeSteps(steps, select(steps, 'DF')).steps, guards), /R1/);
  assert.match(stepReferenceWarning(dropSteps(steps, select(steps, 'FG'), 3).steps, guards), /区间/);
  assert.deepEqual(guards, [{ rule_id: 'R1', start_step_id: 'D', end_step_id: 'F' }]);
});
