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
  assert.doesNotMatch(html, /vt-monitor-triage-bar|执行失败/);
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

test('mixed timelines keep source order, command evidence, trigger indices, times and history actions', () => {
  const startedAtUtc = '2026-12-13T13:08:13.045Z';
  const finishedAtUtc = '2026-12-13T13:08:15.345Z';
  const command = { stepId: 'command', name: '切换模式', kind: 'COMMAND', startedAtUtc, finishedAtUtc, status: 'PASS',
    phase: 'EXPECTATION', diagnostics: [{ ...missing, reason: 'READY', criterionState: 'TRUE', value: 0 }] };
  const initialRun: Run = { status: 'FAIL', runId: 'mixed', mode: 'EXECUTE', abnormals: [], steps: [
    command,
    { stepId: 'verdict', name: '状态检查', kind: 'VERDICT', status: 'FAIL', phase: 'DISPATCH',
      startedAtUtc: finishedAtUtc, message: '等待触发判据超时。',
      diagnostics: [0, 1].map(criterionIndex => ({ ...missing, criterionIndex })) },
    { stepId: 'next', kind: 'CONDITIONAL_SINGLE', name: '选择通道', status: 'NOT_RUN' },
    { stepId: 'note', kind: 'TEXT', name: '说明', status: 'NOT_RUN' },
  ] };
  const html = renderToStaticMarkup(React.createElement(Running, { initialRun, modelId: 'demo', onHistory() {},
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
  }));
  assert.match(html, /步骤<.*判读 \/ 结果摘要.*耗时 \/ 时序.*状态/s);
  assert.match(html, /执行失败 · 第 2 步「状态检查」等待触发判据超时/);
  assert.doesNotMatch(html, /data-split|data-lane|步骤 · 时间/);
  const rows = html.split('data-run-step=').slice(1);
  assert.equal(rows.length, 4);
  assert.match(rows[0], /"0".*aria-expanded="false".*发令.*切换模式.*test1 = 0.*2.3 s/s);
  assert.doesNotMatch(rows[0], /<time |vt-run-times/);
  assert.match(rows[1], /"1".*aria-expanded="true".*纯判读.*等待触发判据超时.*触发 1.*test1.*触发 2.*test1/s);
  assert.match(rows[2], /"2".*单选分支.*选择通道/s);
  assert.match(rows[3], /"3".*说明/s);
  assert.equal(html.match(/>查历史</g)?.length, 2);
});

test('failed command verdicts stay with the command row', () => {
  const initialRun: Run = { status: 'FAIL', runId: 'single', mode: 'EXECUTE', abnormals: [], steps: [
    { stepId: 'command', name: '切换模式', kind: 'COMMAND', status: 'FAIL', phase: 'EXPECTATION',
      diagnostics: [{ ...missing, criterionIndex: 1, reason: 'READY', criterionState: 'FALSE', value: 0 }] },
  ] };
  const html = renderToStaticMarkup(React.createElement(Running, { initialRun, modelId: 'demo',
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
  }));
  assert.match(html, /切换模式.*判读 2.*test1.*>0<.*未满足/s);
  assert.doesNotMatch(html, /纯判读|vt-run-axis/);
});

const ns = (iso: string) => (BigInt(Date.parse(iso)) * 1_000_000n).toString();
function timeline(step: Run['steps'][number], overrides: Partial<Run> = {}) {
  const initialRun: Run = { status: 'PASS', runId: 'times', mode: 'EXECUTE', abnormals: [], steps: [step], ...overrides };
  return renderToStaticMarkup(React.createElement(Running, { initialRun, modelId: 'demo',
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
  }));
}

test('execution times distinguish step, physical writes and judgement across midnight', () => {
  const start = new Date(2026, 11, 13, 23, 59, 59, 790).getTime();
  const at = (ms: number) => new Date(start + ms).toISOString();
  const html = timeline({ stepId: 's', kind: 'COMMAND', name: '切换', status: 'PASS',
    startedAtUtc: at(0), finishedAtUtc: at(600), sentCommands: [{ sentAtNs: ns(at(10)) }, { sentAtNs: ns(at(35)) }],
    judgement: { startNs: ns(at(40)), endNs: ns(at(540)) },
  }, { startedAtUtc: at(-10), finishedAtUtc: at(800) });
  const row = html.split('data-run-step=')[1];
  assert.match(row, /2 条发令.*600 ms.*vt-run-scale.*步骤起止.*23:59:59.790.*2026-12-14.*00:00:00.390/s);
  assert.doesNotMatch(row.split('</header>')[0], /<time |vt-run-clock/);
  assert.match(row, /本机发令.*2 条.*23:59:59.800.*23:59:59.825/s);
  assert.match(row, /判读起止.*23:59:59.830.*00:00:00.330/s);
});

test('companion mode uses observed receipts and preserves same-millisecond boundaries', () => {
  const stamp = '2026-12-13T13:08:13.045Z';
  const html = timeline({ stepId: 's', status: 'PASS', kind: 'COMMAND', startedAtUtc: stamp, finishedAtUtc: stamp,
    observedCommands: [{ receiveTimeNs: ns(stamp) }], sentCommands: [{ sentAtNs: ns('2026-12-13T13:08:10.012Z') }],
    judgement: { startNs: ns(stamp), endNs: ns(stamp) },
  }, { mode: 'JUDGE', startedAtUtc: stamp, finishedAtUtc: stamp });
  assert.match(html, />0 ms</);
  assert.match(html, /指令观测.*13:08:13.045Z/s);
  assert.equal(html.match(/同毫秒/g)?.length, 2);
  assert.doesNotMatch(html, /本机发令|13:08:10.012Z|vt-run-scale|NaN/);
});

test('running and legacy steps do not invent judgement or send times', () => {
  const stamp = '2026-12-13T13:08:13.045Z';
  const html = timeline({ stepId: 's', status: 'WAITING', kind: 'VERDICT', phase: 'EXPECTATION', startedAtUtc: stamp },
    { status: 'RUNNING', stepId: 's', startedAtUtc: stamp });
  assert.match(html, /进行中.*正在判读.*判读结束后记录区间/s);
  assert.equal(html.match(/<time /g)?.length, 1);
  assert.doesNotMatch(html, /vt-run-scale|NaN|同毫秒/);
  const legacy = timeline({ stepId: 'old', status: 'PASS', startedAtUtc: 'bad', sentCommands: [{}], judgement: { startNs: '0' } });
  assert.doesNotMatch(legacy, /<time |NaN|Invalid Date|同毫秒/);
});

test('result column excludes stale values and shows actual raw zero, never the target', () => {
  for (const reason of ['STALE','INVALID_QUALITY','BEFORE_WATERLINE']) {
    const html = render('RUNNING', 'WAITING', { ...missing, reason, value: 987 });
    assert.doesNotMatch(html, /test1 = 987|当前值.*987/s);
    assert.match(html, /数据过期|解码质量无效|等待发令后的新样本/);
  }
  const html = render('PASS','PASS',{...missing,reason:'READY',raw:0,value:17,
    criterion:{...missing.criterion,value_source:'RAW'}});
  assert.match(html, /test1 原码 = 0/);
});

test('a step with no useful telemetry has no history link or fabricated negative duration', () => {
  const step = {stepId:'s', name:'说明', status:'PASS', startedAtUtc:'2026-12-13T15:00:03Z', finishedAtUtc:'2026-12-13T15:00:01Z'};
  const initialRun: Run = { status:'FAIL', message:'监视中断', runId:'x', mode:'EXECUTE', steps:[step], abnormals:[] };
  const html = renderToStaticMarkup(React.createElement(Running, { initialRun, modelId:'demo', onHistory() {},
    call:async()=>{throw Error('unexpected call');}, confirmStep:async()=>{throw Error('unexpected confirmation');} }));
  assert.match(html, /执行失败 · 监视中断/);
  assert.doesNotMatch(html, /查历史|vt-run-scale|-2 s/);
});
