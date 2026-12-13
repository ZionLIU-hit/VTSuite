import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { makeSpecification, makeStep, preflightIssue, withSteps, type Step } from '../packages/vtsuite-testing-ui/src/model.js';
import { Review, reviewTarget } from '../packages/vtsuite-testing-ui/src/review.js';

const step: Step = { ...makeStep('CONDITIONAL_SINGLE'), payload: {
  conditional_branches: [{ branch_id: 'first' }, { branch_id: 'second' }],
} };
const stepId = step.step_id;

test('preflight navigation resolves 1-based condition numbers, branch IDs and command fields', () => {
  const locate = (field: string, code = '') => {
    const issue = preflightIssue({ step_id: stepId, field }, [step]);
    return reviewTarget(step, new Map([[stepId, step]]), issue.field, issue.branchIndex, issue.index, code);
  };
  assert.deepEqual(locate('dispatch/1'), { stepId, group: 'trigger', criterionIndex: 0 });
  assert.deepEqual(locate('expectation/3'), { stepId, group: 'expectation', criterionIndex: 2 });
  assert.deepEqual(locate('first/expectation/2'), { stepId, group: 'branch-expectation', branchIndex: 0, criterionIndex: 1 });
  assert.deepEqual(locate('second/criteria_group/1'), { stepId, group: 'branch-trigger', branchIndex: 1, criterionIndex: 0 });
  assert.deepEqual(locate('first', 'TEST_BRANCH_CRITERION_REQUIRED'), { stepId, group: 'branch-trigger', branchIndex: 0 });
  assert.deepEqual(locate('second'), { stepId, group: 'command', branchIndex: 1 });
  assert.deepEqual(locate('payload'), { stepId, group: 'command' });
});

test('a nested preflight error opens the editable reference step rather than a generated ID', () => {
  const call = makeStep('CALL');
  const inner = { ...makeStep('CALL'), call_step_id: call.step_id };
  const leaf = { ...makeStep('COMMAND'), call_step_id: inner.step_id };
  assert.deepEqual(reviewTarget(leaf, new Map([leaf, inner, call].map(row => [row.step_id, row])), 'dispatch', -1, 2, ''),
    { stepId: call.step_id, group: 'command' });
});

test('every error is actionable without expanding the row, and publication remains blocked', () => {
  const specification = { ...withSteps(makeSpecification('test'), [step]), revision: '1', review_status: 'PENDING_REVIEW' };
  const html = renderToStaticMarkup(React.createElement(Review, {
    specification, dirty: false, busy: false, publications: [],
    preflight: { errors: [
      { step_id: stepId, field: 'dispatch/1', message: '请选择遥测参数。' },
      { step_id: stepId, field: 'second/expectation/2', message: '请填写有效的目标值。' },
    ], warnings: [], frozen_steps: [], hash: 'private-checksum' },
    onAuthor() {}, onCheck() {}, onApprove() {}, onLaunch() {}, onAgent() {}, onSelectPublication() {}, onLocate() {},
  }));
  assert.match(html, /aria-expanded="false"/);
  assert.equal(html.match(/>定位修改<\/button>/g)?.length, 2);
  assert.match(html, /步骤触发.*第 1 条.*请选择遥测参数/s);
  assert.match(html, /分支 2.*结果判读.*第 2 条.*请填写有效的目标值/s);
  assert.match(html, /disabled="">批准并固化发布<\/button>/);
  assert.doesNotMatch(html, /private-checksum|确认发布|批准并固化发布…|second|step-[a-z0-9]+/);
});
