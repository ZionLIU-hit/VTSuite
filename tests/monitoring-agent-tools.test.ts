import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { createMonitoringTools } from '../packages/vtsuite-monitoring/src/tools.js';

const execution=(name:string)=>({name,callId:'call-1',agent:{id:'agent-A'},signal:new AbortController().signal,deferContext(){},concludeTurn(){}} as unknown as ToolRunContext);
const gate=()=>{let resolve!:(value:string)=>void;const promise=new Promise<string>(done=>resolve=done);return {promise,resolve};};

test('monitoring Agent exposes only scoped monitoring query and approved lifecycle/acknowledgement tools',()=>{
 const tools=createMonitoringTools({} as never,async()=>true),names=tools.map(tool=>tool.name);
 assert.deepEqual(names,['vtsuite_monitor_profiles','vtsuite_monitor_workspace','vtsuite_monitor_profile','vtsuite_monitor_validate','vtsuite_monitor_events','vtsuite_monitor_sessions','vtsuite_monitor_start','vtsuite_monitor_pause','vtsuite_monitor_resume','vtsuite_monitor_stop','vtsuite_monitor_stop_all','vtsuite_monitor_acknowledge','vtsuite_monitor_clear_display']);
});

test('a session operation is not applied if the approved model protocol or session identity changed while approval was pending',async()=>{
 const approval=gate(),calls:string[]=[],state={resourceId:'protocol-A',version:'1',sessionId:'session-A',sessionState:'RUNNING'};
 const service={access:{forAgent:async(_agentId:string,modelId:string)=>({modelId,rootPath:'C:/A',sources:[]})},forAgent:async(method:string,args:Record<string,any>,agentId:string)=>{calls.push(method);if(method==='tm.monitor.list')return {status:'OK',binding:{resource_id:state.resourceId,version:state.version},profiles:[{profile_id:'profile-A',version:'profile-version-1'}]};if(method==='tm.monitor.workspace')return {status:'OK',sessions:[{profileId:'profile-A',sessionId:state.sessionId,state:state.sessionState}]};if(method==='tm.monitor.pause')return {status:'OK'};return {status:'OK'};}};
 const tools=createMonitoringTools(service as never,async()=>await approval.promise==='allowed-once');
 const tool=tools.find(item=>item.name==='vtsuite_monitor_pause')!;
 const result=tool.execute({modelId:'model-A',profileId:'profile-A'},execution(tool.name));
 await new Promise(resolve=>setTimeout(resolve,0));state.version='2';state.sessionId='session-B';state.sessionState='PAUSED';approval.resolve('allowed-once');await result;
 assert.equal(calls.includes('tm.monitor.pause'),false,'approval for the old protocol/session must not authorize a later session');
});
