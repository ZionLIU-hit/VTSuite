import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FeatureMark } from '../packages/vtsuite-library-ui/src/icons.js';
import { WorkbenchHeader } from '../packages/vtsuite-library-ui/src/workbench-header.js';
import type { Run } from '../packages/vtsuite-testing-ui/src/model.js';
import { createVerdictAlertTracker, runIndicator } from '../packages/vtsuite-testing-ui/src/verdict-alert.js';

test('running feature mark and header display green when executing, red on problem, and none when idle', () => {
  const idle = renderToStaticMarkup(React.createElement(FeatureMark, { kind: 'running', size: 24 }));
  assert.doesNotMatch(idle, /#16b572|#e45151/);

  const good = renderToStaticMarkup(React.createElement(FeatureMark, {
    kind: 'running', size: 24, statusTone: 'good', statusLabel: '测试细则执行中',
  }));
  assert.match(good, /测试细则执行中/);
  assert.match(good, /<circle[^>]*fill="#16b572"/);

  const bad = renderToStaticMarkup(React.createElement(WorkbenchHeader, {
    kind: 'running', statusTone: 'bad', statusLabel: '运行监视异常', children: null,
  }));
  assert.match(bad, /运行监视异常/);
  assert.match(bad, /<circle[^>]*fill="#e45151"/);
});

test('runIndicator tracks idle, executing, and failure/alarm states accurately', () => {
  assert.deepEqual(runIndicator([]), {});

  const okRun: Run = { runId: 'r1', mode: 'EXECUTE', status: 'RUNNING', steps: [], abnormals: [] };
  assert.equal(runIndicator([okRun]).tone, 'good');

  const failedStep: Run = {
    runId: 'r2', mode: 'EXECUTE', status: 'RUNNING', abnormals: [],
    steps: [{ stepId: 's1', status: 'FAIL' }],
  };
  assert.equal(runIndicator([failedStep]).tone, 'bad');

  const monitorFail: Run = { runId: 'r3', mode: 'EXECUTE', status: 'RUNNING', monitorFailed: true, steps: [], abnormals: [] };
  assert.equal(runIndicator([monitorFail]).tone, 'bad');

  const acked: Run = {
    runId: 'r4', mode: 'EXECUTE', status: 'RUNNING', steps: [],
    abnormals: [{ abnormalId: 'a1', acknowledgements: [{ reason: 'ok' }] }],
  };
  assert.equal(runIndicator([acked]).tone, 'good');

  assert.equal(runIndicator([], true).tone, 'bad');
});

test('verdict alert tracker seeds history silently and alerts once per new failure', () => {
  const tracker = createVerdictAlertTracker();
  const oldFail: Run = {
    runId: 'old', name: '历史细则', mode: 'EXECUTE', status: 'FAIL',
    steps: [{ stepId: 's0', name: '旧步骤', status: 'FAIL' }],
    abnormals: [],
  };
  assert.equal(tracker.collect('M1', [oldFail]), undefined);
  assert.equal(tracker.collect('M1', [oldFail]), undefined);

  const liveRun: Run = {
    runId: 'live', name: 'IMU标定', mode: 'EXECUTE', status: 'RUNNING',
    steps: [{ stepId: 's1', name: '上电检查', status: 'FAIL' }],
    abnormals: [{ abnormalId: 'a1', message: '电压超差' }],
  };
  const first = tracker.collect('M1', [liveRun, oldFail]);
  assert.ok(first);
  assert.match(first.message, /IMU标定.*上电检查/);
  assert.match(first.message, /电压超差/);

  // Same snapshot must not repeat.
  assert.equal(tracker.collect('M1', [liveRun, oldFail]), undefined);

  // Subsequent run failure with no new step/abnormal alerts once.
  const ended: Run = { ...liveRun, status: 'FAIL' };
  const second = tracker.collect('M1', [ended, oldFail]);
  assert.ok(second);
  assert.match(second.message, /执行失败或判读未通过/);
  assert.equal(tracker.collect('M1', [ended, oldFail]), undefined);
});

test('safety-related run summaries explain the failure once even when step evidence is absent', () => {
  const tracker = createVerdictAlertTracker();
  tracker.collect('demo', []);
  for (const [failureCode, expected] of [
    ['STATE_UNCERTAIN', /发令状态待核实.*不会自动重发/],
    ['VERDICT_STREAM_GAP', /数据缺口.*连续判读/],
  ] as const) {
    const run: Run = { runId: failureCode, name: '试验', status: 'FAIL', mode: 'EXECUTE',
      steps: [], abnormals: [], failureCode };
    assert.match(tracker.collect('demo', [run])?.message ?? '', expected);
    assert.equal(tracker.collect('demo', [run]), undefined);
  }
});
