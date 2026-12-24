import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadRuleSet, processRows} from '../packages/vtsuite-testing-ui/src/process-runtime.js';
import {SampleWindow, readSamples, selectCurves} from '../packages/vtsuite-testing-ui/src/process-samples.js';
import {ProcessChart} from '../packages/vtsuite-testing-ui/src/process-chart.js';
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
  const live = await loadRuleSet((async(method:string,args:Record<string,unknown>)=>{
    assert.equal(method,'test.publish.get');assert.equal(args.publicationRevision,5);
    return {publication:{specification_id:'fly',publication_revision:5,
      specification:{steps:[{step_id:'s1',step_group:{name:'准备'}}]},monitoring_snapshot:{
      profile:{groups:[{name:'电源组',rules:[rawRule()]}]},reportByRule:{r:{plot:'always',curveMode:'both'}}}}};
  }) as Call,run,false,new AbortController().signal);
  assert.deepEqual(live.stepGroups,{s1:'准备'});
  assert.equal(live.rules[0].localGroup,'电源组');
  assert.equal(live.rules[0].report.curveMode,'both');
  const page = (async(method:string,args:Record<string,unknown>)=>{
    assert.equal(method,'test.record.get');
    return {summary:run,evidenceSha256:'h',monitorRuleTotal:1,monitorEventTotal:2,
      ...(args.section==='monitorRules'?{monitorRules:[rawRule()]}:args.offset?{monitorEvents:[{...start,kind:'JUDGEMENT_CYCLE_ENDED'}]}:
      {monitorEvents:[start],nextOffset:1})};
  }) as Call;
  const archive=await loadRuleSet(page,run,true,new AbortController().signal);
  assert.equal(archive.events?.length,2);assert.equal(archive.rules[0].id,'r');
});

test('only a real cycle starts a plot, failure-only and changes follow events, not step status',()=>{
  assert.equal(processRows(set(),[],'RUNNING')[0].automatic,false);
  const pending=processRows(set(rawRule([criterion],'failure')),[start],'RUNNING')[0];
  assert.equal(pending.automatic,false);
  const change={...start,kind:'ALARM_OCCURRED',evidence:{previous_value:0,current_value:1,actual_display:'正常'}};
  const row=processRows(set(rawRule([{telemetry_id:'a'}],'failure','RECORD_CHANGES')),[{...start,kind:'EVENT_STARTED'},change],'RUNNING')[0];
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
