import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Run } from '../packages/vtsuite-testing-ui/src/model.js';
import { Running } from '../packages/vtsuite-testing-ui/src/running.js';
import { failedStepIdsOf } from '../packages/vtsuite-testing-ui/src/run-meta.js';
import { stepReportItem } from '../packages/vtsuite-testing-ui/src/report-run.js';
import { ReportPreview } from '../packages/vtsuite-testing-ui/src/report-preview.js';

const steps = ['NOT_RUN', 'SKIPPED_BY_SELECTION', 'SKIPPED_BY_FLOW'].map((status, i) => ({
  status, name: '步骤' + (i+1), stepId: 's' + i, kind: 'COMMAND',
  ...(i === 2 ? {expectation: {atoms: [{telemetry_ref: 'temperature', op: 'equal', value: 0}]}} : {}),
}));

test('execution records distinguish non-execution, manual deselection and control flow', () => {
  const initialRun: Run = {runId: 'demo', status: 'STOPPED', mode: 'EXECUTE', abnormals: [], steps};
  const html = renderToStaticMarkup(React.createElement(Running, {initialRun, modelId: 'm',
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
  }));
  assert.match(html, /步骤1.*>未执行<.*步骤2.*>未选择<.*步骤3.*>已跳过</s);
  assert.doesNotMatch(html, /SKIPPED_BY_|复测未选/);
  assert.deepEqual(failedStepIdsOf(steps), []);
});

test('unstarted steps have distinct report verdicts even without a criterion and do not affect pass rate', () => {
  const items = steps.map((step, i) => stepReportItem(step, i, true));
  assert.deepEqual(items.map(item => item.verdict), ['NOT_RUN', 'SKIPPED_BY_SELECTION', 'SKIPPED']);
  assert.ok(items.every(item => !item.plot));
  const html = renderToStaticMarkup(React.createElement(ReportPreview, {
    runs: [{runId: 'demo', modelId:'m', kind:'testing', name:'测试', status:'STOPPED', commands:[], anomalies:[],
      items:[...items, {...items[0], id:'ok', verdict:'PASS'}, {...items[0], id:'fail', verdict:'FAIL'}]}],
    onClose() {}, renderPlot: async () => ({png:''}), onExport: async () => ({path:''}),
  }));
  assert.match(html, /未执行 1.*未选择 1.*已跳过 1.*通过率 50%/s);
  assert.doesNotMatch(html, /未完成 3/);
  const interrupted = stepReportItem({...steps[0], phase:'DISPATCH', startedAtUtc:'2026-01-01T00:00:00Z'}, 0, true);
  assert.notEqual(interrupted.verdict, 'NOT_RUN');
  assert.equal(interrupted.actual, '—');
  assert.match(interrupted.warning ?? '', /等待触发时停止/);
});
