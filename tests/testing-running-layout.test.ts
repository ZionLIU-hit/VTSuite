import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Running } from '../packages/vtsuite-testing-ui/src/running.js';
import type { Json, Run } from '../packages/vtsuite-testing-ui/src/model.js';
import { failedStepIdsOf } from '../packages/vtsuite-testing-ui/src/run-meta.js';

const source = 'a3493850-297b-4690-81e2-7c7ec812206c';
const missing = {
  telemetry_id: 'test1', reference: source + '//test1', source_id: source, frame_sequence: '0', reason: 'NOT_RECEIVED',
  criterion: { kind: 'STRUCTURED', telemetry_ref: source + '//test1', op: 'equal', value: 1 },
};
function render(status: string, stepStatus: string, entry: Json = missing) {
  const initialRun: Run = { status, runId: 'test', name: '示例', specificationId: 'spec', publicationRevision: 1,
    mode: 'EXECUTE', stepId: 'step', abnormals: [], steps: [
      { stepId: 'step', name: '步骤一', startedAtUtc: '2026-12-13T13:08:13Z', status: stepStatus, phase: 'DISPATCH', diagnostics: [entry] },
    ] };
  return renderToStaticMarkup(React.createElement(Running, { initialRun, modelId: 'demo',
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
    onReviseSpec() {}, onLaunchPublication() {},
  }));
}

test('the live monitor shows trigger and criterion without exposing routing IDs or a synthetic frame', () => {
  const html = render('RUNNING', 'WAITING');
  assert.match(html, /等待触发/);
  assert.match(html, /test1 等于 1/);
  assert.match(html, /尚未收到遥测/);
  assert.doesNotMatch(html, /a3493850|#0|未执行|异常归因|后续操作/);
  const older = render('RUNNING', 'WAITING', { ...missing, criterion: null });
  assert.match(older, /test1/);
  assert.doesNotMatch(older, /a3493850/);
});

test('an interrupted trigger is distinct from a failed criterion and an unstarted step', () => {
  const html = render('STOPPED', 'NOT_RUN');
  assert.match(html, /触发前停止/);
  assert.match(html, /结束前未收到遥测/);
  assert.doesNotMatch(html, /等待触发|未执行|a3493850/);
  assert.match(html, /aria-label="异常归因".*细则误设.*软件缺陷.*待查/s);
  assert.match(html, /aria-label="后续操作".*修订细则.*同版本全量回归.*无失败步骤/s);
  assert.deepEqual(failedStepIdsOf(['NOT_RUN', 'STOPPED', 'FAIL', 'TIMEOUT', 'ABORTED', 'ERROR']
    .map(status => ({ stepId: status, status }))), ['FAIL', 'TIMEOUT', 'ERROR']);
});

test('triage accepts failures but stays hidden for passed runs, including zero readings', () => {
  const entry = { ...missing, reason: 'READY', criterionState: 'FALSE', value: 0 };
  assert.match(render('FAIL', 'FAIL', entry), /仅复测失败步骤（1 步）.*当前值.*>0<.*未满足/s);
  const passed = render('PASS', 'PASS', { ...entry, criterionState: 'TRUE', value: 1 });
  assert.doesNotMatch(passed, /异常归因|同版本全量回归|后续操作/);
  assert.match(passed, /已满足/);
});
