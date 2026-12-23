import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { IndependentMonitor } from '../packages/vtsuite-testing-ui/src/independent-monitor.js';
import { Running } from '../packages/vtsuite-testing-ui/src/running.js';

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

test('the post-run monitoring phase retains a single finish control and shows elapsed time', () => {
  const html = renderToStaticMarkup(React.createElement(Running,{
    modelId:'m',initialRun:{runId:'r',status:'RUNNING',activePhase:'POST_MONITOR',mode:'JUDGE',
      name:'后续监视',postMonitorElapsedMs:10000,steps:[],abnormals:[]},
    call:async()=>{throw Error('unexpected request');},confirmStep:async()=>{throw Error('unexpected confirmation');},
  }));
  assert.match(html,/正在继续监视.*已持续 10/s);
  assert.equal(html.match(/结束监视并完成/g)?.length,1);
});
