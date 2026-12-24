import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReportItem, ReportRun } from '../packages/vtsuite-library-ui/src/report-types.js';
import type { HistoryCall } from '../packages/vtsuite-history/src/remote.js';
import { readReportPlot, reportWindow } from '../packages/vtsuite-history/src/report-plot.js';
import { monitorReportItems } from '../packages/vtsuite-monitoring/src/report-items.js';
import { reportAxes, reportSamples } from '../packages/vtsuite-history/src/report-plot-png.js';

const start = 1760000000123456789n, end = start + 5_000_000_000n;
const run: ReportRun = {modelId:'model', kind:'testing', name:'试验', runId:'run', status:'PASS',
  databasePath:'D:\\记录\\sample.sqlite', commands:[], anomalies:[], items:[]};
const item: ReportItem = {id:'s', name:'检查', verdict:'PASS', selected:true, plot:true,
  startNs:String(start), endNs:String(end), variables:[{telemetryId:'v', sourceId:'S', packetId:'P'}],
  actual:'1', requirement:'≥ 0', thresholds:[0], options:{beforeSec:1.5, afterSec:0}};
const column = {id:'v@S', telemetryId:'v', referenceSourceId:'S', packetId:'P', recordingId:'sample', name:'数值'};

function fixture(change: Record<string,unknown> = {}) {
  const operations: string[] = [];
  const call: HistoryCall = async (method, args) => {
    operations.push(method);
    assert.equal(args.modelId, run.modelId);
    if (method === 'variables.list' || method === 'query.open') {
      assert.equal(args.directory, 'D:/记录/');
      assert.equal(args.useRecordingProtocol, true);
    }
    const status = 'OK', queryId = 'id', fromNs = String(start - 1_500_000_000n), toNs = String(end + 1n);
    if (method === 'variables.list') {
      assert.equal(args.recordingId, 'sample');
      return args.offset === 0 ? {status, variables:[{...column, id:'other', packetId:'Q'}], nextOffset:1} :
        {status, variables:[column]};
    }
    if (method === 'query.open') {
      assert.deepEqual(args.sourceIds, ['sample']);
      assert.deepEqual(args.variableIds, ['v@S']);
      assert.equal(args.fromNs, fromNs);
      assert.equal(args.toNs, toNs);
      return {status, queryId, reportWarning:'仍在写入'};
    }
    assert.equal(args.queryId, queryId);
    if (method === 'query.describe') return {status, queryId, modelId:'model', sourceIds:['sample'], fromNs, toNs,
      hasSamples:true, frozenBounds:[{recordingId:'sample',fromNs:String(start),lastSampleNs:String(end)}], ...change};
    if (method === 'query.plot') return {status, queryId, fromNs, toNs, gapCount:1,
      series:[{variableId:'v@S', name:'数值', points:[{session:'sample', receiveNs:String(end),engineering:'1'}]}]};
    if (method === 'query.close') return {status};
    throw new Error('禁止通过普通面板或其他来源绘图');
  };
  return {operations, call};
}

test('report uses exact existing SQLite path and frozen protocol; preserves ns, end point and warnings', async () => {
  const {operations, call} = fixture();
  const data = await readReportPlot(call, run, item);
  assert.equal(data.window.to, end + 1n);
  assert.deepEqual([...data.warnings], ['仍在写入','前后余量未完全录制','录制存在数据缺口']);
  assert.deepEqual(operations, ['variables.list','variables.list','query.open','query.describe','query.plot','query.close']);
  assert.equal(reportSamples(data.series[0],data.window,data.warnings).points[0].time,end);
});

test('report refuses ambiguous variables, wrong source/model and missing windows, releasing its query', async () => {
  const ambiguous = fixture();
  await assert.rejects(readReportPlot(ambiguous.call,run,{...item,variables:[{telemetryId:'v'}]}), /多个匹配/);
  assert.ok(!ambiguous.operations.includes('query.open'));
  for (const change of [{sourceIds:['another']}, {modelId:'wrong'}, {fromNs:'0'}, {hasSamples:false}]) {
    const {operations,call} = fixture(change);
    await assert.rejects(readReportPlot(call,run,item));
    assert.equal(operations.at(-1),'query.close');
    assert.ok(!operations.includes('query.plot'));
  }
  assert.throws(() => reportWindow({...item, endNs:'0'}), /结束时间早/);
  await assert.rejects(readReportPlot(ambiguous.call,{...run,databasePath:''},item), /数据库/);
});

test('report state curves break on invalid observations, source changes and explicit gaps', () => {
  const warnings = new Set<string>();
  const points = [0,1,2,3,4,5,6].map(i => ({receiveNs:String(start+BigInt(i)),raw:String(i),engineering:'99',
    quality:i===2 ? 'INVALID' : 'VALID', breakBefore:i===4, source:i<5?'A':'B',display:'状态'+i}));
  const out = reportSamples({name:'状态', variableId:'v',unit:'',isState:true,points},reportWindow(item),warnings);
  assert.deepEqual(out.points.map(p => p.cut),[true,false,true,true,true,false]);
  assert.deepEqual([out.low,out.high],[0,6]);
  assert.equal(out.states.get(5),'状态5');
  assert.ok(warnings.has('无效样本已断开'));
});

const references = ['A','B'].map(telemetry_id => ({telemetry_id, fields:{unit:'V', packetBindings:[{sourceId:'S',packetId:'P'}]}}));
function calculated(mode?:'result'|'both'|'inputs') {
  const rule = {rule_id:'rule',name:'压差',report:{plot:'always',curveMode:mode},timing:{maximum_data_age_ms:1000},
    assertion:{criteria:[{criterion_id:'c',calculation:{method:'DIFFERENCE',telemetry_ids:['A','B'],maximum_skew_ms:10},
      telemetry_definition_snapshot:{dependencies:references}}]}};
  const [entry] = monitorReportItems([], {rules:[rule],startedAtUtc:'2026-12-01',finishedAtUtc:'2026-12-02'});
  return {...entry,plot:true,startNs:String(start),endNs:String(end)};
}
function calculationsFixture(broken = false) {
  const seen:string[] = [];
  let fromNs = '', toNs = '';
  const call:HistoryCall = async(method, args) => {
    seen.push(method);
    const result = {status:'OK', queryId:'q'};
    if (method === 'variables.list') return {...result,variables:[{...column,id:'S/P/'+args.keyword,telemetryId:args.keyword,name:args.keyword,unit:'V'}]};
    if (method === 'query.open') { fromNs=String(args.fromNs);toNs=String(args.toNs);return result; }
    if (method === 'query.describe') return {...result, modelId:'model', sourceIds:['sample'],fromNs,toNs,hasSamples:true,
      frozenBounds:[{recordingId:'sample',fromNs,lastSampleNs:toNs}]};
    if (method === 'query.plot') return {...result,fromNs,toNs,series:['A','B','C'].map(variableId=>({variableId:'S/P/'+variableId,name:variableId,
      points:[{receiveNs:String(start),engineering:'999',raw:'12',quality:'VALID',session:'sample'}]}))};
    if (method === 'query.page') {
      assert.equal(args.sampling, 'raw');
      const row = (ms:number, id:string, engineering?:string) => ({timeNs:String(start+BigInt(ms)*1000000n),
        source:'rx',channel:'UDP',session:'sample',sessionId:'sample',recordingId:'sample',
        values:{['S/P/'+id]:{source:'rx',channel:'UDP',session:'sample',recordingId:'sample',quality:'VALID',engineering,raw:'9999'}}});
      return args.afterCursor ? {...result,rows:[row(4,'B',broken?undefined:'3'),row(5,'A','2'),row(20,'B','1')],hasMore:false} :
        {...result,rows:[row(0,'A','8')],hasMore:true,nextCursor:'next'};
    }
    if (method === 'query.close') return result;
    throw Error(method);
  };
  return {seen,call};
}
test('process reports default to overlaid inputs and compute from raw pages before viewport downsampling',async()=>{
  for(const mode of [undefined,'inputs','result','both'] as const) {
    const entry=calculated(mode);
    assert.deepEqual(entry.calculations![0].inputs.map(v=>v.telemetryId),['A','B']);
    const {call,seen}=calculationsFixture();
    const data=await readReportPlot(call,run,entry);
    const result=mode==='result'||mode==='both';
    assert.deepEqual(data.series.map(s=>s.name),[...mode==='result'?[]:['A','B'],...result?['作差(A, B)']:[]]);
    assert.equal(seen.filter(s=>s==='query.page').length,result?2:0);
    assert.deepEqual(reportAxes(data,entry).map(axis=>axis.length),mode==='both'?[2,1]:mode==='result'?[1]:[2]);
    if(result) assert.deepEqual(reportSamples(data.series.at(-1)!,data.window,data.warnings).points.map(p=>[p.time,p.value]),
      [[start+4000000n,5],[start+5000000n,-1]]);
    assert.equal(seen.at(-1),'query.close');
  }
});
test('missing engineering values never substitute raw codes in computed curves or leak a query',async()=>{
  const {call,seen}=calculationsFixture(true);
  await assert.rejects(readReportPlot(call,run,calculated('result')), /无有效计算样本/);
  assert.equal(seen.at(-1),'query.close');
  const both=await readReportPlot(call,run,calculated('both'));
  assert.equal(both.series.length,2);
  assert.match([...both.warnings].join(''),/工程值/);
});
test('ordinary criteria share a scale by unit, raw bindings stay distinct and short-circuit evidence keeps every input',async()=>{
  const rule={rule_id:'R',assertion:{criteria:['A','B','C'].map((telemetry_id,i)=>({telemetry_id,
    criterion_id:'c'+i,value_source:i===2?'RAW':'ENGINEERING'}))}};
  const [entry]=monitorReportItems([{rule_id:'R',kind:'EVENT_ENDED',evidence:{criteria:[{criterion_id:'c0',actual_value:3}]}}],
    {rules:[rule],startedAtUtc:'2026-12-01',finishedAtUtc:'2026-12-02'});
  const data=await readReportPlot(calculationsFixture().call,run,{...entry,startNs:String(start),endNs:String(end)});
  const axes=reportAxes(data,entry);
  assert.deepEqual(axes.map(group=>group.length),[2,1]);
  assert.equal(axes[1][0].points[0].value,12);
  assert.equal(axes[0][0].points[0].value,999);
  data.series[1].unit='m';
  assert.equal(reportAxes(data,entry).length,3);
});
