import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {ReportRun, ReportItem} from '../packages/vtsuite-library-ui/src/report-types.js';
import {prepareReport, ReportPreview} from '../packages/vtsuite-testing-ui/src/report-preview.js';

const item: ReportItem = {
  id: '1', name: '温度', verdict: 'FAIL', actual: '35', requirement: '≤ 30', selected: true, plot: true,
  startNs: '1600000000000000000', endNs: '1600000005000000000', variables: [{telemetryId:'TEMP'}],
  options:{group:'总图', variables: [{telemetryId:'REF'}]},
};
const run: ReportRun = {runId: 'test', modelId: 'model', kind: 'testing', name: '工况 A', status:'FAIL',
  commands:[], items:[item], anomalies:[], databasePath:'D:\\A.sqlite'};

test('merged plots are per run and compatible judgement window; unselected rows never carry a picture', async () => {
  const first = {...run, items:[item, {...item, id:'2', variables:[{telemetryId:'OTHER'}]},
    {...item, id:'3', options:{...item.options, afterSec: 20}}, {...item, id:'4', thresholds:[30]},
    {...item, id:'5', selected:false, png:'stale-image'}]};
  const runs = [first, {...run, runId:'next'}];
  const original = structuredClone(runs);
  const calls: string[][] = [];
  const input = await prepareReport({runs,filename:'demo.docx'}, async (_, row) => {
    calls.push(row.variables.map(v => v.telemetryId));
    return {png:String(calls.length)};
  });
  assert.deepEqual(calls, [['TEMP','REF','OTHER'],['TEMP','REF'],['TEMP','REF'],['TEMP','REF']]);
  assert.deepEqual(input.runs[0].items.map(v => v.png), ['1',undefined,'2','3',undefined]);
  assert.equal(input.runs[0].items[1].plot, false);
  assert.equal(input.runs[1].items[0].png, '4');
  assert.deepEqual(runs, original);
});

test('missing records and plot errors are visible without changing the judgement', async () => {
  const {runs} = await prepareReport({filename:'demo', runs:[{...run, databasePath:undefined},run]},
    async () => {throw new Error('录制缺失');});
  assert.match(runs[0].items[0].warning!, /未关联/);
  assert.equal(runs[1].items[0].warning, '录制缺失');
  assert.equal(runs[1].items[0].verdict, 'FAIL');
});

test('preview counts completed judgements only, independent of export choices', () => {
  const html = renderToStaticMarkup(React.createElement(ReportPreview, {
    runs:[run, {...run, runId:'other', items:[{...item, selected:false, verdict:'PASS'},
      {...item, id:'s', verdict:'INCOMPLETE'}, {...item, id:'i', verdict:'INFO'}]}],
    onClose() {}, renderPlot: async () => ({png:''}), onExport: async () => ({path:''}),
  }));
  assert.match(html, /通过率 50%/);
  assert.match(html, /合并新建 Word/);
  assert.match(html, /追加到已有 Word/);
  assert.match(html, /未完成 1/);
  assert.match(html, /A.sqlite/);
});
