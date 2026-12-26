import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Running } from '../packages/vtsuite-testing-ui/src/running.js';
import { RunExplorer } from '../packages/vtsuite-testing-ui/src/run-explorer.js';
import { PendingRecordWarning, precedingRecord, recordTime } from '../packages/vtsuite-testing-ui/src/record-explorer.js';
import type { Run } from '../packages/vtsuite-testing-ui/src/model.js';

async function unexpected(): Promise<never> { throw Error('unexpected action during rendering'); }

test('history warns about pending files separately from a failed listing', () => {
  assert.equal(renderToStaticMarkup(React.createElement(PendingRecordWarning, {})), '');
  const html = renderToStaticMarkup(React.createElement(PendingRecordWarning, { warning: {
    count: 2, files: [
      { fileName: 'pending-bad.json', code: 'TEST_RECORD_CORRUPT' },
      { fileName: 'pending-large.json', code: 'RESOURCE_TOO_LARGE' },
    ],
  } }));
  assert.match(html, /role="status"/);
  assert.match(html, /2 份待归档文件异常，已保留原件。请检查 pending-bad.json/);
  assert.match(html, /pending-large.json（RESOURCE_TOO_LARGE）/);
  assert.doesNotMatch(html, /role="alert"/);
});

test('history is reachable from an idle explorer and replaces the queue', () => {
  const props = { modelId: 'demo', queue: [], liveRuns: [], call: unexpected, onSelectRun: unexpected,
    onSelectRecord: unexpected, onQueueChanged: unexpected, onRefresh: unexpected,
    onStartQueueItem: unexpected, onEditQueueItem: unexpected, onOpenReview: unexpected };
  const live = renderToStaticMarkup(React.createElement(RunExplorer, props));
  assert.match(live, /aria-label="运行监视导航".*运行台.*历史记录.*当前执行.*待执行队列/s);
  const history = renderToStaticMarkup(React.createElement(RunExplorer, { ...props, monitorTarget: { kind: 'record', runId: '' } }));
  assert.match(history, /aria-pressed="true">历史记录.*搜索历史记录.*data-list="history"/s);
  assert.doesNotMatch(history, /当前执行|待执行队列/);
});

test('one step uses the same detail layout as multiple steps without redundant controls', () => {
  function render(count: number) {
    const initialRun: Run = { name: '运行', runId: 'run', status: 'PASS', mode: 'EXECUTE', abnormals: [],
      steps: Array.from({ length: count }, (_, i) => ({ stepId: 's' + i, name: '步骤' + i, status: 'PASS' })) };
    return renderToStaticMarkup(React.createElement(Running, { modelId: 'demo', initialRun, call: unexpected, confirmStep: unexpected }));
  }
  const single = render(1);
  assert.match(single, /data-run-step="0"/);
  assert.doesNotMatch(single, /定位步骤|步骤明细|步骤流程|已归档试验/);
  const multi = render(2);
  assert.doesNotMatch(multi, /定位步骤/);
  assert.match(multi, /data-run-step="1".*aria-expanded="false".*步骤1/s);
  assert.doesNotMatch(multi, /步骤明细|步骤流程|已归档试验/);
});

test('history dates use Beijing time and earlier comparison runs belong to the same specification', () => {
  const item = { name: '测试', runId: 'one', mode: 'EXECUTE', status: 'STOPPED', specificationId: 'A' };
  assert.equal(recordTime({ ...item, finishedAtUtc: '2026-12-13T16:04:09Z' }), '2026-12-14 00:04:09');
  const runs = [item, { ...item, runId: 'two', specificationId: 'B' }, { ...item, runId: 'three' }];
  assert.equal(precedingRecord(runs, 0), 'three');
  assert.equal(precedingRecord(runs, 1), undefined);
  assert.equal(precedingRecord(runs, 2), undefined);
});
