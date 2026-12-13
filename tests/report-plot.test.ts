import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReportItem, ReportRun } from '../packages/vtsuite-library-ui/src/report-types.js';
import type { HistoryCall } from '../packages/vtsuite-history/src/remote.js';
import { readReportPlot, reportWindow } from '../packages/vtsuite-history/src/report-plot.js';
import { reportSamples } from '../packages/vtsuite-history/src/report-plot-png.js';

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
