import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { reportVariableKey as key, selectedReportVariables } from '../packages/vtsuite-library-ui/src/judgement-output.js';
import type { ReportItem, ReportRun, ReportVariable } from '../packages/vtsuite-library-ui/src/report-types.js';
import { ReportPreview, comparisonSelection, prepareReport } from '../packages/vtsuite-testing-ui/src/report-preview.js';
import { stepReportItem } from '../packages/vtsuite-testing-ui/src/report-run.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';
import { makeStep } from '../packages/vtsuite-testing-ui/src/model.js';

const a = { telemetryId: 'A', sourceId: 'source', packetId: 'P', name: '电压' };
const b = { ...a, packetId: 'Q' };
const c = { ...a, sourceId: 'second' };
const reference = { telemetryId: 'X', name: '参考值' };
const item: ReportItem = {
  id: 'step-0', name: '校验电压', verdict: 'FAIL', selected: true, plot: true,
  requirement: 'A 与 B 均有效', actual: 'A=10，B=0', variables: [a, b, c],
  startNs: '1600000000000000000', endNs: '1600000001000000000',
};
const run = (row: ReportItem): ReportRun => ({
  modelId: 'm', runId: 'r', kind: 'testing', status: 'FAIL', name: '测试', commands: [], anomalies: [],
  items: [row], databasePath: 'demo.sqlite',
});
const preview = (row: ReportItem) => renderToStaticMarkup(React.createElement(ReportPreview, {
  runs: [run(row)], renderPlot: async () => ({png:''}), onExport: async () => ({path:''}), onClose() {},
}));
async function generate(row: ReportItem) {
  const calls: ReportVariable[][] = [];
  const thresholds: number[][] = [];
  const original = structuredClone(row);
  const {runs} = await prepareReport({filename:'demo.docx', runs:[run(row)]}, async (_, part) => {
    calls.push(part.variables);
    thresholds.push(part.thresholds ?? []);
    return {png:'image'};
  });
  assert.deepEqual(row, original);
  const result = runs[0].items[0];
  assert.equal(result.requirement, row.requirement);
  assert.equal(result.actual, row.actual);
  assert.equal(result.verdict, row.verdict);
  assert.ok(result.selected);
  return { calls, thresholds, result };
}

test('step plot selection uses the complete identity, keeps comparisons and leaves report results untouched', async () => {
  const selected = { ...item, options: {plotVariableKeys:[key(b)], variables:[reference]} };
  const html = preview(selected);
  assert.match(html, /判据曲线.*已选 1 \/ 3.*全选.*清空/s);
  assert.match(html, /电压.*A · source · Q.*参考值.*对比曲线不参与判读/s);
  assert.deepEqual((await generate(selected)).calls, [[b, reference]]);
  const request = comparisonSelection([...item.variables, reference], selected, () => {});
  assert.deepEqual(request.comparison?.excluded, [...item.variables, reference]);
  assert.deepEqual(request.comparison?.archived, []);
  assert.deepEqual((await generate(item)).calls, [item.variables]);
});

test('explicitly empty selections never render all curves or change the text verdict', async () => {
  const empty = { ...item, options:{plotVariableKeys:[]} };
  assert.match(preview(empty), /未选择出图变量/);
  const {calls, result} = await generate(empty);
  assert.deepEqual(calls, []);
  assert.equal(result.plot, false);
  assert.equal(result.png, undefined);
  assert.ok(result.warning);
  const onlyReference = { ...empty, variables:[a], thresholds:[10], options:{plotVariableKeys:[], variables:[reference]} };
  assert.match(preview(onlyReference), /仅绘制对比曲线/);
  const ref = await generate(onlyReference);
  assert.deepEqual(ref.calls, [[reference]]);
  assert.deepEqual(ref.thresholds, [[]]);
  assert.deepEqual(ref.result.thresholds, [10]);
});

test('step presets are editable before a run and bare IDs resolve only to a single archived binding', () => {
  const bare = { telemetryId:'A' };
  assert.deepEqual(selectedReportVariables([a,a], [key(bare)]), [a]);
  assert.deepEqual(selectedReportVariables([a,b,c], [key(bare)]), []);
  assert.deepEqual(selectedReportVariables([a,b,c], [key(c)]), [c]);
  const atoms = [a,b].map(({name,...telemetry_ref}) => ({ kind:'STRUCTURED' as const, telemetry_ref, telemetry_name:name, op:'equal', value:1 }));
  const expectation = { atoms, report: { plotVariableKeys: [key(a)] } };
  const html = renderToStaticMarkup(React.createElement(StepEditor, {
    step: {...makeStep('VERDICT'), expectation}, update() {}, definitions: [],
    resources: {protocols:[], bins:[], firmware:[]},
  }));
  assert.match(html, /报告设置.*判据曲线.*已选 1 \/ 2.*电压.*A · source · P/s);
  const row = stepReportItem({expectation: {atoms:[{telemetry_ref:'A', telemetry_name:'电压'}]},
    diagnostics: [{telemetry_id:'source/P/A', source_id:'source', packet_id:'P'}]}, 0);
  assert.deepEqual(row.variables, [a]);
  const multiple = stepReportItem({expectation: {atoms:[{telemetry_ref:'A', telemetry_name:'电压'}]},
    diagnostics: [{telemetry_id:'source/P/A', telemetryName:'母线电压'}, {telemetry_id:'source/Q/A'}]}, 0);
  assert.deepEqual(multiple.variables.map(v => v.name), ['母线电压', undefined]);
});

test('monitor calculation inputs and plot-only bindings ignore STEP selections', async () => {
  const options = {plotVariableKeys:[]};
  for (const extra of [{ruleId:'R', plotOnly:true}, {calculations:[{method:'SUM',inputs:[a,b],label:'和',criterion:{}}]}]) {
    const process = {...item, ...extra, options};
    assert.doesNotMatch(preview(process), /判据曲线/);
    assert.deepEqual((await generate(process)).calls, [item.variables]);
  }
});
