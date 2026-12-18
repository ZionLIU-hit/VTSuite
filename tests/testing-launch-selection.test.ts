import test from 'node:test';
import assert from 'node:assert/strict';
import { selectionIssue } from '../packages/vtsuite-testing-ui/src/launch-selection.js';
import { makeSpecification, makeStep, withSteps, type Step } from '../packages/vtsuite-testing-ui/src/model.js';

function publication(...overrides: Partial<Step>[]) {
  const spec = makeSpecification('fixture');
  return { specification_id: spec.specification_id, publication_revision: 1,
    specification: withSteps(spec, overrides.map((step, i) => ({ ...makeStep('TEXT'), step_id: String(i + 1), ...step }))) };
}
const t0 = { establishes_anchor: 'T0' };
const needsT0 = { dispatch: { anchor: 'ANCHOR_T0' } };
const jump = (id: string): Partial<Step> => ({ step_kind: 'JUMP', target_step_id: id });
const selected = (...ids: number[]) => new Set(ids.map(String));

test('T0 requires an earlier selected source or an explicit preset, including zero', () => {
  const p = publication(t0, needsT0);
  assert.equal(selectionIssue(p, selected(2))?.index, 0);
  assert.match(selectionIssue(p, selected(2))!.message, /第 2 步依赖 T0.*第 1 步/);
  assert.equal(selectionIssue(p, selected(2, 1)), undefined);
  assert.equal(selectionIssue(p, selected(2), 0), undefined);
  assert.equal(selectionIssue(p, selected(2), -1.5), undefined);
  assert.match(selectionIssue(publication(needsT0, t0), selected(1, 2))!.message, /时间预置/);
  assert.match(selectionIssue(publication({ ...t0, ...needsT0 }), selected(1))!.message, /时间预置/);
});

test('selected jumps require a target, and only reachable steps can consume or establish T0', () => {
  const p = publication(jump('3'), t0, jump('5'), {}, needsT0);
  assert.equal(selectionIssue(p, selected(1, 2, 5))?.index, 2);
  const issue = selectionIssue(p, selected(1, 2, 3, 5))!;
  assert.equal(issue.index, 0);
  assert.match(issue.message, /第 5 步依赖 T0.*第 1 步会跳过第 2 步/);
  assert.equal(selectionIssue(p, selected(1, 2, 3, 5), 0), undefined);
  assert.equal(selectionIssue(p, selected(2, 3, 5)), undefined);
  assert.equal(selectionIssue(publication(jump('3'), needsT0, {}), selected(1, 2, 3)), undefined);
  assert.equal(selectionIssue(publication(jump('3'), jump('4'), t0, needsT0), selected(1, 2, 3, 4)), undefined);
  assert.equal(selectionIssue(publication(jump('3'), jump('4'), {}, {}), selected(1, 2, 3))?.index, 3);
});

test('monitoring uses frozen endpoints and only requires boundaries for touched intervals', () => {
  const p = publication({}, {}, {}, {});
  p.specification.monitoring_snapshot = { step_scoped_guards: [{ start_step_id: '1', end_step_id: '3' }] };
  assert.match(selectionIssue(p, selected(2))!.message, /补选第 1、3 步/);
  assert.equal(selectionIssue(p, selected(1, 2))?.index, 2);
  assert.equal(selectionIssue(p, selected(2, 3))?.index, 0);
  assert.equal(selectionIssue(p, selected(1, 3)), undefined);
  assert.equal(selectionIssue(p, selected(4)), undefined);
  const expanded = { ...p, monitoring_snapshot: { step_scoped_guards: [{ start_step_id: '1', end_step_id: '4' }] } };
  assert.equal(selectionIssue(expanded, selected(1, 3))?.index, 3);
  assert.equal(selectionIssue(expanded, selected(1, 4)), undefined);
});
