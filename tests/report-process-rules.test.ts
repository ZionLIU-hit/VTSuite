import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Call } from '../packages/vtsuite-testing-ui/src/model.js';
import { exportReport } from '../packages/vtsuite-testing-ui/src/report-upload.js';
import { readReportRun } from '../packages/vtsuite-testing-ui/src/report-run.js';
import { shortReportCommandName } from '../packages/vtsuite-history/src/report-plot-png.js';
import { prepareReport, ReportPreview } from '../packages/vtsuite-testing-ui/src/report-preview.js';

const startedAtUtc = '2026-12-22T01:00:00.000Z', finishedAtUtc = '2026-12-22T01:01:00.000Z';
const archive = {summary:{modelId:'m',runId:'run',status:'PASS',startedAtUtc,finishedAtUtc},
  run:{recordingContext:{databasePath:'test.sqlite'}}, evidenceSha256:'b'.repeat(64),
  steps:[{name:'准备',stepId:'step',status:'PASS'}],stepTotal:1,abnormalTotal:0,abnormalities:[],
  monitorEventTotal:0, monitorEvents:[]};
const rule = {rule_id:'R1',name:'电压',sourceName:'分系统',groupName:'供电',assertion:{criteria:[{
  criterion_id:'c',telemetry_id:'T1',op:'less_equal',value:30,
  telemetry_definition_snapshot:{dependencies:[{telemetry_id:'T1',fields:{unit:'V',packetBindings:[{sourceId:'src',packetId:'packet'}]}}]},
}]}};
const event = {kind:'JUDGEMENT_CYCLE_ENDED',rule_id:'R1',rule_name:'电压',cycle_id:'c1', evidence:{result:'PASS',
  cycle_entered_at_utc:'2026-12-22T01:00:01.000Z',cycle_ended_at_utc:'2026-12-22T01:00:05.000Z',
  criteria:[{criterion_id:'c',telemetry_id:'T1',actual_value:0}]}};

test('a passed process cycle can be selected in a mixed report and exported with frozen telemetry bindings',async()=>{
  const call = (async (_:string,args:Record<string,any>)=>{
    if (args.section==='monitorRules') return args.offset
      ? {...archive,monitorRules:[{...rule,rule_id:'other',name:'备用',enabled:false}]}
      : {...archive,monitorRules:[rule],nextOffset:1};
    return {...archive,monitorEventTotal:1,monitorEvents:[event],monitorRuleTotal:2,reportByRule:{R1:{plot:'always',beforeSec:2}}};
  }) as Call;
  const run = await readReportRun(call,'m','run');
  const [,row,disabled] = run.items;
  assert.equal(row.actual,'T1=0 V');
  assert.equal(row.verdict,'PASS');
  assert.equal(row.plot,true);
  assert.equal(disabled.verdict,'SKIPPED');
  assert.equal(disabled.plot,false);
  const html = renderToStaticMarkup(React.createElement(ReportPreview,{
    runs:[run],renderPlot:async()=>({png:''}),onClose(){},onExport:async()=>({path:''})}));
  assert.match(html,/执行步骤 1/);
  assert.match(html,/过程判读 2/);
  assert.match(html,/分系统 \/ 供电/);
  assert.match(html,/aria-label="出图 电压"/);
  const prepared = await prepareReport({runs:[run],filename:'demo'},async (r,i)=>{
    assert.equal(r.databasePath,'test.sqlite');
    assert.equal(i.startNs,String(BigInt(Date.parse(event.evidence.cycle_entered_at_utc))*1000000n));
    assert.equal(i.options?.beforeSec,2);
    assert.deepEqual(i.thresholds,[30]);
    assert.deepEqual(i.variables,[{telemetryId:'T1',name:'T1',unit:'V',sourceId:'src',packetId:'packet'}]);
    return {png:'png'};
  });
  assert.equal(prepared.runs[0].items[1].png,'png');
  assert.equal(prepared.runs[0].items[0].png,undefined);
});

test('no cycle leaves manual plotting over the run clearly identified and never fabricates a pass',async()=>{
  const run = await readReportRun((async()=>({...archive,monitorRuleTotal:1,monitorRules:[rule]})) as Call,'m','run');
  const item = run.items[1];
  assert.equal(item.verdict,'INCOMPLETE');
  assert.equal(item.actual,'—');
  assert.equal(item.plot,false);
  assert.equal(item.runTime,true);
  assert.match(item.warning!,/整次运行时段/);
  item.plot=true;
  const prepared=await prepareReport({runs:[run],filename:'demo'},async()=>({png:'manual'}));
  assert.equal(prepared.runs[0].items[1].png,'manual');
});

test('event-only legacy archives still expose process cycles and preserve multiple telemetry identifiers',async()=>{
  const legacy = {...event,evidence:{...event.evidence,result:'FAIL',
    criteria:[{telemetry_id:'T1',actual_display:'10'},{telemetry_id:'T2',actual_display:'0'}]}};
  const run = await readReportRun((async()=>({...archive,monitorEventTotal:1,monitorEvents:[legacy]})) as Call,'m','run');
  assert.equal(run.items[1].ruleId,'R1');
  assert.equal(run.items[1].actual,'T1=10，T2=0');
  assert.equal(run.items[1].plot,true);
});

test('reports identify single readings, derived values and actual counter increments',async()=>{
  const measured = {...event, evidence:{...event.evidence,criteria:[
    {telemetry_id:'A',actual_value:18.5},
    {telemetry_id:'B',op:'counter_increment',actual_display:'2'},
    {calculation:{method:'SUM',telemetry_ids:['C','D']},actual_value:0},
  ]}};
  const run = await readReportRun((async()=>({...archive,monitorEventTotal:1,monitorEvents:[measured]})) as Call,'m','run');
  assert.equal(run.items[1].actual,'A=18.5，ΔB=2，求和(C,D)=0');
});

test('calculation mode survives frozen rule, preview and export without uploading internal operands',async()=>{
  const archivedRule = {...rule,assertion:{criteria:[{criterion_id:'c',calculation:{
    method:'SUM', telemetry_ids:['A','B'], maximum_skew_ms:12
  },privateMarker:'do not upload'}]}};
  const measured = {...event,evidence:{...event.evidence,criteria:[{criterion_id:'c',actual_value:5}]}};
  const run = await readReportRun((async()=>({...archive, monitorRuleTotal:1,monitorRules:[archivedRule],
    monitorEventTotal:1,monitorEvents:[measured],reportByRule:{R1:{plot:'always',curveMode:'both'}}})) as Call,'m','run');
  const html=renderToStaticMarkup(React.createElement(ReportPreview,{
    runs:[run],renderPlot:async()=>({png:''}),onClose(){},onExport:async()=>({path:''})}));
  assert.match(html,/aria-label="曲线内容".*value="both" selected=""/s);
  let rendered=0;
  const prepared=await prepareReport({runs:[run],filename:'test.docx'},async(_,item)=>{
    assert.equal(item.options?.curveMode,'both');
    assert.equal(item.calculations![0].method,'SUM');
    assert.equal(item.calculations![0].maxSkewMs,12);
    assert.equal(item.calculations![0].criterion.privateMarker,undefined);
    assert.deepEqual(item.variables.map(v=>v.telemetryId),['A','B']);
    rendered++;
    return {png:'ZmFrZQ=='};
  });
  const files=['',''];
  await exportReport(async(method,args)=>{
    if(method==='test.report.begin') return {uploadId:'demo'};
    if(method==='test.report.chunk') files[Number(args.file)]+=String(args.data);
    return {};
  },prepared);
  assert.equal(rendered,1);
  assert.doesNotMatch(files[0],/calculations|directVariables|rawVariables|privateMarker/);
  assert.equal(JSON.parse(files[0]).runs[0].items[1].png,1);
  assert.equal(files[1],'ZmFrZQ==');
});

test('archived plot-only landing keeps its exact window, variable order and steps without changing verdict counts',async()=>{
  const definition={...rule,name:'着陆过程',judgement_interval:{requirement:'PLOT_ONLY'},
    assertion:{criteria:[{...rule.assertion.criteria[0],content_type:'PLOT_ONLY',telemetry_name:'高度'},
      {criterion_id:'phase',content_type:'PLOT_ONLY',telemetry_id:'T2',telemetry_name:'飞行阶段标志'}]}};
  const reportByRule={R1:{plotLayout:'separate',stepIds:['T2']}};
  const read=(observed:boolean)=>readReportRun((async (_:string,args:Record<string,any>)=>{
    if (args.section==='monitorRules') return {...archive, monitorRules:[definition]};
    const events=observed?[{...event,evidence:{...event.evidence,result:'ENDED',requirement:'PLOT_ONLY'}}]:[];
    return {...archive, monitorEventTotal:events.length, monitorEvents:events, monitorRuleTotal:1,reportByRule};
  }) as Call,'m','run');
  const chart=(await read(true)).items[1];
  assert.ok(chart.plotOnly && chart.plot && chart.selected);
  assert.equal(chart.actual,'');
  assert.equal(chart.verdict,'INFO');
  assert.equal(chart.options?.beforeSec,0);
  assert.equal(chart.options?.afterSec,0);
  assert.deepEqual(chart.variables.map(v=>v.telemetryId),['T1','T2']);
  assert.deepEqual(chart.options?.stepIds,['T2']);
  assert.equal(chart.options?.plotLayout,'separate');
  assert.deepEqual(chart.thresholds,[]);
  const missing=(await read(false)).items[1];
  assert.equal(missing.plot,false);
  assert.equal(missing.startNs,undefined);
  assert.equal(missing.verdict,'INFO');
  assert.equal(missing.warning,'未进入绘图区间');
});

test('normal cycles are opt-in while failed, incomplete, recovered and explicit choices survive selection',async()=>{
  const cases = ['PASS','FAIL','PASS','PASS','PASS','PASS'];
  const events = cases.map((result,i)=>({...event,cycle_id:String(i),rule_id:'r'+i,evidence:{...event.evidence,result}}));
  const recorded = [...events,{...events[2],kind:'ALARM_STARTED'}];
  const run = await readReportRun((async()=>({...archive,monitorEventTotal:recorded.length,monitorEvents:recorded,
    reportByRule:{r3:{include:true},r4:{plot:'always'},r5:{include:false}}})) as Call,'m','run');
  assert.deepEqual(run.items.map(i=>i.selected),[true,false,true,true,true,true,false]);
  assert.equal(run.items[3].processAlert,true);
  const html=renderToStaticMarkup(React.createElement(ReportPreview,{runs:[run],onClose(){},
    renderPlot:async()=>({png:''}),onExport:async()=>({path:''})}));
  assert.match(html,/异常及未完成.*全部入表.*清空入表/s);
});

test('report command markers prefer human-readable command name and truncate to 6 chars',async()=>{
  const run = await readReportRun((async()=>({
    ...archive,
    steps:[{
      name:'上电步骤', stepId:'s1', status:'PASS',
      sentCommands:[
        {sentAtNs:'1798000000000000000', commandId:'CMD_001', commandName:'母线主控上电启动指令'},
        {sentAtNs:'1798000001000000000', commandId:'CMD_002'},
      ],
    }],
  })) as Call,'m','run');
  assert.equal(run.commands[0].name,'母线主控上电启动指令');
  assert.equal(run.commands[1].name,'上电步骤');
  assert.equal(shortReportCommandName('母线主控上电启动指令',6),'母线主控上电…');
  assert.equal(shortReportCommandName('主控开机',6),'主控开机');
  assert.equal(shortReportCommandName('',6),'发令');
});

test('report extrema use at most three decimal places without padding or negative zero',async()=>{
  const {reportExtremum}=await import('../packages/vtsuite-history/src/report-plot-png.js');
  assert.deepEqual([2.4600023,3.6598027,0.12037,1,-0.00001,4.7659].map(reportExtremum),
    ['2.46','3.66','0.12','1','0','4.766']);
});
