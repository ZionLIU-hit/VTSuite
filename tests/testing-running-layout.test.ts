import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resizeRunColumns } from '../packages/vtsuite-testing-ui/src/run-columns.js';
import { RunClock, seconds, relativeSeconds } from '../packages/vtsuite-testing-ui/src/run-clock.js';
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
  assert.match(html, /test1 = 1/);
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
  assert.match(html, /步骤<.*>耗时<.*>相对开始<.*状态<.*>操作</s);
  assert.match(html, /执行失败 · 第 2 步「状态检查」等待触发判据超时/);
  assert.doesNotMatch(html, /data-split|data-lane|步骤 · 时间|vt-run-scale|耗时 \/ 时序/);
  const rows = html.split('data-run-step=').slice(1);
  assert.equal(rows.length, 4);
  assert.match(rows[0], /"0".*aria-expanded="false".*发令.*切换模式.*test1 = 0.*2\.300 s/s);
  assert.doesNotMatch(rows[0], /<time |vt-run-times|T\+/);
  assert.match(rows[1], /"1".*aria-expanded="true".*纯判读.*等待触发判据超时.*<td class="vt-reading-index vt-num">1<\/td>.*test1.*<td class="vt-reading-index vt-num">2<\/td>.*test1/s);
  assert.match(rows[2], /"2".*单选分支.*选择通道/s);
  assert.match(rows[3], /"3".*说明/s);
  assert.doesNotMatch(rows[2] + rows[3], /T\+|>0 ms</);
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
  assert.match(html, /切换模式.*<td class="vt-reading-index vt-num">2<\/td>.*test1.*>0<.*未满足/s);
  assert.doesNotMatch(html, /纯判读|vt-run-axis/);
});

const ns = (iso: string) => (BigInt(Date.parse(iso)) * 1_000_000n).toString();
function timeline(step: Run['steps'][number], overrides: Partial<Run> = {}) {
  const initialRun: Run = { status: 'PASS', runId: 'times', mode: 'EXECUTE', abnormals: [], steps: [step], ...overrides };
  return renderToStaticMarkup(React.createElement(Running, { initialRun, modelId: 'demo',
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
  }));
}

function visibleText(fragment: string) {
  return fragment.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

test('duration and relative start use the run start, independently of the T0 anchor', () => {
  const runStart = '2026-12-13T15:21:00.000Z';
  const step = { stepId: 's', status: 'FAIL', kind: 'VERDICT', name: '通道自检', phase: 'DISPATCH',
    startedAtUtc: '2026-12-13T15:21:06.450Z', finishedAtUtc: '2026-12-13T15:21:06.820Z',
    diagnostics: [{ ...missing, criterionIndex: 0 }, { ...missing, criterionIndex: 1 }] };
  const html = timeline(step, { status: 'FAIL', startedAtUtc: runStart, elapsedMs: 7880, t0ElapsedMs: 1800 });
  const [summary, details] = html.split('data-run-step=')[1].split('</header>');
  assert.match(visibleText(summary), /370 ms\s+T\+6\.450s/);
  assert.doesNotMatch(visibleText(summary), /\d\d:\d\d:\d\d|步骤起止|本机发令|判读起止/);
  assert.doesNotMatch(html, /vt-run-scale/);
  const [business, timing] = details.split('vt-run-times');
  assert.match(visibleText(business), /触发结果.*1 .*test1 = 1.*结束前未收到遥测.*2 .*test1 = 1.*结束前未收到遥测/);
  assert.doesNotMatch(business, /步骤起止|本机发令|判读起止/);
  assert.match(visibleText(timing), /步骤起止/);
  assert.doesNotMatch(visibleText(timing), /本机发令|判读起止|—/);
  assert.equal(timing.match(/<time /g)?.length, 2);
});

test('missing or inconsistent run starts never invent a relative time', () => {
  const step = { stepId: 's', status: 'PASS', startedAtUtc: '2026-12-13T15:21:06.450Z',
    finishedAtUtc: '2026-12-13T15:21:06.820Z' };
  for (const startedAtUtc of [undefined, 'bad', '2026-12-13T15:21:06.451Z']) {
    const html = timeline(step, { startedAtUtc });
    const summary = html.split('data-run-step=')[1].split('</header>')[0];
    assert.match(visibleText(summary), /370 ms/);
    assert.doesNotMatch(visibleText(summary), /T[+−-]|NaN/);
  }
});

test('execution times distinguish step, physical writes and judgement across midnight', () => {
  const start = new Date(2026, 11, 13, 23, 59, 59, 790).getTime();
  const at = (ms: number) => new Date(start + ms).toISOString();
  const html = timeline({ stepId: 's', kind: 'COMMAND', name: '切换', status: 'PASS',
    startedAtUtc: at(0), finishedAtUtc: at(600), sentCommands: [{ sentAtNs: ns(at(10)) }, { sentAtNs: ns(at(35)) }],
    judgement: { startNs: ns(at(40)), endNs: ns(at(540)) },
  }, { startedAtUtc: at(-10), finishedAtUtc: at(800) });
  const row = html.split('data-run-step=')[1];
  const [summary, details] = row.split('</header>');
  assert.match(visibleText(summary), /2 条发令.*600 ms\s+T\+0\.010s/);
  assert.doesNotMatch(summary, /<time |vt-run-clock|vt-run-scale/);
  const timing = visibleText(details.split('vt-run-times')[1]);
  assert.match(timing, /步骤起止.*23:59:59\.790.*2026-12-14.*00:00:00\.390/);
  assert.match(timing, /本机发令.*2 条.*23:59:59\.800.*23:59:59\.825/);
  assert.match(timing, /判读起止.*23:59:59\.830.*00:00:00\.330/);
});

test('companion mode uses observed receipts and preserves same-millisecond boundaries', () => {
  const stamp = '2026-12-13T13:08:13.045Z';
  const html = timeline({ stepId: 's', status: 'PASS', kind: 'COMMAND', startedAtUtc: stamp, finishedAtUtc: stamp,
    observedCommands: [{ receiveTimeNs: ns(stamp) }], sentCommands: [{ sentAtNs: ns('2026-12-13T13:08:10.012Z') }],
    judgement: { startNs: ns(stamp), endNs: ns(stamp) },
  }, { mode: 'JUDGE', startedAtUtc: stamp, finishedAtUtc: stamp });
  assert.match(visibleText(html), /\b0 ms\s+T\+0\.000s/);
  assert.match(html, /指令观测.*13:08:13.045Z/s);
  assert.equal(html.match(/同毫秒/g)?.length, 2);
  assert.doesNotMatch(html, /本机发令|13:08:10.012Z|vt-run-scale|NaN/);
});

test('running and legacy steps do not invent judgement or send times', () => {
  const stamp = '2026-12-13T13:08:13.045Z';
  const html = timeline({ stepId: 's', status: 'WAITING', kind: 'VERDICT', phase: 'EXPECTATION', startedAtUtc: stamp },
    { status: 'RUNNING', stepId: 's', startedAtUtc: stamp });
  assert.match(visibleText(html), /T\+0\.000s.*正在判读.*进行中/);
  assert.match(visibleText(html.split('vt-run-times')[1]), /步骤起止.*进行中/);
  assert.doesNotMatch(visibleText(html.split('vt-run-times')[1]), /本机发令|判读起止|—/);
  assert.equal(html.match(/<time /g)?.length, 1);
  assert.doesNotMatch(html, /vt-run-scale|NaN|同毫秒/);
  const legacy = timeline({ stepId: 'old', status: 'PASS', startedAtUtc: 'bad', sentCommands: [{}], judgement: { startNs: '0' } });
  assert.doesNotMatch(legacy, /<time |NaN|Invalid Date|同毫秒/);
  assert.doesNotMatch(visibleText(legacy), /T\+/);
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

test('readings omit the redundant write summary but keep command timing and samples', () => {
  const at = '2026-12-13T13:08:13.045Z';
  const html = timeline({ stepId: 's', kind: 'COMMAND', phase: 'EXPECTATION', status: 'PASS',
    startedAtUtc: at, sentCommands: [{commandId:'TC_004',sentAtNs:ns(at)}],
    diagnostics: [{ ...missing, criterionIndex:0, reason:'READY', value:1, timestampUtc:at, ageMs:24, frame_sequence:'103' }] });
  const [business, ...times] = html.split('</header>')[1].split('vt-run-times');
  const timing = times.join('');
  assert.match(timing, /<button[^>]*class="vt-run-sample-toggle"[^>]*aria-expanded="false"[^>]*>.*样本明细.*\(1 · 帧 103 · 时龄 24 ms\)/);
  assert.match(timing, /<div class="vt-run-samples-wrap" hidden="">/);
  assert.doesNotMatch(business, /vt-run-evidence|TC_004|本机已写入/);
  assert.match(visibleText(business), /状态 1.*当前值 1/);
  assert.doesNotMatch(business, /<time |第 103 帧|时龄/);
  assert.match(visibleText(timing), /步骤起止.*本机发令 1 条.*▸ 样本明细 \(1 · 帧 103 · 时龄 24 ms\).*# 时间 帧 时龄 1.*103 24 ms/);
});

test('sample overview shows actual bounds without changing criterion order or losing frame precision', () => {
  const at = (ms: number) => new Date(2026, 11, 13, 9, 42, 16, ms).toISOString();
  const diagnostics = [965, 900, 902].map((ms, criterionIndex) => ({
    criterionIndex, timestampUtc: at(ms), ageMs: [15, 28, 19][criterionIndex],
    frame_sequence: ['9007199254740993', '9007199254740992', '0'][criterionIndex],
  }));
  const html = timeline({stepId:'s', status:'PASS', startedAtUtc:at(0), diagnostics});
  assert.match(html, /<button[^>]*class="vt-run-sample-toggle"[^>]*aria-expanded="false"[^>]*>/);
  assert.match(visibleText(html), /▸ 样本明细 \(3 · 帧 9007199254740992–9007199254740993 · 时龄 15–28 ms\)/);
  assert.match(html, /<div class="vt-run-samples-wrap" hidden="">/);
  const body = visibleText(html.split(/<table class="vt-run-samples"[^>]*>/)[1]);
  assert.equal(body, '# 时间 帧 时龄 1 09:42:16.965 9007199254740993 15 ms 2 09:42:16.900 9007199254740992 28 ms 3 09:42:16.902 19 ms');
});

test('missing sample fields and midnight crossings are explicit in the expanded four-column table', () => {
  const start = new Date(2026, 11, 13, 23, 59, 59, 900);
  const html = timeline({stepId:'s', status:'PASS', startedAtUtc:start.toISOString(), diagnostics:[
    {criterionIndex:0, timestampUtc:start.toISOString()},
    {criterionIndex:1, reason:'NOT_RECEIVED', frame_sequence:'304'},
    {criterionIndex:2, ageMs:0},
    {criterionIndex:3, timestampUtc:new Date(start.getTime()+150).toISOString(), frame_sequence:'303'},
  ]});
  assert.match(visibleText(html), /▸ 样本明细 \(3 · 帧 303 · 时龄 0 ms\)/);
  const body = visibleText(html.split(/<table class="vt-run-samples"[^>]*>/)[1]);
  assert.equal(body, '# 时间 帧 时龄 1 23:59:59.900 3 0 ms 4 2026-12-14 00:00:00.050 303');
});

test('reading table puts action column last and highlights frame gaps or stale ages in sample summary', () => {
  const at = (ms: number) => new Date(2026, 11, 13, 9, 42, 16, ms).toISOString();
  const initialRun: Run = { status: 'FAIL', runId: 'cols', mode: 'EXECUTE', abnormals: [], steps: [
    { stepId: 's', name: '供电检查', kind: 'COMMAND', phase: 'EXPECTATION', status: 'FAIL',
      startedAtUtc: at(0), finishedAtUtc: at(500),
      diagnostics: [
        { ...missing, criterionIndex: 0, reason: 'READY', criterionState: 'TRUE', value: 1, timestampUtc: at(100), frame_sequence: '102', ageMs: 15 },
        { ...missing, criterionIndex: 1, reason: 'READY', criterionState: 'FALSE', value: 0, timestampUtc: at(200), frame_sequence: '105', ageMs: 28 },
      ] },
  ] };
  const html = renderToStaticMarkup(React.createElement(Running, { initialRun, modelId: 'demo', onHistory() {},
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
  }));
  assert.match(html, /<thead><tr><th><span>#<\/span><i[^>]*><\/i><\/th><th><span>遥测<\/span><i[^>]*><\/i><\/th><th><span>预期<\/span><i[^>]*><\/i><\/th><th><span>实测<\/span><i[^>]*><\/i><\/th><th class="vt-reading-status"><span>状态<\/span><i[^>]*><\/i><\/th><th class="vt-reading-history"><span>操作<\/span><\/th><\/tr><\/thead>/);
  assert.match(html, /<td class="vt-reading-status"><span class="vt-run-result" data-match="TRUE">已满足<\/span><\/td><td class="vt-reading-history"><button[^>]*class="vt-lookup-history"/);
  assert.match(html, /class="vt-run-sample-toggle is-anomaly" data-anomaly="true" aria-expanded="false" title="存在跳帧，建议展开排查"/);

  const stale = timeline({ stepId: 's2', phase: 'EXPECTATION', status: 'FAIL', startedAtUtc: at(0), diagnostics: [
    { ...missing, criterionIndex: 0, reason: 'STALE', criterionState: 'FALSE', timestampUtc: at(100), frame_sequence: '102', ageMs: 1500 },
  ] });
  assert.match(stale, /class="vt-run-sample-toggle is-anomaly" data-anomaly="true" aria-expanded="false" title="存在时龄异常，建议展开排查"/);

  const normal = timeline({ stepId: 's3', phase: 'EXPECTATION', status: 'PASS', startedAtUtc: at(0), diagnostics: [
    { ...missing, criterionIndex: 0, reason: 'READY', criterionState: 'TRUE', value: 1, timestampUtc: at(100), frame_sequence: '102', ageMs: 15 },
    { ...missing, criterionIndex: 1, reason: 'READY', criterionState: 'TRUE', value: 1, timestampUtc: at(110), frame_sequence: '103', ageMs: 28 },
  ] });
  assert.doesNotMatch(normal, /is-anomaly|data-anomaly=/);
});

test('commands without readings, missing receipts and failure reasons retain their detail', () => {
  const startedAtUtc = '2026-12-13T13:08:13.045Z';
  const sent = { commandId: 'TC_004', sentAtNs: ns(startedAtUtc) };
  const step = { stepId: 's', kind: 'COMMAND', startedAtUtc, status: 'PASS', sentCommands: [sent] };
  assert.match(visibleText(timeline(step)), /发令 1 TC_004 本机已写入.*本机发令 1 条/);
  const failed = { ...step, status: 'FAIL', message: '未收到设备响应', diagnostics: [missing] };
  const received = visibleText(timeline(failed, { status: 'FAIL' }));
  assert.match(received, /未收到设备响应.*结束前未收到遥测.*本机发令 1 条/);
  assert.doesNotMatch(received, /本机已写入/);
  const unconfirmed = visibleText(timeline({ ...failed, sentCommands: [{ commandId: 'TC_005' }] }, { status: 'FAIL' }));
  assert.match(unconfirmed, /未收到设备响应.*发令 1 TC_005/);
  assert.doesNotMatch(unconfirmed, /本机已写入|本机发令/);
});

test('a live countdown stays next to the name and only new metadata is shown below it', () => {
  const html = timeline({ stepId: 's', name: 'GNC转恒星定向', kind: 'COMMAND', status: 'WAITING', phase: 'DISPATCH',
    startedAtUtc: '2026-12-13T10:55:13.883Z', diagnostics: [{ reason: 'WAITING_DELAY', remainingMs: 22274 }] },
    { status: 'RUNNING', stepId: 's', startedAtUtc: '2026-12-13T10:54:39.537Z' });
  const [head, body] = html.split('data-run-step=')[1].split('</header>');
  assert.match(visibleText(head), /GNC转恒星定向 等待延时，剩余 22.274 s T\+34.346s 等待触发/);
  assert.match(visibleText(body), /步骤起止 .*进行中/);
  assert.doesNotMatch(body, /触发 1|判读明细/);
  assert.doesNotMatch(body, /等待延时|本机发令|判读起止|暂无执行明细/);
  assert.doesNotMatch(visibleText(head + body), /—/);
  assert.equal(html.match(/role="separator"/g)?.length, 3);
});

test('an unstarted step has empty timings and received identities use the catalog display code', () => {
  const empty = timeline({ stepId: 's', name: '未开始', status: 'NOT_RUN' });
  assert.doesNotMatch(visibleText(empty.split('data-run-step=')[1]), /—|起止|暂无/);
  const sent = timeline({ stepId: 's', name: '步骤一', status: 'PASS',
    sentCommands: [{ commandId: 'SW_0123456789ABCDEF', commandName: '全星校时', vtcNode: true, bytesWritten: 12 }] });
  assert.match(visibleText(sent), /ZLQ_89ABCDEF 全星校时 本机已写入/);
  assert.doesNotMatch(visibleText(sent), /本机发令|SW_012345/);
});

test('elapsed delay and total step duration are different measurements', () => {
  const html = timeline({ stepId: 's', status: 'PASS', kind: 'COMMAND', delayWaitMs: 3002,
    startedAtUtc: '2026-12-13T10:54:00.000Z', finishedAtUtc: '2026-12-13T10:54:03.100Z' });
  assert.match(visibleText(html), /3\.100 s.*延时实测 3\.002 s/);
});

test('the monitor exposes three internal dividers and keeps the status edge fixed', () => {
  const html = render('RUNNING', 'WAITING');
  assert.match(html, /调整步骤与耗时列宽/);
  assert.match(html, /调整耗时与相对开始列宽/);
  assert.match(html, /调整相对开始与状态列宽/);
  const initial = [555, 94, 108, 142];
  const moved = resizeRunColumns(initial, 0, -80);
  assert.deepEqual(moved, [475, 174, 108, 142]);
  assert.deepEqual(resizeRunColumns(moved, 0, 80), initial);
  assert.deepEqual(resizeRunColumns(initial, 1, -16), [555, 78, 124, 142]);
  assert.deepEqual(resizeRunColumns(initial, 2, 12), [555, 94, 120, 130]);
});

test('a drag stops at the adjacent minimum without borrowing from another column', () => {
  const initial = [555, 94, 108, 142];
  assert.deepEqual(resizeRunColumns(initial, 0, -500), [210, 439, 108, 142]);
  assert.deepEqual(resizeRunColumns(initial, 0, 200), [579, 70, 108, 142]);
  assert.deepEqual(resizeRunColumns(initial, 1, 200), [555, 114, 88, 142]);
  assert.deepEqual(resizeRunColumns(initial, 2, 200), [555, 94, 128, 122]);
  assert.deepEqual(resizeRunColumns([210, 82.25, 100.5, 134.25], 1, 24), [210, 94.75, 88, 134.25]);
});

test('one running segment is monotonic despite uneven polls and a blocked frame', () => {
  const clock = new RunClock();
  clock.sync('A', 10, true, 100);
  assert.equal(clock.at(150), 60);
  // Poll delivery time must not change the origin or restart a countdown.
  clock.sync('A', 798, true, 900);
  assert.equal(clock.at(900), 810);
  clock.sync('A', 809, true, 910);
  assert.equal(clock.at(910), 820);
  assert.equal(clock.at(1240), 1150);
  assert.equal(clock.at(1500, 1300), 1300);
  clock.sync('A', 1300, false, 1520);
  assert.equal(clock.at(4000), 1300);
  clock.sync('A', 1300, true, 4050);
  assert.equal(clock.at(4060), 1310);
  clock.sync('A', 1308, false, 4070);
  assert.equal(clock.at(4200), 1310);
  clock.sync('A', 1308, true, 4500);
  assert.equal(clock.at(4510), 1318);
  clock.sync('B', 0, true, 5000);
  assert.equal(clock.at(5020), 20);
  assert.equal(seconds(12000), '12.000 s');
  assert.equal(relativeSeconds(-50), '−0.050 s');
});

test('pause-adjusted step times take precedence over wall time and all monitor seconds have millisecond precision', () => {
  const html = timeline({ stepId: 's', status: 'PASS', startedAtUtc: '2026-12-13T10:54:00.000Z',
    finishedAtUtc: '2026-12-13T10:54:06.000Z', startedElapsedMs: 1200, finishedElapsedMs: 4200,
    delayWaitMs: 3000 }, {status: 'PASS', elapsedMs: 4200, t0ElapsedMs: 200});
  assert.match(visibleText(html), /运行 4\.200 s.*T0 \+4\.000 s.*3\.000 s.*T\+1\.200s.*延时实测 3\.000 s/s);
});

test('step results compare the frozen value labels, preserve codes and never guess a different enum',()=>{
  const row = {...missing,reason:'CONDITION_UNMET',criterionIndex:0,criterionState:'FALSE',value:1,
    telemetryName:'总线模式',actualDisplay:'备用（1）',criterion:{...missing.criterion,op:'enum_equal',value:0,enum_label:'主用'}};
  const html = timeline({stepId:'s',phase:'EXPECTATION',status:'FAIL',diagnostics:[row,
    {...row,criterionIndex:1,actualDisplay:undefined,value:0,reason:'READY',criterionState:'TRUE'}]});
  assert.match(visibleText(html),/已满足 1 \/ 2.*只看未满足.*遥测.*预期.*实测.*总线模式 test1 = 主用（0）.*备用（1）.*未满足/);
  assert.match(visibleText(html),/未满足.*2 总线模式 test1.*当前值 主用（0）/);
  const legacy = render('FAIL','FAIL',{...row,actualDisplay:undefined});
  assert.doesNotMatch(visibleText(legacy), /主用（1）/);
});
