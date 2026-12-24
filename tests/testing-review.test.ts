import { needsReception, startError, TelemetryStartAlert } from '../packages/vtsuite-testing-ui/src/start-alert.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { reviewFieldLoader, reviewParameters } from '../packages/vtsuite-testing-ui/src/review-fields.js';
import { ReviewDefinitions } from '../packages/vtsuite-testing-ui/src/telemetry-label.js';
import { ReviewLayouts } from '../packages/vtsuite-testing-ui/src/review-hex.js';
import { Review, ReviewBytes, ReviewDetails } from '../packages/vtsuite-testing-ui/src/review.js';
import { makeSpecification, makeStep, withSteps, type Expectation, type Preflight, type Publication } from '../packages/vtsuite-testing-ui/src/model.js';

const command = { ...makeStep('COMMAND'), step_name: '示例指令',
  payload: { command_id: 'TC_001', parameters: { 采样间隔: 0 } } };
const verdict = { ...makeStep('VERDICT'), step_name: '电压检查',
  dispatch: { mode: 'DELAY', delay_ms: 1250, anchor: 'PREVIOUS_STEP' },
  expectation: { timeout_ms: 10000, atoms: [{ kind: 'STRUCTURED' as const, telemetry_ref: 'test1', op: 'between', lower: 0, upper: 16 }] } };
const draft = { ...withSteps(makeSpecification('fixture', '当前测试'), [command, verdict]), revision: 'local', review_status: 'PENDING_REVIEW' };
const endpoint = { host: '127.0.0.1', port: 50006, mode: 'simulation' };
const frozen = { step_id: command.step_id, compiled_commands: ['TC_001', 'TC_002'].map(command_id =>
  ({ command_id, target_type: 'standard', interface_snapshot: endpoint, wire_hex: 'ABCDEF00' })) };
const preflight: Preflight = { errors: [], warnings: [], frozen_steps: [frozen] };
const release: Publication = { specification_id: draft.specification_id, publication_revision: 1,
  specification: { ...draft, name: '已发布示例' }, frozen_steps: [frozen] };

const render = (props: Partial<React.ComponentProps<typeof Review>>) => renderToStaticMarkup(React.createElement(Review, {
  dirty: false, busy: false, publications: [], onAuthor() {}, onCheck() {}, onApprove() {}, onSelectPublication() {}, onLaunch() {},
  ...props,
}));

test('overview keeps destination details per step and omits duplicate review actions', () => {
  const html = render({ specification: draft, preflight: { ...preflight,
    errors: [{ step_id: verdict.step_id, field: 'expectation/1', message: '操作符 equal 缺少数字 value。' }],
    warnings: [{ message: '监视未启动。' }] } });
  assert.equal(html.match(/<table /g)?.length, 1);
  assert.equal(html.match(/aria-expanded="false"/g)?.length, 2);
  assert.doesNotMatch(html, /发送目标|辅助审阅|打开运行监视|127\.0\.0\.1:50006/);
  assert.match(html, /电压检查.*1\.25 s.*test1 ∈ \[0, 16\].*请填写有效的数字目标值/);
  assert.match(html, /监视未启动/);
  assert.match(html, /disabled="">批准并固化发布/);
  assert.doesNotMatch(html, /step-[a-z0-9]+|equal|between|DELAY|ABCDEF00|HEX/);
});

test('published views show one status and one set of operations with only their own steps', () => {
  const html = render({ specification: draft, preflight, publication: release, publications: [release] });
  assert.equal(html.match(/class="vt-test-status"/g)?.length, 1);
  assert.match(html, /第 1 版/);
  assert.match(html, /更多操作/);
  assert.match(html, /直接执行/);
  assert.doesNotMatch(html, /当前测试|当前版本已固化|批准并固化发布|重新预检|Rev #|HEX|ABCDEF00/);
  const publishedOnly = render({ publication: release, publications: [release] });
  assert.match(publishedOnly, /已发布示例/);
  assert.doesNotMatch(publishedOnly, /当前草稿/);
});

test('an edited draft cannot reuse a published snapshot or an earlier preflight', () => {
  const html = render({ dirty: true, specification: draft, preflight, publication: release, publications: [release] });
  assert.match(html, /当前测试/);
  assert.doesNotMatch(html, /已发布示例|127\.0\.0\.1:50006|直接执行/);
  assert.match(html, /未保存修改/);
  assert.match(html, /disabled="">批准并固化发布/);
});

test('review marks only the conditional wait as unlimited when its limit is omitted or zero', () => {
  for (const timeout_ms of [undefined, 0]) {
    const step = { ...verdict, dispatch: { mode: 'CONDITION', timeout_ms, criteria_group: verdict.expectation } };
    const html = renderToStaticMarkup(React.createElement(ReviewDetails, {
      step, index: 0, name: '条件触发', issues: [], checked: true, showTargets: false,
    }));
    assert.match(html, /步骤触发.*等待上限 不限时.*结果判读.*判读时限 10 s/s);
    assert.doesNotMatch(html, /等待上限 (0|15) s/);
  }
});

test('review shows unlimited result waits separately from the saved trigger limit', () => {
  for (const timeout_ms of [undefined, 0]) {
    const step = { ...verdict, dispatch: { mode: 'CONDITION', timeout_ms: 250, criteria_group: verdict.expectation },
      expectation: { ...verdict.expectation, timeout_ms, stable_for_ms: 4000 } };
    const html = renderToStaticMarkup(React.createElement(ReviewDetails, {
      step, index: 0, name: '结果等待', issues: [], checked: true, showTargets: false,
    }));
    assert.match(html, /等待上限 0\.25 s.*结果判读.*不限时 · 连续满足 4 s/s);
    assert.doesNotMatch(html, /判读时限 0 s/);
  }
});

test('row details keep parameters, trigger, result formula and encoded bytes available for inspection', () => {
  const step = { ...command, dispatch: { mode: 'CONDITION', timeout_ms: 3000, after_condition_delay_ms: 500, criteria_group: verdict.expectation },
    expectation: { timeout_ms: 15000, stable_for_ms: 100, atoms: [{ kind: 'FORMULA' as const, expression: 'test2 > test1' }] } };
  const html = renderToStaticMarkup(React.createElement(ReviewDetails, { step, index: 0, name: 'TC_001',
    frozen, issues: [], checked: true, showTargets: false }));
  assert.match(html, /等待上限 3 s/);
  assert.equal(html.match(/0\.5 s/g)?.length, 1);
  assert.match(html, /采样间隔<\/dt><dd>0/);
  assert.match(html, /test2 &gt; test1/);
  assert.match(html, /判读时限 15 s/);
  assert.match(html, /连续满足 0.1 s/);
  assert.match(html, /查看指令字节/);
  assert.doesNotMatch(html, /AB CD EF 00/);
  const bytes = renderToStaticMarkup(React.createElement(ReviewBytes, { commands:frozen.compiled_commands, multipleTargets:false }));
  assert.match(bytes, /AB CD EF 00/);
  assert.doesNotMatch(html, /127\.0\.0\.1|step-[a-z0-9]+/);
});

test('expanded call diagnostics stay on their nested step, even with a missing compiled command', () => {
  const nested = { ...verdict, step_id: 'call-12345', step_name: '子细则判读' };
  const html = render({ specification: draft, preflight: { ...preflight, expanded_steps: [command, nested],
    errors: [{ step_id: nested.step_id, message: '条件触发需要填写判发条件。' }] } });
  assert.match(html, /子细则判读.*阻断/);
  assert.doesNotMatch(html, /call-12345|电压检查/);
});

test('branch commands stay paired to their branch id when compiled results omit an invalid branch', () => {
  const step = { ...makeStep('CONDITIONAL_SINGLE'), payload: {
    conditional_branches: [
      { branch_id: 'one', name: '未找到的分支', payload: { command_id: 'TC_003' } },
      { branch_id: 'two', name: '已找到的分支', payload: { command_id: 'TC_004' } },
    ],
  } };
  const html = renderToStaticMarkup(React.createElement(ReviewDetails, { step, index: 0, name: '2 个分支',
    frozen: { compiled_branches: [{ branch_id: 'two', compiled_commands: [{ command_id: 'TC_004', wire_hex: '0011' }] }] },
    issues: [], checked: true, showTargets: false }));
  assert.doesNotMatch(html.split('已找到的分支')[0], /查看指令字节/);
  assert.match(html.split('已找到的分支')[1], /查看指令字节/);
  assert.doesNotMatch(html, /00 11/);
});

test('missing telemetry reception opens an alert for either way of starting a run', () => {
  assert.ok(needsReception(startError({ code: 'TELEMETRY_NOT_LISTENING' })));
  assert.ok(needsReception(startError(new Error('主动执行前请开始接收遥测。'))));
  assert.ok(!needsReception(startError(new Error('队列项已切换或移除'))));
  const html = renderToStaticMarkup(React.createElement(TelemetryStartAlert, { dismiss() {} }));
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /无法启动执行/);
  assert.match(html, /开始接收遥测/);
});

test('review summary offers expand-all and compact criterion tags without empty detail columns', () => {
  const step = { ...command, payload: { ...command.payload, protocol_resource_id:'r' } };
  const html = renderToStaticMarkup(React.createElement(ReviewDetails, { step, index: 0, name:'TC_001', frozen,
    issues: [], checked: true, showTargets:true, resources:{protocols:[{id:'r',label:'Test_TC.json'}],bins:[],firmware:[]} }));
  assert.doesNotMatch(html,/步骤触发|立即执行|结果判读|未设置/);
  assert.equal(html.match(/采样间隔/g)?.length,1);
  assert.match(html,/<footer[^>]*>.*Test_TC.json.*已固化接口.*127\.0\.0\.1:50006.*查看指令字节.*<\/footer>/);
  const many = {...verdict, expectation:{...verdict.expectation,atoms:Array(4).fill(verdict.expectation.atoms[0])}};
  const summary = render({specification:withSteps(draft,[step,many]),preflight});
  assert.match(summary,/全部展开/);
  assert.match(summary,/全部满足 · 4 条判据/);
  assert.match(summary,/data-kind="COMMAND">发令/);
  assert.match(summary,/data-kind="VERDICT">纯判读/);
  assert.match(summary,/<code>TC_001<\/code>/);
  assert.doesNotMatch(summary,/采样间隔/);
});

test('review preserves original meanings and encoded values and separates automatic fields', () => {
  const result = reviewParameters({parameters:{开关:1,字节:17,长度:0,原码:'0011'}}, [], [
    {name:'开关',input_options:[{value:1,label:'A开机'}]},
    {name:'字节',input_type:'uint08'}, {name:'校验',input_type:'校验和'}, {name:'长度',input_type:'自动长度'},
  ]);
  assert.deepEqual(result.rows,[{name:'开关',value:'A开机 (1)'},{name:'字节',value:'17',hex:'0x11'},{name:'原码',value:'0011'}]);
  assert.deepEqual(result.notes,['校验和自动计算','长度自动计算']);
  const compiled = reviewParameters({parameters:{周期:7}},[{parameters:{周期:8}}],[]);
  assert.deepEqual(compiled.rows,[{name:'周期',value:'8',hex:'0x08'}]);
});

test('review describes only expanded commands, shares pages, and rejects mismatched protocol versions', async () => {
  const offsets:unknown[] = [];
  const loader = reviewFieldLoader(async (method,args) => {
    assert.equal(method,'tc.command.describe');
    offsets.push(args.fieldOffset);
    return {protocolVersion:'v1',definition:{parameters:[{name:args.fieldOffset?'B':'A'}]},nextFieldOffset:args.fieldOffset?null:1};
  });
  assert.deepEqual(offsets,[]);
  const first = loader.load('r','c','v1');
  assert.equal(loader.load('r','c','v1'),first);
  assert.deepEqual(await first,[{name:'A'},{name:'B'}]);
  assert.deepEqual(offsets,[0,1]);
  await assert.rejects(loader.load('r','c','v0'),/协议版本已变化/);
  loader.dispose();
});

test('expand-all bounds concurrent field reads even for many distinct commands', async () => {
  let active = 0, maximum = 0, completed = 0;
  const loader = reviewFieldLoader(async () => {
    maximum = Math.max(maximum, ++active);
    await Promise.resolve();
    active--; completed++;
    return { definition:{parameters:[]} };
  });
  await Promise.all(Array.from({length:23},(_,i)=>loader.load('protocol','cmd'+i,'')));
  assert.equal(maximum,4);
  assert.equal(completed,23);
  loader.dispose();
});

test('review HEX uses the encoded field offsets for the selected physical command and shows datagram boundaries', () => {
  const field = { name:'指令字', fieldIndex:2, offset:0, length:2 };
  const command = { physical_step_id:'branch#cmd-1', wire_hex:'90AB91CD', command_payload_hex:'ABCD' };
  const layout = {
    datagram_sizes:[2,2],
    field_map:[field],
    wire_field_map:[
      { name:'帧头', fieldIndex:0, offset:0, length:1 }, { ...field, offset:1, length:1 },
      { name:'续帧', fieldIndex:0, offset:2, length:1 }, { ...field, offset:3, length:1 },
    ],
  };
  const bytes = React.createElement(ReviewBytes, { commands:[command], multipleTargets:false });
  const formatted = (id: string) => renderToStaticMarkup(React.createElement(ReviewLayouts.Provider, {
    value:{ byCommand:{[id]:'layoutA'}, maps:{layoutA:layout} },
  }, bytes));
  const html = formatted(command.physical_step_id);
  assert.match(html, /发送报文.*第 1 帧.*field-1" title="帧头 · 偏移 0 · 1 字节">90.*第 2 帧.*续帧 · 偏移 2 · 1 字节">91/s);
  assert.match(html, /指令载荷.*指令字 · 偏移 0 · 2 字节">AB/s);
  assert.equal(html.match(/class="vtc-byte field-3"/g)?.length,4);
  assert.equal(html.replace(/<span[^>]*>([A-F0-9]{2})<\/span>/g, '[$1]').match(/\[[A-F0-9]{2}\]/g)?.join(''), '[90][AB][91][CD][AB][CD]');
  const legacy = formatted('another-command');
  assert.match(legacy,/90 AB 91 CD.*AB CD/s);
  assert.doesNotMatch(legacy,/field-|第 1 帧/);
});

test('direct review HEX reuses the source map without duplicating bytes and paginates large commands', () => {
  const hex = 'AB'.repeat(1300);
  const html = renderToStaticMarkup(React.createElement(ReviewLayouts.Provider, {
    value:{byCommand:{a:'L'},maps:{L:{field_map:[{offset:0,length:1300,fieldIndex:0,name:'数据'}],datagram_sizes:[200,100]}}},
  }, React.createElement(ReviewBytes, {
    commands:[{physical_step_id:'a',wire_hex:hex,command_payload_hex:hex.toLowerCase()}],multipleTargets:false,
  })));
  assert.match(html,/共 1300 字节.*下一段/s);
  assert.equal(html.match(/class="vtc-byte field-1"/g)?.length,512);
  assert.doesNotMatch(html,/指令载荷|第 1 帧/);
});

test('overlapping review fields share a byte and uncovered bytes stay visible', () => {
  const html = renderToStaticMarkup(React.createElement(ReviewLayouts.Provider, {
    value: { byCommand: {a:'L'}, maps: {L: {field_map: [
      {offset:0,length:2,fieldIndex:0,name:'分钟'}, {offset:1,length:2,fieldIndex:1,name:'小时'},
    ]}} },
  }, React.createElement(ReviewBytes, {
    commands:[{physical_step_id:'a',wire_hex:'01020304',command_payload_hex:'01020304'}],multipleTargets:false,
  })));
  assert.match(html, /分钟 · 偏移 0 · 2 字节\s+小时 · 偏移 1 · 2 字节">02/);
  assert.match(html, /class="vtc-byte" title="偏移 3">04/);
  assert.equal(html.match(/class="vtc-byte[ "]/g)?.length,4);
});

test('expanded review pairs trigger and verdict before parameters and preserves the order of named criteria', () => {
  const group: Expectation = { logic: 'OR', atoms: [
    { kind: 'STRUCTURED' as const, telemetry_ref: 'source/packet/H', op: 'less', value: 100 },
    { kind: 'STRUCTURED' as const, telemetry_ref: 'CNT', telemetry_name: '指令计数', op: 'counter_increment', increment_mode: 'any' },
  ] };
  const step = { ...command, dispatch: { mode: 'CONDITION', criteria_group: group },
    expectation: { ...verdict.expectation, atoms: [group.atoms[1], { kind: 'FORMULA' as const, expression: 'a > b' }] } };
  const html = renderToStaticMarkup(React.createElement(ReviewDefinitions.Provider, { value: [
    { id: 'H', name: '高度', sourceId: 'source', packetId: 'packet' },
    { id: 'H', name: '另一通道', sourceId: 'other', packetId: 'packet' },
  ] }, React.createElement(ReviewDetails, { step, index: 0, name: '发令', issues: [], checked: true, showTargets: false })));
  assert.match(html, /步骤触发.*任一满足 · 2 条.*高度 &lt; 100.*vt-criterion-id.*H · source · packet.*指令计数.*结果判读.*全部满足 · 2 条.*指令计数.*data-formula="true".*a &gt; b.*指令参数/s);
  assert.equal(html.match(/class="vt-review-criterion"/g)?.length, 4);
  assert.doesNotMatch(html, /另一通道|满足以下任一条件|满足以下全部条件/);
});
