import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReportRun } from '../packages/vtsuite-library-ui/src/report-types.js';
import { comparisonSelection, prepareReport, ReportPreview } from '../packages/vtsuite-testing-ui/src/report-preview.js';
import { readReportRun, stepReportItem } from '../packages/vtsuite-testing-ui/src/report-run.js';
import type { Call } from '../packages/vtsuite-testing-ui/src/model.js';

const id = '2d892e84-7c4e-48fc-b656-c3332a888636';
const startedAtUtc = '2026-12-13T13:08:13.909Z';
const finishedAtUtc = '2026-12-13T13:08:27.206Z';
const step = {name: 'test1', status: 'NOT_RUN', phase: 'DISPATCH', startedAtUtc, finishedAtUtc,
  expectation: {atoms: [{kind:'STRUCTURED', telemetry_ref:'test1', op:'equal', value:1}], timeout_ms:10000}};
const run: ReportRun = {kind:'testing', modelId:'m', runId:id, name:'test1', status:'STOPPED', startedAtUtc, finishedAtUtc,
  databasePath:'D:/data/' + id + '.sqlite', commands:[], anomalies:[], evidenceSha256:'f'.repeat(64),
  items:[stepReportItem(step,0,true)]};
const preview = (entry: ReportRun) => renderToStaticMarkup(React.createElement(ReportPreview, {
  runs: [entry], onClose() {}, renderPlot: async () => ({png:''}), onExport: async () => ({path:''}),
}));

test('stopped trigger reports step times without presenting them as measured judgement data', () => {
  const html = preview(run);
  assert.match(html,/等待触发时停止，未进入结果判读/);
  assert.doesNotMatch(html,/按步骤时段出图|预览并加入曲线/);
  assert.match(html,/21:08:13.909 至 21:08:27.206/);
  assert.doesNotMatch(html,/未保存判读区间|判读时段|\.sqlite|ffffffffff|2d892e84|通过率/);
  assert.match(preview({...run,databasePath:undefined}),/未关联遥测记录，可导出文字结果/);
});

test('the local calendar day is retained on crossing midnight, comparison curves hide internal identifiers', () => {
  const html = preview({...run, finishedAtUtc:'2026-12-13T16:04:00Z', items:[{...run.items[0],
    endNs:String(BigInt(Date.parse('2026-12-13T16:04:00Z')) * 1000000n), plot:true,
    options:{variables:[{sourceId:id, telemetryId:'TEMP', name:'温度'}]},
  }]});
  assert.match(html,/21:08:13.909 至 2026\/12\/14 00:04:00.000/);
  assert.match(html,/浏览选取对比曲线/);
  assert.doesNotMatch(html,/datalist|遥测名称或标识/);
  assert.match(html,/对比曲线不参与判读/);
  assert.doesNotMatch(html,/2d892e84/);
});

test('pending attribution remains undecided in the archive and the preview', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true, value:{getItem:()=>JSON.stringify({
    runs:{[id]:{attribution:{kind:'PENDING',reason:'复核环境'}}},
  })}});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'localStorage',previous);
    else Reflect.deleteProperty(globalThis,'localStorage');
  });
  const call = (async () => ({summary:run, run:{}, evidenceSha256:run.evidenceSha256,
    stepTotal:1, steps:[step], monitorEventTotal:0, monitorEvents:[], abnormalTotal:0, abnormalities:[]})) as Call;
  const record = await readReportRun(call,'m',id);
  assert.deepEqual(record.anomalies,['待查，复核环境']);
  assert.match(preview(record),/等待触发时停止/);
});

test('report membership and plotting use separate controls, disabled for unavailable recordings', () => {
  const html = preview(run);
  assert.match(html, /<input type="checkbox"[^>]*aria-label="纳入结果表 test1"[^>]*checked=""/);
  assert.match(html, /<input type="checkbox" aria-label="出图 test1" title="预览曲线并加入报告"\/>/);
  assert.match(html, /计划出图 0 张/);
  const plotted = preview({...run,items:[{...run.items[0],plot:true}]});
  assert.match(plotted, /<input type="checkbox" aria-label="出图 test1"[^>]*checked=""/);
  assert.match(plotted, /正在读取步骤时段的遥测数据/);
  assert.match(plotted, /计划出图 1 张/);
  // Plot controls should leave the full height of the detail pane for the graph.
  assert.match(plotted, /<\/aside><div class="vtr-control-panel">/);
  assert.match(plotted, /<main>.*<figure /s);
  assert.doesNotMatch(plotted.slice(plotted.indexOf('<main>')), /class="vtr-control-panel"|class="vtr-plot-labels"/);
  assert.doesNotMatch(html, /class="vtr-control-panel"|放大查看/);
  assert.doesNotMatch(plotted, /取消出图|vtr-plot-toggle/);
  assert.match(preview({...run,databasePath:undefined}), /disabled="" aria-label="出图 test1"/);
  assert.match(preview({...run,items:[{...run.items[0],selected:false,plot:true}]}), /请先勾选此项，纳入结果表/);
});

test('unusable time window or missing data cannot count as an exported plot', async () => {
  const item = {...run.items[0],plot:true};
  const plots = await prepareReport({filename:'demo.docx',runs:[{...run,items:[
    {...item, endNs:'0'}, item,
  ]}]}, async (_, row) => {
    assert.equal(row.startNs,item.startNs);
    return {png:''};
  });
  const rows = plots.runs[0].items;
  assert.match(rows[0].warning!, /时间区间/);
  assert.match(rows[1].warning!, /没有可用的遥测样本/);
  assert.ok(rows.every(row => row.selected && !row.plot && row.verdict === 'INCOMPLETE'));
});

test('comparison browse keeps source and packet identity and excludes existing curves', () => {
  const variable = {sourceId:'A', packetId:'P', telemetryId:'TEMP'};
  const second = {...variable, packetId:'Q'};
  const other = {...variable, sourceId:'B'};
  const completed: unknown[] = [];
  const request = comparisonSelection([variable, second, other, other, {telemetryId:'HISTORY'}],
    {...run.items[0], variables:[variable], options:{variables:[second]}},
    (rows, restore) => completed.push({rows, restore}));
  assert.deepEqual(request.comparison, { archived:[other, {telemetryId:'HISTORY'}], excluded:[variable, second] });
  assert.equal(request.max, 30);
  request.completed([{ identity: variable }, { identity: other, name:'温度' }, { identity: other, name:'温度' }]);
  request.cancelled();
  assert.deepEqual(completed.slice(), [{rows: [{...other, name:'温度', unit:''}], restore:true}]);
  const cancel = comparisonSelection([], run.items[0], (rows, restore) => completed.push({rows, restore}));
  cancel.cancelled(false);
  cancel.completed([{ identity: other }]);
  assert.deepEqual(completed.slice(1), [{rows:[],restore:false}]);
});

test('text-only detail keeps actual, requirement and conclusion without invoking plot generation', async () => {
  const row = stepReportItem({...step, expectation:{...step.expectation, report:{include:true, plot:'never'}}},0,true);
  assert.ok(row.selected && !row.plot);
  const output = await prepareReport({runs:[{...run,items:[row]}], append:false, filename:'report.docx'}, async () => assert.fail('unexpected plot'));
  const detail = output.runs[0].items[0];
  assert.ok(detail.selected && detail.requirement && detail.actual && detail.verdict);
  assert.ok(!detail.png);
});

test('readReportRun populates step trigger descriptions from step plans', async () => {
  const steps = [
    { name: '初始化发令', status: 'PASS', startedAtUtc, finishedAtUtc,
      stepPlan: { step_id: 's1', step_kind: 'COMMAND', dispatch: { mode: 'IMMEDIATE', anchor: 'TEST_STARTED' } } },
    { name: '自主检查', status: 'PASS', startedAtUtc, finishedAtUtc,
      stepPlan: { step_id: 's2', step_kind: 'VERDICT', dispatch: { mode: 'DELAY', anchor: 'ANCHOR_T0', delay_ms: 5000 } } },
  ];
  const call = (async () => ({ summary: { ...run, status: 'PASS' }, run: {}, evidenceSha256: run.evidenceSha256,
    stepTotal: 2, steps, monitorEventTotal: 0, monitorEvents: [], abnormalTotal: 0, abnormalities: [] })) as Call;
  const record = await readReportRun(call, 'm', id);
  assert.equal(record.items[0].trigger, '立即执行');
  assert.equal(record.items[1].trigger, 'T0后 5 s');
});
