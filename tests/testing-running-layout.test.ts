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
  const [timing, business] = details.split('</dl>');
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

test('readings omit the redundant write summary and sample details table while keeping command timing', () => {
  const at = '2026-12-13T13:08:13.045Z';
  const html = timeline({ stepId: 's', kind: 'COMMAND', phase: 'EXPECTATION', status: 'PASS',
    startedAtUtc: at, sentCommands: [{commandId:'TC_004',sentAtNs:ns(at)}],
    diagnostics: [{ ...missing, criterionIndex:0, reason:'READY', value:1, timestampUtc:at, ageMs:24, frame_sequence:'103' }] });
  const [timing, business] = html.split('</header>')[1].split('</dl>');
  assert.doesNotMatch(html, /样本明细|vt-run-sample-toggle|vt-run-samples/);
  assert.doesNotMatch(business, /vt-run-evidence|TC_004|本机已写入/);
  assert.match(visibleText(business), /状态 1.*当前值 1/);
  assert.doesNotMatch(business, /<time |第 103 帧|时龄/);
  assert.match(visibleText(timing), /步骤起止.*本机发令 1 条/);
});

test('a command step with both trigger and expectation keeps trigger results visible after dispatch', () => {
  const at = '2026-12-13T13:08:13.045Z';
  const html = timeline({
    stepId: 's-both', name: '上电与确认', kind: 'COMMAND', phase: 'EXPECTATION', status: 'PASS',
    startedAtUtc: at, finishedAtUtc: '2026-12-13T13:08:15.045Z',
    triggerLogic: 'AND',
    triggerDiagnostics: [
      { telemetry_id: 'TRIG_1', telemetryName: '就绪标志', criterionIndex: 0, criterionState: 'TRUE', reason: 'READY', value: 1, criterion: { op: 'equal', value: 1 } },
    ],
    diagnostics: [
      { telemetry_id: 'EXP_1', telemetryName: '母线电压', criterionIndex: 0, criterionState: 'TRUE', reason: 'READY', value: 28, criterion: { op: 'between', lower: 26, upper: 30 } },
    ],
  });
  assert.match(html,/vt-reading-pair.*触发结果（判发）.*判读结果/s);
  assert.match(visibleText(html), /触发结果（判发） 已满足 1 \/ 1.*就绪标志.*判读结果 已满足 1 \/ 1.*母线电压/s);
  assert.doesNotMatch(html, /样本明细|vt-run-samples/);
});

test('commands without readings, missing receipts and failure reasons retain their detail', () => {
  const startedAtUtc = '2026-12-13T13:08:13.045Z';
  const sent = { commandId: 'TC_004', sentAtNs: ns(startedAtUtc) };
  const step = { stepId: 's', kind: 'COMMAND', startedAtUtc, status: 'PASS', sentCommands: [sent] };
  assert.match(visibleText(timeline(step)), /本机发令 1 条.*发令 1 TC_004 本机已写入/);
  const failed = { ...step, status: 'FAIL', message: '未收到设备响应', diagnostics: [missing] };
  const received = visibleText(timeline(failed, { status: 'FAIL' }));
  assert.match(received, /未收到设备响应.*本机发令 1 条.*结束前未收到遥测/);
  assert.doesNotMatch(received, /本机已写入/);
  const unconfirmed = visibleText(timeline({ ...failed, sentCommands: [{ commandId: 'TC_005' }] }, { status: 'FAIL' }));
  assert.match(unconfirmed, /未收到设备响应.*发令 1 TC_005/);
  assert.doesNotMatch(unconfirmed, /本机已写入|本机发令/);
});

test('a live countdown stays in the description column and only new metadata is shown below it', () => {
  const html = timeline({ stepId: 's', name: 'GNC转恒星定向', kind: 'COMMAND', status: 'WAITING', phase: 'DISPATCH',
    startedAtUtc: '2026-12-13T10:55:13.883Z', diagnostics: [{ reason: 'WAITING_DELAY', remainingMs: 22274 }] },
    { status: 'RUNNING', stepId: 's', startedAtUtc: '2026-12-13T10:54:39.537Z' });
  const [head, body] = html.split('data-run-step=')[1].split('</header>');
  assert.match(visibleText(head), /GNC转恒星定向 等待延时，剩余 22.274 s T\+34.346s 等待触发/);
  assert.match(visibleText(body), /步骤起止 .*进行中/);
  assert.doesNotMatch(body, /触发 1|判读明细/);
  assert.doesNotMatch(body, /等待延时|本机发令|判读起止|暂无执行明细/);
  assert.doesNotMatch(visibleText(head + body), /—/);
  assert.equal(html.match(/role="separator"/g)?.length, 4);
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

test('the monitor exposes four internal dividers and keeps the status edge fixed', () => {
  const html = render('RUNNING', 'WAITING');
  assert.match(html, /调整步骤与说明列宽/);
  assert.match(html, /调整说明与耗时列宽/);
  assert.match(html, /调整耗时与相对开始列宽/);
  assert.match(html, /调整相对开始与状态列宽/);
  const initial = [345, 210, 94, 108, 142];
  const moved = resizeRunColumns(initial, 0, -80);
  assert.deepEqual(moved, [265, 290, 94, 108, 142]);
  assert.deepEqual(resizeRunColumns(moved, 0, 80), initial);
  assert.deepEqual(resizeRunColumns(initial, 2, -16), [345, 210, 78, 124, 142]);
  assert.deepEqual(resizeRunColumns(initial, 3, 12), [345, 210, 94, 120, 130]);
});

test('a drag stops at the adjacent minimum without borrowing from another column', () => {
  const initial = [345, 210, 94, 108, 142];
  assert.deepEqual(resizeRunColumns(initial, 0, -500), [210, 345, 94, 108, 142]);
  assert.deepEqual(resizeRunColumns(initial, 0, 200), [445, 110, 94, 108, 142]);
  assert.deepEqual(resizeRunColumns(initial, 1, 200), [345, 234, 70, 108, 142]);
  assert.deepEqual(resizeRunColumns(initial, 2, 200), [345, 210, 114, 88, 142]);
  assert.deepEqual(resizeRunColumns(initial, 3, 200), [345, 210, 94, 128, 122]);
  assert.deepEqual(resizeRunColumns([210, 110, 82.25, 100.5, 134.25], 2, 24), [210, 110, 94.75, 88, 134.25]);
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

test('an uncertain send or a gap in continuous verdicts takes priority over generic step failures', () => {
  const step = { stepId: 's', name: '切换模式', status: 'FAIL', message: '步骤执行失败' };
  const uncertain = timeline(step, { status: 'FAIL', failureCode: 'STATE_UNCERTAIN', stepId: 's' });
  assert.match(visibleText(uncertain), /发令状态待核实.*发令记录.*不会自动重发/);
  assert.doesNotMatch(uncertain, /STATE_UNCERTAIN|本机已写入/);
  const gap = timeline(step, { status: 'FAIL', failureCode: 'VERDICT_STREAM_GAP', stepId: 's' });
  assert.match(visibleText(gap), /数据缺口.*连续判读/);
  assert.doesNotMatch(gap, /VERDICT_STREAM_GAP/);
});

test('a pre-command sample cannot satisfy an ended verdict, even with an obsolete TRUE flag', () => {
  const html = render('FAIL', 'FAIL', { ...missing, reason: 'BEFORE_WATERLINE', criterionState: 'TRUE', value: 987 });
  assert.match(visibleText(html), /结束前未收到发令后的新样本/);
  assert.doesNotMatch(html, /已满足|等待发令后的新样本|>987</);
});

test('accepted stop locks the matching live controls until a verified terminal response', async () => {
  const { RunStops } = await import('../packages/vtsuite-testing-ui/src/run-control.js');
  const stops = new RunStops();
  const initialRun: Run = { status: 'PAUSED', runId: 'active', mode: 'EXECUTE', steps: [], abnormals: [] };
  const view = (run: Run) => renderToStaticMarkup(React.createElement(Running, { initialRun: run, stops, modelId: 'demo',
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); } }));
  await stops.request(initialRun, async <T extends object>() => ({stopPending:true,runId:initialRun.runId}) as unknown as T);
  const html = view(initialRun);
  assert.match(html, /role="status">停止已受理，等待当前指令结束/);
  assert.match(html, /<button[^>]*disabled[^>]*>继续/);
  assert.match(html, /<button[^>]*disabled[^>]*>停止…/);
  assert.doesNotMatch(html, /已停止/);
  const other = view({ ...initialRun, runId:'other' });
  assert.doesNotMatch(other, /停止已受理|<button[^>]*disabled[^>]*>停止…/);
});

test('the final operator-stop message distinguishes a completed local write from a cancelled command', () => {
  const html = timeline({stepId:'s', status:'WAITING', kind:'COMMAND', phase:'SENDING', startedAtUtc:'2026-12-13T13:08:13Z'},
    {status:'STOPPED',failureCode:'OPERATOR_STOPPED',message:'当前指令已写入，已停止后续执行。'});
  assert.match(html,/当前指令已写入，已停止后续执行/);
  assert.doesNotMatch(html,/触发前停止|停止请求中|停止已受理/);
});

test('phase headers follow live IDs and frozen step plans without merging names or repeating run metadata',()=>{
  const html=timeline({stepId:'s',status:'PASS'}, {
    status:'STOPPED',name:'测试任务',publicationRevision:2,message:'操作员停止运行任务。',
    phases:[{phase_id:'a',name:'准备'},{phase_id:'b',name:'准备'},{phase_id:'c',parent_phase_id:'b',name:'确认'}],
    steps:[{stepId:'1',phaseId:'a',status:'PASS'},{stepId:'2',phaseId:'a',status:'PASS'},
      {stepId:'3',stepPlan:{phase_id:'b'},status:'PASS'},{stepId:'4',stepPlan:{phase_id:'c'},status:'PASS'},
      {stepId:'5',status:'NOT_RUN'}],
  });
  const banner=html.split('vt-run-timeline')[0];
  assert.doesNotMatch(visibleText(banner),/操作员停止运行任务|主动执行|细则第/);
  assert.match(banner,/title="测试任务 · 操作员停止运行任务。 · 主动执行 · 细则第 2 版"/);
  assert.deepEqual([...html.matchAll(/vt-run-phase-heading">([^<]+)/g)].map(m=>m[1]),['准备','准备','准备 / 确认','未分阶段的步骤']);
});

test('large phase plans keep their table headings without a separate progress strip or pager',()=>{
  const phases=Array.from({length:60},(_,i)=>({phase_id:String(i),name:'阶段 '+(i+1),status:i===38?'ACTIVE':'PENDING'}));
  const html=timeline({stepId:'s',phaseId:'38',status:'WAITING'}, {status:'RUNNING',phases});
  assert.match(html,/vt-run-phase-heading">阶段 39</);
  assert.doesNotMatch(html,/vt-phase-strip|阶段进度|定位阶段|上一页阶段|下一页阶段|阶段 60/);
});

test('one visible criterion spans the detail region, several retain the two-table layout',()=>{
  const row={...missing,criterionIndex:0};
  const single=timeline({stepId:'one',status:'STOPPED',diagnostics:[row]});
  const multiple=timeline({stepId:'two',status:'STOPPED',diagnostics:[row,{...row,criterionIndex:1}]});
  assert.match(single,/vt-reading-grid" data-columns="1"/);
  assert.equal(single.match(/class="vt-reading-scroll"/g)?.length,1);
  assert.match(multiple,/vt-reading-grid" data-columns="2"/);
  assert.equal(multiple.match(/class="vt-reading-scroll"/g)?.length,2);
});

test('live and archived trigger and verdict share two panes even with several readings on each side',()=>{
  const items=[{...missing,criterionIndex:0},{...missing,criterionIndex:1}];
  for(const status of ['RUNNING','PASS']) {
    const html=timeline({stepId:'s',status,phase:'EXPECTATION',triggerDiagnostics:items,diagnostics:items},{status});
    assert.match(html,/vt-reading-pair.*触发结果（判发）.*判读结果/s);
    assert.equal(html.match(/class="vt-reading-scroll"/g)?.length,2);
  }
  const trigger=timeline({stepId:'s',status:'WAITING',phase:'DISPATCH',diagnostics:items},{status:'RUNNING'});
  assert.match(trigger,/触发结果（判发）.*vt-reading-grid" data-columns="2"/s);
});
