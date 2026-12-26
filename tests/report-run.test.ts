import test from 'node:test';
import assert from 'node:assert/strict';
import { stepReportItem, readReportRun } from '../packages/vtsuite-testing-ui/src/report-run.js';
import { ReportController, automaticFilename } from '../packages/vtsuite-testing-ui/src/report-controller.js';
import type { Call, Run } from '../packages/vtsuite-testing-ui/src/model.js';

const criteria = {stable_for_ms:5000,timeout_ms:15000,atoms:[{kind:'STRUCTURED',op:'between',lower:5,upper:9,
  telemetry_ref:{sourceId:'source',packetId:'packet',telemetryId:'x'}}]};
const step = {name:'稳定条件',status:'FAIL',verdict:'TRUE',stableElapsedMs:3000,
  judgement:{criteria,verdict:'FAIL',startNs:'900000000000000011',endNs:'900000000000000033',
    reason:'EXPECTATION_TIMEOUT',extrema:[{telemetryId:'x',min:6,max:8}]}};
const archive = {summary:{modelId:'m',runId:'r',name:'温度',status:'FAIL'},
  run:{recordingContext:{databasePath:'D:/test/1.sqlite'}},evidenceSha256:'a'.repeat(64),
  stepTotal:1,abnormalTotal:0,monitorEventTotal:0,steps:[step],monitorEvents:[],abnormalities:[],nextOffset:null};

test('a transient TRUE cannot turn a timed-out stability check into a pass',()=>{
  const row = stepReportItem(step,0);
  assert.equal(row.verdict,'FAIL');
  assert.equal(row.plot,true);
  assert.equal(row.startNs,step.judgement.startNs);
  assert.equal(row.actual,'—');
  assert.match(row.warning ?? '',/未保存末次读数.*连续满足 3 s，判读超时/);
  assert.deepEqual(row.thresholds,[5,9]);
  assert.deepEqual(row.variables,[criteria.atoms[0].telemetry_ref]);
  assert.equal(stepReportItem({name:'等待',status:'PASS'},0).verdict,'INFO');
  assert.equal(stepReportItem({status:'SKIPPED',expectation:criteria},0).verdict,'SKIPPED');
  assert.equal(stepReportItem({status:'FAIL',expectation:criteria},0).verdict,'INCOMPLETE');
});

test('reports only show verdict limits for steps with criteria', () => {
  for (const timeout_ms of [undefined, 0]) {
    const row = stepReportItem({ status: 'PASS', expectation: { ...criteria, timeout_ms } }, 0);
    assert.match(row.requirement, /连续满足 5 s，不限时/);
  }
  assert.match(stepReportItem(step, 0).requirement, /限时 15 s/);
  assert.equal(stepReportItem({ status: 'PASS' }, 0).requirement, '步骤记录');
});

test('report result contains only the last reading, including zero, with status in a separate note',()=>{
  const latest = {...step,judgement:{...step.judgement,extrema:[{telemetryId:'x',min:-6,max:8,last:0}]}};
  assert.equal(stepReportItem(latest,0).actual,'x=0');
  const diagnostics = [7,6].map(value => ({telemetry_id:'x',receive_time_ns:String(100+value),value}));
  assert.equal(stepReportItem({...step,diagnostics},0).actual,'x=7');
  assert.equal(stepReportItem({...latest,judgement:{...latest.judgement,
    extrema:[...latest.judgement.extrema,{telemetryId:'y',last:2}]}},0).actual,'x=0，y=2');
});

test('report marks only unsatisfied criteria in actualItems when diagnostics report failures', () => {
  const multi = {
    ...step,
    judgement: {
      ...step.judgement,
      extrema: [
        { sourceId: 'source', packetId: 'packet', telemetryId: 'x', last: 6 },
        { sourceId: 'source', packetId: 'packet', telemetryId: 'y', last: 12 },
      ],
    },
    diagnostics: [
      { source_id: 'source', packet_id: 'packet', telemetry_id: 'x', receive_time_ns: '100', value: 6, criterionState: 'TRUE' },
      { source_id: 'source', packet_id: 'packet', telemetry_id: 'y', receive_time_ns: '100', value: 12, criterionState: 'FALSE' },
    ],
  };
  const row = stepReportItem(multi, 0);
  assert.equal(row.actual, 'x=6，y=12');
  assert.deepEqual(row.actualItems, [
    { text: 'x=6' },
    { text: 'y=12', failed: true },
  ]);
  const allPass = stepReportItem({
    ...multi,
    diagnostics: [
      { source_id: 'source', packet_id: 'packet', telemetry_id: 'x', receive_time_ns: '100', value: 6, criterionState: 'TRUE' },
      { source_id: 'source', packet_id: 'packet', telemetry_id: 'y', receive_time_ns: '100', value: 7, criterionState: 'TRUE' },
    ],
  }, 0);
  assert.equal(allPass.actualItems, undefined);
});

test('report reads all pages, expands deferred evidence, uses actual receipts and rejects model mismatch',async()=>{
  const call = (async (_:string,args:any) => {
    if (args.section==='abnormalities') return {...archive,abnormalities:[{message:'缺少观测'}]};
    if (args.offset===1) return {...archive,steps:[{name:'后续',status:'PASS',sentCommands:[{sentAtNs:'100',commandId:'c'}]}]};
    return {...archive,stepTotal:2,abnormalTotal:1,abnormalities:[{detailsDeferred:true}],nextOffset:1};
  }) as Call;
  const run = await readReportRun(call,'m','r');
  assert.equal(run.databasePath,'D:/test/1.sqlite');
  assert.deepEqual(run.anomalies,['缺少观测']);
  assert.equal(run.items.length,2);
  // A readable step label takes precedence over opaque command IDs.
  assert.deepEqual(run.commands,[{timeNs:'100',name:'后续'}]);
  const unlabelled = await readReportRun((async()=>({...archive,
    steps:[{status:'PASS',sentCommands:[{sentAtNs:'100',commandId:'c'}]}]})) as Call,'m','r');
  assert.deepEqual(unlabelled.commands,[{timeNs:'100',name:'c'}]);
  await assert.rejects(readReportRun(call,'other','r'),/不匹配/);
  assert.notEqual(automaticFilename({...run,evidenceSha256:undefined,runId:'MON-SESSION-1'}),
    automaticFilename({...run,evidenceSha256:undefined,runId:'MON-SESSION-2'}));
});

test('automatic mode consumes a new terminal archive once and retains the verdict on missing data',async t=>{
  let finished=0, metadata='', messages:string[]=[];
  const call = (async (method:string,args:any)=>{
    if (method==='test.record.get') return archive;
    if (method==='test.report.begin') return {uploadId:'upload'};
    if (method==='test.report.chunk') {metadata+=args.data;return {};}
    if (method==='test.report.finish') {finished++;return {path:'demo.docx'};}
    throw Error(method);
  }) as Call;
  const c = new ReportController({call:()=>call,show:()=>assert.fail(),notify:(_,m)=>messages.push(m),
    renderPlot:async()=>{throw Error('数据缺失');}});
  t.after(()=>c.dispose());
  c.select('m');
  const terminal: Run = {runId:'r',mode:'JUDGE',steps:[],abnormals:[],status:'FAIL',finishedAtUtc:new Date(Date.now()+1000).toISOString()};
  c.observe([terminal]);
  assert.equal(finished,0);
  c.setPolicy('auto');
  c.observe([{...terminal,archiveStatus:'UNPERSISTED'}]);
  c.observe([{...terminal,archiveStatus:'PENDING'}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finished,0);
  c.observe([{...terminal,runId:'old',finishedAtUtc:'2000-01-01T00:00:00Z'},{...terminal,archiveStatus:'ARCHIVED'}]);
  c.observe([terminal]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finished,1);
  const input=JSON.parse(metadata);
  assert.equal(input.runs[0].items[0].verdict,'FAIL');
  assert.match(input.runs[0].items[0].warning,/数据缺失/);
  assert.match(messages[0],/绘图提示/);
});

test('report ownership pause preserves preview, blocks writes, resumes terminal snapshots once', async t => {
  const terminal: Run = {runId:'r',mode:'JUDGE',steps:[],abnormals:[],status:'FAIL',finishedAtUtc:new Date(Date.now()+1000).toISOString()};
  let snapshots = 0, finished = 0;
  const messages: string[] = [];
  const call = (async (method:string) => {
    if (method === 'test.run.snapshot') { snapshots++; return {runs:[terminal]}; }
    if (method === 'test.report.locations') return {sources:[],defaultRoot:''};
    if (method === 'test.record.get') return archive;
    if (method === 'test.report.begin') return {uploadId:'upload'};
    if (method === 'test.report.chunk') return {};
    if (method === 'test.report.finish') {finished++;return {path:'demo.docx'};}
    throw Error(method);
  }) as Call;
  const c = new ReportController({call:()=>call,show:()=>{},notify:(_,m)=>messages.push(m),
    renderPlot:async()=>{throw Error('数据缺失');}});
  t.after(()=>c.dispose());
  c.select('m');
  c.setPolicy('auto');
  const run = await readReportRun(call,'m','r');
  c.open([run]);
  c.rememberDraft({title:'标题',notes:'未完成',filename:'报告',runs:[run]});
  const {serial} = c.get();
  c.suspend();
  assert.throws(() => c.open([run]), /暂停/);
  c.observe([terminal]);
  assert.equal(finished,0);
  assert.match(c.recoveryText(),/未完成/);
  c.select('m');
  c.select('m');
  await new Promise(resolve=>setImmediate(resolve));
  c.observe([terminal]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(c.get().serial,serial);
  assert.equal(finished,1);
  assert.equal(messages.length,1);
  assert.equal(snapshots,1);
  c.close();
  assert.equal(c.recoveryText(),'');
});
