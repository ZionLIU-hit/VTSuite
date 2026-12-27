import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadRuleSet, processRows} from '../packages/vtsuite-testing-ui/src/process-runtime.js';
import {CycleHistory, readArchivePlot} from '../packages/vtsuite-testing-ui/src/process-history.js';
import {SampleWindow, readSamples, selectCurves} from '../packages/vtsuite-testing-ui/src/process-samples.js';
import {ProcessChart} from '../packages/vtsuite-testing-ui/src/process-chart.js';
import {monitorReportItems} from '../packages/vtsuite-monitoring/src/report-items.js';
import {summarizeMonitoringRules} from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';
import {ReportSettings} from '../packages/vtsuite-library-ui/src/judgement-output.js';
import type {Call,Run} from '../packages/vtsuite-testing-ui/src/model.js';

const run:Run={runId:'m01',specificationId:'fly',publicationRevision:5,status:'RUNNING',steps:[],abnormals:[],mode:'JUDGE'};
const t=Date.parse('2026-12-24T03:10:00Z');
const start={kind:'JUDGEMENT_CYCLE_STARTED',monitor_id:'r',occurred_at_utc:new Date(t).toISOString()};
const criterion={value:1,op:'less_equal',calculation:{method:'DIFFERENCE',telemetry_ids:['a','b']}};
function rawRule(criteria:object[]=[criterion],plot='always',requirement='HOLD'){
  return {rule_id:'r',name:'两路供电',report:{plot},judgement_interval:{requirement},assertion:{criteria}};
}
const set=(raw=rawRule())=>summarizeMonitoringRules({profile:{groups:[{rules:[raw]}]}});
const frame=(offset:number,a:number|null=28,b=29)=>({timestampNs:String(BigInt(t+offset)*1000000n),
  samples:[a,b].map((engineeringValue,i)=>({identity:{telemetryId:i?'b':'a',sourceId:'s',packetId:'p'},
    quality:'VALID',rawValue:122+i,engineeringValue}))});

test('live rules follow the pinned publication, archive pages stay independent of the current library',async()=>{
  const phases=[{phase_id:'p',name:'准备'},{phase_id:'q',name:'检查'}];
  const phaseBindings={r:{phase_id:'p',end_mode:'UNTIL_PHASE_END',until_phase_id:'q'}};
  const live = await loadRuleSet((async(method:string,args:Record<string,unknown>)=>{
    assert.equal(method,'test.publish.get');assert.equal(args.publicationRevision,5);
    return {publication:{specification_id:'fly',publication_revision:5,
      specification:{phases,steps:[{step_id:'s1',step_group:{name:'准备'}}]},monitoring_snapshot:{phaseBindings,
      profile:{groups:[{name:'电源组',rules:[rawRule()]}]},reportByRule:{r:{plot:'always',curveMode:'both'}}}}};
  }) as Call,run,false,new AbortController().signal);
  assert.deepEqual(live.stepGroups,{s1:'准备'});
  assert.equal(live.rules[0].localGroup,'电源组');
  assert.equal(live.rules[0].report.curveMode,'both');
  const page = (async(method:string,args:Record<string,unknown>)=>{
    assert.equal(method,'test.record.get');
    return {phasePlan:phases,phaseBindings,summary:{...run,modelId:'demo'},run:{recordingContext:{databasePath:'demo.db'}},evidenceSha256:'h',monitorRuleTotal:1,monitorEventTotal:2,
      ...(args.section==='monitorRules'?{monitorRules:[rawRule()]}:args.offset?{monitorEvents:[{...start,kind:'JUDGEMENT_CYCLE_ENDED'}]}:
      {monitorEvents:[start],nextOffset:1})};
  }) as Call;
  const archive=await loadRuleSet(page,run,true,new AbortController().signal);
  assert.deepEqual(live.phases?.r,{id:'p',name:'准备',interval:'直到「检查」结束'});
  assert.deepEqual(archive.phases,live.phases);
  assert.equal(archive.archive?.databasePath,'demo.db');
  assert.equal(archive.archive?.modelId,'demo');
  assert.equal(archive.events?.length,2);assert.equal(archive.rules[0].id,'r');
});

test('only a real cycle starts a plot, failure-only and changes follow events, not step status',()=>{
  assert.equal(processRows(set(),[],'RUNNING')[0].automatic,false);
  const pending=processRows(set(rawRule([criterion],'failure')),[start],'RUNNING')[0];
  assert.equal(pending.automatic,false);
  const change={...start,kind:'ALARM_OCCURRED',event_id:'orig',evidence:{previous_value:0,current_value:1,actual_display:'正常'}};
  const row=processRows(set(rawRule([{telemetry_id:'a'}],'failure','RECORD_CHANGES')),[
    {...start,kind:'EVENT_STARTED'},change,
    {...change,event_id:'ack',kind:'ALARM_ACKNOWLEDGED',related_event_id:'orig'},
    {...change,event_id:'fail',kind:'RULE_FAILED',related_event_id:'orig'}],'RUNNING')[0];
  assert.equal(row.automatic,true);assert.equal(row.changes,1);assert.match(row.measured,/0 → 正常/);
  const terminal=processRows(set(),[start],'STOPPED',new Date(t+500).toISOString())[0];
  assert.equal(terminal.end,t+500);assert.equal(terminal.state,'未完成');
});

test('same-axis input overlay, ordered difference, separate result scale and raw identity',()=>{
  const w=new SampleWindow();
  w.append({items:[frame(-500),frame(0),frame(500,30),frame(1000)]});
  const row=processRows(set(),[start],'RUNNING')[0];
  const input=w.read(row.variables,t,t+500);
  assert.deepEqual(input.map(x=>x.points.length),[2,2]);
  assert.deepEqual(selectCurves(row,input,'result')[0].points.map(p=>p.value),[-1,1]);
  assert.equal(selectCurves(row,input,'both').length,3);
  const render=(mode:'inputs'|'result'|'both')=>renderToStaticMarkup(React.createElement(ProcessChart,{
    row,traces:selectCurves(row,input,mode),error:''}));
  assert.equal(render('inputs').match(/<path/g)?.length,2);
  assert.equal(render('inputs').match(/<svg/g)?.length,1);
  assert.doesNotMatch(render('inputs'),/阈值/);
  assert.match(render('result'),/作差.*阈值/s);
  assert.match(render('result'),/计算曲线仅供显示/);
  assert.doesNotMatch(render('inputs'),/仅供显示/);
  assert.equal(render('both').match(/<svg/g)?.length,2);
  const raw=w.read(row.variables,t,undefined,new Set(['a']));
  assert.equal(raw[0].points[0].value,122);
  assert.match(raw[0].label,/原码/);
  assert.ok(!selectCurves(row,raw,'result')[0].points.length);
  const mixed=processRows(set(rawRule([criterion,{value_source:'RAW',telemetry_id:'a'}])),[start],'RUNNING')[0];
  const both=w.read(mixed.variables,t,undefined,new Set(['a']),new Set(['a','b']));
  assert.deepEqual(selectCurves(mixed,both,'result').map(x=>x.points[0].value),[122,-1]);
  const aligned=new SampleWindow();
  aligned.append({items:[{...frame(0),timestampNs:String(BigInt(t+1)*1000000n)}]});
  assert.equal(aligned.read(row.variables,t+1)[0].points[0].t,t+1);
  const plain=processRows(set(rawRule([{telemetry_id:'a'},{telemetry_id:'b'}])),[start],'RUNNING')[0];
  assert.equal(selectCurves(plain,input,'result').length,2);
});

test('cache replay preserves prior samples without bridging missing frames, invalid data or unrelated epochs',async()=>{
  const first=new SampleWindow(), next=new SampleWindow();
  first.append({items:[frame(0)],streamEpoch:'one'});
  next.seed(first);
  const refs=[{telemetryId:'a'}];
  await readSamples(async(_method,args)=>{
    assert.deepEqual(args.references,refs);
    return {gap:true,items:[frame(0),frame(2000),frame(2500,null)],nextCursor:'one:4',newestCursor:'one:4',streamEpoch:'one'};
  },next,refs,'p','v',new AbortController().signal);
  const points=next.read(refs,t)[0].points;
  assert.deepEqual(points.map(p=>p.value),[28,28,undefined]);
  assert.equal(points[1].gap,true);
  next.append({items:[frame(4000)],streamEpoch:'two'});
  assert.equal(next.read(refs,t)[0].points.length,1);
  await assert.rejects(readSamples(async()=>({protocolVersion:'other'}),next,refs,'p','v',new AbortController().signal),/协议/);
});

test('curve mode is offered for calculated rules only and preserves report options',()=>{
  const render=(calculated:boolean)=>renderToStaticMarkup(React.createElement(ReportSettings,{
    calculated,value:{curveMode:'both',plot:'always'},onChange(){}}));
  assert.match(render(true),/原始变量同图.*仅计算结果.*selected=""[^>]*>原始变量和计算结果/);
  assert.doesNotMatch(render(false),/曲线内容/);
});

test('landing has two aligned lanes, a stepped phase and no judgement or change count',()=>{
  const plot=rawRule([{content_type:'PLOT_ONLY',telemetry_id:'a',telemetry_name:'高度'},
    {content_type:'PLOT_ONLY',telemetry_id:'b',telemetry_name:'飞行阶段标志'}],'always','PLOT_ONLY');
  const rules=set(plot);
  rules[0].report.stepIds=['b'];
  assert.equal(rules[0].summary,'高度 ， 飞行阶段标志');
  const row=processRows(rules,[start],'RUNNING')[0];
  assert.equal(row.recording,false);
  assert.equal(row.automatic,true);
  assert.equal(row.state,'绘图中');
  assert.deepEqual(row.thresholds,[]);
  const samples=new SampleWindow();
  samples.append({items:[frame(0,100,16),frame(1000,50,17),frame(2000,0,18)]});
  const traces=samples.read(row.variables,t);
  const render=()=>renderToStaticMarkup(React.createElement(ProcessChart,{row,traces,error:''}));
  const html=render();
  assert.equal(html.match(/<svg/g)?.length,2);
  assert.match(html,/高度遥测曲线.*<path d="M[^"]+L.*飞行阶段标志遥测曲线.*<path d="M[^"]+H500\.00V/s);
  assert.doesNotMatch(html,/变化次数|阈值|判读开始后|15\.8|18\.2/);
  rules[0].report.plotLayout='overlay';
  assert.equal(render().match(/<svg/g)?.length,1);
  const ended=processRows(rules,[start,{...start,kind:'JUDGEMENT_CYCLE_ENDED',evidence:{result:'ENDED'}}],'PASS')[0];
  assert.equal(ended.state,'区间结束');
  assert.equal(ended.alarm,false);
  assert.equal(ended.measured,'');
});

const stamp=(ms:number)=>new Date(t+ms).toISOString();
const trigger=(kind:string,ms:number,event_id:string,value:number,related_event_id?:string)=>({
  ...start,kind,observed_at_utc:stamp(ms),event_id,related_event_id,cycle_index:1,session_id:'s',
  evidence:{criteria:[{telemetry_id:'电压',actual_value:value}]},
});
const twoCycles=[
  {...start,event_id:'first',session_id:'s',cycle_id:'c1',cycle_index:1},
  trigger('ALARM_STARTED',100,'a',0),
  trigger('ALARM_RECOVERED',650,'ra',1,'a'),
  trigger('ALARM_OCCURRED',700,'b',2),
  trigger('RULE_FAILED',710,'fb',2,'b'),
  trigger('ALARM_STARTED',800,'c',3),
  {...start,kind:'JUDGEMENT_CYCLE_ENDED',related_event_id:'first',occurred_at_utc:stamp(950),evidence:{result:'ABNORMAL_ACTIVE'}},
  {...start,event_id:'second',session_id:'next',cycle_index:1,occurred_at_utc:stamp(1200)},
];

test('re-entry retains every trigger and recovery with the right interval, including linked failures',()=>{
  const row=processRows(set(rawRule([criterion],'failure')),twoCycles,'RUNNING')[0];
  assert.equal(row.active,true);
  assert.equal(row.alarm,true);
  assert.equal(row.automatic,false);
  assert.equal(row.occurrences,3);
  assert.equal(row.cycles.length,2);
  const [a,b]=row.cycles;
  assert.equal(a.end,t+950);
  assert.equal(b.start,t+1200);
  assert.equal(b.occurrences.length,0);
  assert.equal(a.occurrences[0].start,t+100);
  assert.equal(a.occurrences[0].recovered,t+650);
  assert.equal(a.occurrences[0].measured,'电压=0');
  assert.equal(a.occurrences[0].recoveredValue,'电压=1');
  const html=renderToStaticMarkup(React.createElement(CycleHistory,{row,index:0,select(){}}));
  assert.match(html,/第 1 次.*第 2 次.*触发 3 次.*结束时未恢复.*瞬时.*0\.55 s.*电压<\/span><span class="vt-telem-v">0<\/span><\/span><\/span><span class="vt-telem-arrow">→<\/span><span class="vt-telem-group is-recovered"><span class="vt-telem-item"><span class="vt-telem-k">电压<\/span><span class="vt-telem-v">1/s);
  const newer=renderToStaticMarkup(React.createElement(CycleHistory,{row,index:1,select(){}}));
  assert.match(newer,/触发 0 次/);
  assert.doesNotMatch(newer,/电压<\/span><span class="vt-telem-v">0/);
});

test('legacy events, open alarms, counter classes and plot-only cycles have separate semantics',()=>{
  const events=[start,{...start,kind:'PROMPT_STARTED',observed_at_utc:stamp(10)},
    {...start,kind:'PROMPT_RECOVERED',observed_at_utc:stamp(30)},
    {...start,kind:'COUNTER_INCREASED',event_class:'EVENT'},
    {...start,kind:'COUNTER_INCREASED',event_class:'ALARM'},
    {...start,kind:'JUDGEMENT_CYCLE_ENDED',occurred_at_utc:stamp(950)}, {...start,occurred_at_utc:stamp(1000)},
    {...start,kind:'VIOLATION_STARTED',observed_at_utc:stamp(1050)}];
  const row=processRows(set(),events,'RUNNING')[0];
  assert.deepEqual(row.cycles.map(c=>c.occurrences.length),[2,1]);
  assert.equal(row.cycles[0].occurrences[0].recovered,t+30);
  assert.match(renderToStaticMarkup(React.createElement(CycleHistory,{row,index:1,select(){}})),/尚未恢复/);
  const plot=processRows(set(rawRule([{telemetry_id:'a'}],'always','PLOT_ONLY')),events,'RUNNING')[0];
  assert.equal(plot.occurrences,0);
  assert.equal(plot.alarm,false);
  const html=renderToStaticMarkup(React.createElement(CycleHistory,{row:plot,index:0,select(){}}));
  assert.match(html,/第 1 次.*持续 0\.95 s/s);
  assert.doesNotMatch(html,/变化|触发|告警|实测/);
});

test('historical curves use the selected archive and exact interval without falling back to another model or live data',async()=>{
  const row=processRows(set(),twoCycles,'RUNNING')[0];
  const record={modelId:'m',runId:'test',name:'测试',kind:'testing' as const,status:'PASS',
    databasePath:'data.db',items:[],commands:[],anomalies:[]};
  let calls=0;
  const render=async()=>{calls++;return {png:'x'};};
  const history={modelId:'m',render};
  const [cycle,next]=row.cycles;
  await assert.rejects(readArchivePlot(history,undefined,row,cycle,'both'),/未关联/);
  await assert.rejects(readArchivePlot(history,{...record,modelId:'z'},row,cycle,'both'),/型号/);
  await assert.rejects(readArchivePlot(history,record,row,next,'inputs'),/起止时间/);
  assert.equal(calls,0);
  const result=await readArchivePlot({modelId:'m',render:async(run,item)=>{
    assert.equal(run.databasePath,'data.db');
    assert.equal(item.startNs,String(BigInt(t)*1000000n));
    assert.equal(item.endNs,String(BigInt(t+950)*1000000n));
    assert.equal(item.options?.beforeSec,0);
    assert.equal(item.options?.afterSec,0);
    assert.equal(item.options?.curveMode,'both');
    assert.equal(item.calculations?.[0].method,'DIFFERENCE');
    assert.deepEqual(item.variables.map(v=>v.telemetryId),['a','b']);
    return render();
  }},record,row,cycle,'both');
  assert.equal(calls,1);
  assert.equal(result.png,'x');
});

test('embedded HOLD cycles preserve completion, rejection, interruption and lack of data across both views', () => {
  const criterion = {telemetry_id:'A',op:'less_equal',value:5,telemetry_definition_snapshot:{dependencies:[{telemetry_id:'A',fields:{unit:'A'}}]}};
  const rule = rawRule([criterion]);
  for (const [result,reason,status,label,verdict] of [
    ['PASS','PHASE_COMPLETED','PASS','通过','PASS'],
    ['FAIL','PHASE_COMPLETED','FAIL','失败','FAIL'],
    ['STOPPED','OPERATOR_STOPPED','STOPPED','人工停止','INCOMPLETE'],
    ['INTERRUPTED','TEST_INTERRUPTED','FAIL','异常中断','INCOMPLETE'],
    ['INDETERMINATE','TEST_COMPLETED','INCOMPLETE','无有效判读数据','INCOMPLETE'],
    ['STOPPED','SESSION_STOPPED','STOPPED','监视停止','INCOMPLETE'],
  ]) {
    const event = {...start,kind:'JUDGEMENT_CYCLE_ENDED',occurred_at_utc:new Date(t+500).toISOString(),
      evidence:{result,cycle_end_reason:reason,criteria:[{...criterion,source_id:'offline',actual_value:2,has_valid_sample:result!=='INDETERMINATE'}]}};
    const events = [start,...(result==='FAIL'?[{...start,kind:'ALARM_STARTED',evidence:{criteria:[{...criterion,actual_value:8}]}}]:[]),event];
    const [row] = processRows(set(rule),events,status);
    const [item] = monitorReportItems(events,{rules:[rule]});
    assert.equal(row.state,label);
    assert.equal(item.verdict,verdict);
    assert.equal(item.variables[0].sourceId,undefined);
    if (verdict==='INCOMPLETE') assert.ok(item.actual.includes(label));
    if (result==='FAIL') assert.match(item.actual,/首次告警 A=8 A，结束时 A=2 A/);
  }
});
