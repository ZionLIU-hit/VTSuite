import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { RunExplorer } from '../packages/vtsuite-testing-ui/src/run-explorer.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { EvidenceTable } from '../packages/vtsuite-testing-ui/src/components.js';
import { TestingController, type Approval } from '../packages/vtsuite-testing-ui/src/controller.js';
import { LaunchDialog, loadLaunchPublication } from '../packages/vtsuite-testing-ui/src/launch.js';
import { changeStepKind, makeSpecification, makeStep, normalizeHistoryEvidence, switchValueSource, telemetryAtom, type Run } from '../packages/vtsuite-testing-ui/src/model.js';
import { compareRuns, failedStepIdsOf } from '../packages/vtsuite-testing-ui/src/run-meta.js';
import { preferredRun, ProcessEvents } from '../packages/vtsuite-testing-ui/src/running.js';

test('launch loads exact immutable steps from a publication summary before presenting a selection', async () => {
  const reference = { specification_id: 'flight-test', publication_revision: 2, name: '回环测试' };
  const specification = { ...makeSpecification('fixture', reference.name), specification_id: reference.specification_id };
  const detail = { ...reference, specification: { ...specification, steps: [makeStep()] } };
  let nativeResponse: object = { publication: detail };
  const controller = new TestingController(async (modelId, method, args) => {
    assert.equal(modelId, 'fixture');
    assert.equal(method, 'test.publish.get');
    assert.deepEqual(args, { specificationId: 'flight-test', publicationRevision: 2 });
    return nativeResponse;
  }, async () => { throw new Error('Loading a publication cannot authorize execution'); });
  const call = controller.call('fixture');
  const markup = renderToStaticMarkup(React.createElement(LaunchDialog, {
    publication: reference, mode: 'direct', call, close() {}, queued() {}, started() {},
    async startExecution() { throw new Error('Unexpected start'); },
  }));
  assert.match(markup, /正在读取固化版本的步骤/);
  assert.doesNotMatch(markup, /0 \/ 0|核对发令清单/);
  assert.equal((await loadLaunchPublication(call, reference)).specification.steps.length, 1);

  nativeResponse = { publication: { ...detail, publication_revision: 3 } };
  await assert.rejects(loadLaunchPublication(call, reference), /固化版本详情不完整或与所选版本不一致/);
  nativeResponse = { publication: reference };
  await assert.rejects(loadLaunchPublication(call, reference), /固化版本详情不完整或与所选版本不一致/);
  nativeResponse = { publication: { ...detail, specification: { ...specification, steps: [] } } };
  assert.deepEqual((await loadLaunchPublication(call, reference)).specification.steps, []);
});

test('the monitor defaults to a live run while honoring an explicit visible selection', () => {
  const done: Run = { runId: 'done', status: 'PASS', mode: 'JUDGE', steps: [], abnormals: [] };
  const judge: Run = { ...done, runId: 'judge', status: 'RUNNING' };
  const live: Run = { runId: 'live', status: 'RUNNING', mode: 'EXECUTE', steps: [], abnormals: [] };
  assert.equal(preferredRun([done, judge, live], '')?.runId, 'live');
  assert.equal(preferredRun([done, live], 'done')?.runId, 'done');
  assert.equal(preferredRun([done], '')?.runId, 'done');
});

test('a single-click publication cannot cross models while review is pending', async () => {
  const calls: string[] = [];
  let releaseReview: ((result: Approval) => void) | undefined;
  const controller = new TestingController(async (_modelId, method) => {
    calls.push(method);
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    if (method === 'test.publish.review') return new Promise<Approval>(resolve => { releaseReview = resolve; });
    throw new Error('Unexpected request: ' + method);
  }, async (_modelId, method) => { throw new Error('Unexpected human operation: ' + method); });
  controller.selectModel('one');
  await controller.acceptImport({ ...makeSpecification('one', '流程'), review_status: 'PENDING_REVIEW', revision: 'r1' }, 'one');
  controller.patch({ phase: 'review', preflight: { hash: 'check', errors: [], warnings: [], frozen_steps: [] } });
  const pending = controller.publish();
  controller.selectModel('two');
  releaseReview?.({ bindingMessage: 'model-one-only', preflight: { errors: [], warnings: [], frozen_steps: [] } });
  await pending;
  assert.equal(controller.getSnapshot().publication, undefined);
  assert.equal(controller.getSnapshot().draft, undefined);
  assert.ok(calls.includes('test.publish.review'));
  assert.ok(!calls.includes('test.publish.approve'));
});

test('frame evidence uses native timing, precise raw samples and blockage explanations', () => {
  const rendered = renderToStaticMarkup(React.createElement(EvidenceTable, { value: [
    { telemetry_id: 'Yaw', frame_sequence: '701', receive_time_ns: '1796691600123456789', age_ms: 750, max_age_ms: 500, reason: 'STALE',
      raw: '18446744073709551615', value: 12.5 },
    { telemetry_id: 'Roll', available_samples: 2, required_samples: 10, reason: 'HISTORY_MISSING' },
  ] }));
  assert.match(rendered, /701/);
  assert.match(rendered, /18446744073709551615/);
  assert.match(rendered, /0\.75 s/);
  assert.match(rendered, /数据过期（上限 0\.5 s）/);
  assert.match(rendered, /缺少历史样本（当前 2 \/ 10 条）/);
  const history = normalizeHistoryEvidence({ telemetry_id: 'YawInternal', reference: 'udp-b/pkt-1/Yaw' });
  assert.deepEqual(history, { telemetry_id: 'YawInternal', reference: 'udp-b/pkt-1/Yaw', telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' });
  assert.deepEqual(telemetryAtom({ identity: { telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' } }),
    { kind: 'STRUCTURED', telemetry_ref: { telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' }, source_id: 'udp-b', packet_id: 'pkt-1', value_source: 'ENGINEERING', op: 'equal', value: '' });
});

test('creating a draft from telemetry discards the previous publication selection and deduplicates references', async () => {
  const controller = new TestingController(async (_modelId, method) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    throw new Error('Unexpected request: ' + method);
  }, async () => { throw new Error('Unexpected human operation'); });
  controller.selectModel('fixture');
  const old = { specification_id: 'old-spec', publication_revision: 1 };
  controller.patch({ publication: old, publications: [old] });
  const definition = { identity: { telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' } };
  assert.equal(controller.addTelemetry([definition, definition, { ...definition, identity: { ...definition.identity, sourceId: 'udp-c' } }]), true);
  const state = controller.getSnapshot();
  assert.equal(state.publication, undefined);
  assert.deepEqual(state.publications, []);
  assert.equal(state.draft?.steps[0].expectation?.atoms.length, 2);
  assert.equal(state.draft?.steps[0].expectation?.timeout_ms, 0);
});

test('changing a branch to a command clears the old branch execution mode', () => {
  const step = makeStep('CONDITIONAL_SINGLE');
  const changed = changeStepKind({ ...step, payload: { ...step.payload, conditional_branches: [{ branch_id: 'old' }] } }, 'COMMAND');
  assert.equal(changed.step_kind, 'COMMAND');
  assert.equal(changed.payload?.dispatch_mode, 'FIXED');
  assert.equal(changed.payload?.conditional_branches, undefined);
  assert.equal(changed.step_id, step.step_id);
});

test('switching value source clears stale raw fields and ProcessEvents renders occurred_at_utc', () => {
  const switched = switchValueSource({
    kind: 'STRUCTURED', telemetry_ref: 'Yaw', value_source: 'RAW', op: 'between',
    raw_target: '0x01', raw_lower: '0x01', raw_upper: '0x02', lower: 1, upper: 2, value: '0x01',
  }, 'ENGINEERING');
  assert.equal(switched.value_source, 'ENGINEERING');
  assert.equal(switched.value, '');
  assert.equal(switched.raw_target, undefined);
  assert.equal(switched.raw_lower, undefined);
  assert.equal(switched.raw_upper, undefined);
  assert.equal(switched.lower, undefined);
  assert.equal(switched.upper, undefined);

  const html = renderToStaticMarkup(React.createElement(ProcessEvents, {
    events: [{ occurred_at_utc: '2026-12-09T01:02:03.456Z', rule_name: '过压急停', message: '触发告警', test_monitor_scope: 'GLOBAL' },
      { occurred_at_utc: '2026-12-09T01:02:04.456Z', rule_name: '压力', message: '告警解除', test_monitor_scope: 'PHASE',
        phase_start_step_id: 'S1', phase_end_step_id: 'S2' }],
  }));
  assert.match(html, /全局/);
  assert.match(html, /阶段/);
  assert.match(html, /S1 → S2/);
  assert.match(html, /过压急停/);
  assert.match(html, /触发告警/);
  assert.doesNotMatch(html, /<td>—<\/td>/);

  const lifecycleHtml = renderToStaticMarkup(React.createElement(ProcessEvents, {
    events: [
      { occurred_at_utc: '2026-12-09T01:02:03.456Z', kind: 'SESSION_STARTED', test_monitor_scope: 'PHASE' },
      { occurred_at_utc: '2026-12-09T01:05:06.789Z', kind: 'SESSION_STOPPED', test_monitor_scope: 'PHASE' },
    ],
  }));
  assert.match(lifecycleHtml, /is-lifecycle/);
  assert.match(lifecycleHtml, /监视开始/);
  assert.match(lifecycleHtml, /监视停止/);
  assert.doesNotMatch(lifecycleHtml, /SESSION_STARTED|SESSION_STOPPED|监视规则|>阶段</);
});

test('run comparison and failed step selection support software regression workflows', () => {
  const baseline = {
    steps: [
      { stepId: 's1', name: '开机', status: 'PASS' },
      { stepId: 's2', name: '切模式', status: 'FAIL' },
      { stepId: 's3', name: '稳态判读', status: 'TIMEOUT' },
    ],
  };
  const regression = {
    steps: [
      { stepId: 's1', name: '开机', status: 'PASS' },
      { stepId: 's2', name: '切模式', status: 'PASS' },
      { stepId: 's3', name: '稳态判读', status: 'FAIL' },
    ],
  };
  assert.deepEqual(failedStepIdsOf(baseline.steps), ['s2', 's3']);
  const diff = compareRuns(baseline, regression);
  assert.equal(diff.fixedCount, 1);
  assert.equal(diff.regressedCount, 0);
  assert.equal(diff.stillFailedCount, 1);
  assert.equal(diff.passedCount, 1);
  assert.equal(diff.rows.find(row => row.stepId === 's2')?.change, 'fixed');
  assert.equal(diff.rows.find(row => row.stepId === 's3')?.change, 'still_failed');
});

test('sequence explorer puts live work above the pending queue and leaves publication selection to review', () => {
  const html = renderToStaticMarkup(React.createElement(RunExplorer, {
    modelId: 'fixture',
    liveRuns: [
      { runId: 'archived', mode: 'EXECUTE', status: 'PASS', name: '结束任务', steps: [], abnormals: [] },
      { runId: 'judge', mode: 'JUDGE', status: 'RUNNING', name: '伴随任务', steps: [], abnormals: [] },
      { runId: 'execute', mode: 'EXECUTE', status: 'WAITING_CONFIRMATION', name: '当前任务', steps: [], abnormals: [] },
    ],
    queue: [{ queueItemId: 'next', specificationId: 'next', name: '排队任务', publicationRevision: 2, selectedSteps: ['a'] }],
    call: async () => { throw new Error('Rendering the explorer should not call the runtime'); },
    onRefresh() {}, onStartQueueItem() {}, onEditQueueItem() {}, onSelectRun() {}, onOpenReview() {}, onQueueChanged() {},
  }));
  assert.ok(html.indexOf('data-list="current"') < html.indexOf('data-list="queue"'));
  assert.ok(html.indexOf('当前任务') < html.indexOf('伴随任务'));
  assert.match(html, /title="当前任务[^"]*" aria-current="true"/);
  assert.match(html, /aria-label="刷新测试序列"/);
  assert.match(html, /title="排队任务 · 第 2 版 · 1 步 · 本机发令"/);
  assert.match(html, /aria-label="启动 排队任务" disabled/);
  assert.match(html, /aria-label="更多操作 排队任务" aria-haspopup="menu" aria-expanded="false"/);
  assert.match(html, /打开审核固化/);
  assert.doesNotMatch(html, /结束任务|已固化细则/);
});

test('structured authoring separates global and phase rules, trigger and verdict timing', async () => {
  const { Authoring } = await import('../packages/vtsuite-testing-ui/src/authoring.js');
  const { companionMonitoring } = await import('../packages/vtsuite-testing-ui/src/companion-monitoring.js');
  const step = { ...makeStep('COMMAND'), sequence: 1, payload: { command_source: 'bin' }, dispatch: { mode: 'CONDITION' }, expectation: { atoms: [{kind:'STRUCTURED' as const, telemetry_ref:'test1'}] } };
  const profile = { profile_id: 'pack', name: '工况', groups: [{ name: '温度', rules: [
    { rule_id: 'a', name: '全程' }, { rule_id: 'b', name: '启动' }, { rule_id: 'c', name: '停用', enabled: false },
  ] }] };
  const snapshot = { profile_id: 'pack', step_scoped_guards: [
    { rule_id: 'b', start_step_id: step.step_id, end_step_id: step.step_id, violation_action: 'ALARM' },
  ] };
  const spec = { ...makeSpecification('test'), steps: [step], monitoring_snapshot: snapshot };
  const monitoring = companionMonitoring(spec, [profile]);
  assert.deepEqual(monitoring.globalRules.map(rule => rule.id), ['a']);
  assert.deepEqual(monitoring.stages.map(stage => stage.start), [step.step_id]);
  const renderAuthor = (showMonitor: boolean) => renderToStaticMarkup(React.createElement(Authoring, {
    showMonitor, specification: { ...spec, monitoring_snapshot: { ...snapshot, profile } }, dirty: false, busy: false,
    definitions: [], resources: { protocols: [], bins: [], firmware: [] }, async loadMonitoringProfiles() { return [profile]; },
    onNew() {}, onSave() {}, onImport() {}, onRemove() {}, onReview() {}, onUpdate() {},
  }));
  const html = renderAuthor(false);
  const rules = renderAuthor(true);
  assert.match(rules, /过程判读规则列表/);
  assert.match(rules, /全程/);
  assert.match(rules, /启动/);
  assert.doesNotMatch(html, /表格速编|结构化精编|BIN 制品|等待触发超时/);
  for (const label of ['执行步骤', '过程判读', '高级设置', 'BIN 指令文件'])
    assert.ok(html.includes(label), label);
  // Timing constraints stay collapsed behind clickable clock pills until opened.
  assert.equal(html.match(/class="vt-timing-summary-pill"/g)?.length, 2);
  assert.equal(html.match(/class="vt-timing-summary-pill" aria-expanded="false" aria-controls="[^"]+" title="时间约束 · [^"]+"/g)?.length, 2);
  assert.doesNotMatch(html, /class="vt-timing-bar"/);
});

test('phase authoring shows only stored phases and shares the step header with its tools', async () => {
  const { Authoring } = await import('../packages/vtsuite-testing-ui/src/authoring.js');
  const specification = { ...makeSpecification('test'), phases:[{phase_id:'a',name:'状态确认'}],
    steps:[{...makeStep('COMMAND'),phase_id:'a',sequence:1}] };
  const html = renderToStaticMarkup(React.createElement(Authoring, {
    specification, dirty:false,busy:false,definitions:[],resources:{protocols:[],bins:[],firmware:[]},
    async loadMonitoringProfiles(){return []},onNew(){},onSave(){},onImport(){},onRemove(){},onReview(){},onUpdate(){},
  }));
  assert.doesNotMatch(html,/流程说明|初始设置|vt-phase-quick/);
  assert.match(html,/<header>[^]*?步骤配置<\/strong><div class="vt-phase-fields vt-phase-scope vt-step-tools">.*所属阶段.*状态确认.*插入步骤.*复制.*删除.*<\/header>/s);
});

test('import selects the new document content instead of retaining the previous monitor tab',async()=>{
  const controller=new TestingController(async()=>({specifications:[],publications:[]}),async()=>({}));
  controller.selectModel('model');
  controller.patch({showMonitor:true});
  const spec=makeSpecification('model','导入');
  await controller.acceptImport({...spec,steps:[{step_id:'step',step_name:'通电',step_kind:'COMMAND',sequence:1}]},'model');
  assert.equal(controller.getSnapshot().showMonitor,false);
  await controller.acceptImport({...spec,monitoring_snapshot:{profile:{groups:[]}}},'model');
  assert.equal(controller.getSnapshot().showMonitor,true);
});
