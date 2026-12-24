import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { IndependentMonitor } from '../packages/vtsuite-testing-ui/src/independent-monitor.js';
import { Running } from '../packages/vtsuite-testing-ui/src/running.js';
import type { Run } from '../packages/vtsuite-testing-ui/src/model.js';

test('independent monitoring binds its own selected profile, evidence and controls without starting a test', () => {
  const c = new MonitorController(async () => { throw Error('unexpected request'); });
  const profile = {name:'供电准则',profile_id:'p',groups:[{name:'供电',rules:[{
    rule_id:'r',name:'主供电',judgement_interval:{requirement:'HOLD',start:{type:'IMMEDIATE'},end:{type:'SESSION_END'}},
    assertion:{criteria:[{telemetry_id:'A',op:'greater',value:0}]},
  }]}],runtime:{profileId:'p',state:'STOPPED'}};
  const render = () => renderToStaticMarkup(React.createElement(IndependentMonitor, {
    controller:c,modelId:'m',active:true,openReport(){},openLibrary(){},
  }));
  c.patch({selected:'p',profiles:[profile],runtime:{profileId:'other',state:'RUNNING'}});
  assert.match(render(),/供电准则.*开始判读.*主供电/s);
  c.patch({runtime:{profileId:'p',state:'RUNNING',sessionId:'session',rules:[{
    ruleId:'r',stateText:'异常',activeAlarm:true,alarmEventId:'alarm',evidence:{criteria:[{telemetry_id:'A',actual_value:0}]},
  }]}});
  assert.match(render(),/暂停.*停止判读.*持续监视.*A=0.*确认告警/s);
  c.patch({runtime:{profileId:'p',state:'PAUSED',sessionId:'session'}});
  assert.match(render(),/继续判读/);
  c.patch({runtime:{profileId:'p',state:'STOPPED',sessionId:'session'}});
  assert.match(render(),/查看报告/);
});

function renderPostMonitor(patch: Partial<Run>) {
  return renderToStaticMarkup(React.createElement(Running,{
    modelId:'m',initialRun:{runId:'r',status:'RUNNING',activePhase:'POST_MONITOR',mode:'JUDGE',
      name:'后续监视',postMonitorElapsedMs:10000,steps:[],abnormals:[],...patch},
    call:async()=>{throw Error('unexpected request');},confirmStep:async()=>{throw Error('unexpected confirmation');},
  }));
}

test('manual monitoring keeps one finish action and its clock in the run header without a prompt', () => {
  const html = renderPostMonitor({endStrategy:{mode:'MANUAL'}});
  assert.match(html,/vt-monitor-run-title.*持续监视.*已持续 10.*vt-test-actions.*>结束监视…<.*>停止…</s);
  assert.equal(html.match(/>结束监视…</g)?.length,1);
  assert.doesNotMatch(html,/vt-test-positive-note|步骤已完成，正在继续监视|提前结束监视|<dialog/);
});

test('timed and conditional monitoring keep waiting without opening a confirmation', () => {
  const timed = renderPostMonitor({endStrategy:{mode:'FIXED_DURATION',durationMs:30000},postMonitorRemainingMs:20000});
  assert.match(timed,/定时监视.*剩余 20\.000 s.*>提前结束监视…</s);
  const conditional = renderPostMonitor({status:'PAUSED',mode:'EXECUTE',endStrategy:{mode:'UNTIL_CONDITION',timeoutMs:30000}});
  assert.match(conditional,/上限 30 s.*等待结束条件.*已持续 10\.000 s.*>继续<.*>提前结束监视…</s);
  for (const html of [timed,conditional]) assert.doesNotMatch(html,/vt-test-positive-note|<dialog|确认结束/);
});

test('the finish action is unavailable before and after the post-monitor phase', () => {
  for (const patch of [{activePhase:'EXECUTING'}, {status:'PASS'}, {status:'FAIL'}, {status:'STOPPED'}]) {
    assert.doesNotMatch(renderPostMonitor(patch),/结束监视…|已持续 10|确认结束/);
  }
});
