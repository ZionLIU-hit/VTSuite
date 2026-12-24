import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {ReportRun, ReportItem} from '../packages/vtsuite-library-ui/src/report-types.js';
import {prepareReport, ReportPreview} from '../packages/vtsuite-testing-ui/src/report-preview.js';
import {exportReport} from '../packages/vtsuite-testing-ui/src/report-upload.js';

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

test('plot-only in monitoring and testing remains independent, without verdict, table or lost error on upload',async()=>{
  const only:ReportItem={...item, id:'plot', plotOnly:true, verdict:'INFO', actual:'旧结论',
    options:{group:'总图',plotLayout:'overlay',stepIds:['TEMP']}};
  const monitoring:ReportRun={...run,kind:'monitoring',items:[only]};
  const testing:ReportRun={...run,items:[{...only,ruleId:'R'},item]};
  const html=renderToStaticMarkup(React.createElement(ReportPreview,{
    runs:[monitoring],onClose(){},renderPlot:async()=>({png:''}),onExport:async()=>({path:''}),
  }));
  assert.match(html,/入表 0 项 · 计划出图 1 张/);
  assert.match(html,/仅绘图/);
  assert.match(html,/温度阶梯线|TEMP阶梯线/);
  assert.match(html,/同图叠加/);
  assert.doesNotMatch(html,/旧结论|暂无实测记录|阈值|判读时段|纳入结果表 温度/);
  let draws=0;
  const input=await prepareReport({filename:'a.docx',runs:[monitoring,testing,
    {...monitoring,databasePath:undefined},{...monitoring,items:[{...only,plot:false,warning:'未进入绘图区间'}]}]},
    async()=>({png:String(++draws),caption:'接收时间'}));
  assert.equal(draws,3);
  assert.equal(input.runs[0].items[0].caption,'接收时间');
  assert.equal(input.runs[1].items[0].caption,'接收时间');
  assert.match(input.runs[1].items[1].caption!,/失败/);
  assert.match(input.runs[2].items[0].warning!,/未关联遥测记录/);
  assert.equal(input.runs[3].items[0].warning,'未进入绘图区间');
  let metadata='';
  await exportReport(async(method,args)=>{
    if(method==='test.report.chunk' && args.file===0) metadata+=args.data;
    return {uploadId:'U',path:''};
  },input);
  assert.deepEqual(JSON.parse(metadata).runs.map((r:ReportRun)=>r.items[0].plotOnly),[true,true,true,true]);
  assert.equal(JSON.parse(metadata).runs[0].items[0].png,1);
});

test('four traces per page keep one step and one verdict, including partial render errors',async()=>{
  const variables = Array.from({length:14},(_,i)=>({telemetryId:'A'+i}));
  const full = {...item,variables,options:{title:'着陆'}};
  const input = {filename:'demo',runs:[{...run,items:[full]}]};
  const pages:string[][]=[];
  const out = await prepareReport(input,async(_,part)=>{
    pages.push(part.variables.map(v=>v.telemetryId));
    return {png:String(pages.length)};
  });
  assert.deepEqual(pages.map(v=>v.length),[4,4,4,2]);
  assert.deepEqual(pages.flat(),variables.map(v=>v.telemetryId));
  assert.equal(out.runs[0].items.length,1);
  assert.deepEqual(out.runs[0].items[0].extraFigures?.map(v=>v.title),['着陆（2/4）','着陆（3/4）','着陆（4/4）']);
  const partial = await prepareReport(input,async(_,part)=>part.variables[0].telemetryId==='A0'?{png:'',warning:'无样本'}:{png:'ok'});
  assert.equal(partial.runs[0].items[0].options?.title,'着陆（2/4）');
  assert.match(partial.runs[0].items[0].warning!,/1\/4.*无样本/);
  assert.equal(partial.runs[0].items[0].verdict,'FAIL');
});
