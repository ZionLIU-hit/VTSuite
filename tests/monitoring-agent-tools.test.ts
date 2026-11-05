import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import ToolRuntime,{type ToolDefinition,type ToolExecutionResult} from '@deepseek-ai/dsh-tools';
import { createMonitoringTools } from '../packages/vtsuite-monitoring/src/tools.js';

const executeWithDshRuntime=async(tools:ToolDefinition[],name:string,args:Record<string,unknown>,signal=new AbortController().signal)=>{
 const ctx=new Context();ctx.provide('systemPrompt');ctx.set('systemPrompt',{tools:()=>()=>{}} as never);new ToolRuntime(ctx);
 for(const tool of tools)ctx.tools.register(tool);
 try{return await ctx.tools.execute({name,arguments:args,signal,callId:'qa-approval-call' as never,agent:{id:'agent-A'} as never});}
 finally{await ctx.fiber.dispose();}
};
const resultStatus=(result:ToolExecutionResult)=>result.isError?(result.error.info?.code??result.error.message):(result.value as Record<string,any>).status;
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
 const result=executeWithDshRuntime(tools,tool.name,{modelId:'model-A',profileId:'profile-A'});
 await new Promise(resolve=>setTimeout(resolve,0));state.version='2';approval.resolve('allowed-once');const outcome=await result;
 assert.equal(calls.includes('tm.monitor.pause'),false,'approval for the old protocol/session must not authorize a later session');
 assert.equal(resultStatus(outcome),'MONITOR_REQUEST_STALE');
});

test('an approved monitoring operation reaches the model-scoped Native tool exactly once',async()=>{
 const calls:string[]=[],approvalRequests:any[]=[],state={resourceId:'protocol-A',version:'1',sessionId:'',sessionState:'STOPPED'};
 const service={access:{forAgent:async(_agentId:string,modelId:string)=>({modelId,rootPath:'C:/A',sources:[]})},forAgent:async(method:string,args:Record<string,any>)=>{
  calls.push(method);
  if(method==='tm.monitor.list')return {status:'OK',binding:{resource_id:state.resourceId,version:state.version},profiles:[{profile_id:'profile-A',name:'QA',runtime:{state:state.sessionState,sessionId:state.sessionId}}]};
  if(method==='tm.monitor.workspace')return {status:'OK',sessions:state.sessionState==='STOPPED'?[]:[{profileId:'profile-A',sessionId:state.sessionId,state:state.sessionState}]};
  if(method==='tm.monitor.start'){state.sessionId='session-started';state.sessionState='RUNNING';return {status:'OK'}};
  return {status:'OK'};
 }};
 const tools=createMonitoringTools(service as never,async request=>{approvalRequests.push(request);return true;});
 const tool=tools.find(item=>item.name==='vtsuite_monitor_start')!;
 const result=await executeWithDshRuntime(tools,tool.name,{modelId:'model-A',profileId:'profile-A'});
 assert.equal(resultStatus(result),'OK');assert.equal(calls.filter(name=>name==='tm.monitor.start').length,1);
 assert.equal(approvalRequests.length,1);assert.equal(approvalRequests[0].toolName,tool.name);assert.equal(approvalRequests[0].callId,'qa-approval-call');
 assert.match(approvalRequests[0].reason,/protocol-A@1/);assert.match(approvalRequests[0].reason,/profile-A/);
});

test('a rejected monitoring approval fails closed without calling the Native lifecycle operation',async()=>{
 const calls:string[]=[],state={resourceId:'protocol-A',version:'1',sessionId:'',sessionState:'STOPPED'};
 const service={access:{forAgent:async(_agentId:string,modelId:string)=>({modelId,rootPath:'C:/A',sources:[]})},forAgent:async(method:string)=>{
  calls.push(method);
  if(method==='tm.monitor.list')return {status:'OK',binding:{resource_id:state.resourceId,version:state.version},profiles:[{profile_id:'profile-A',name:'QA',runtime:{state:state.sessionState,sessionId:state.sessionId}}]};
  if(method==='tm.monitor.workspace')return {status:'OK',sessions:[]};
  return {status:'OK'};
 }};
 const tools=createMonitoringTools(service as never,async()=>false),tool=tools.find(item=>item.name==='vtsuite_monitor_start')!;
 const result=await executeWithDshRuntime(tools,tool.name,{modelId:'model-A',profileId:'profile-A'});
 assert.equal(resultStatus(result),'APPROVAL_REQUIRED');assert.equal(calls.includes('tm.monitor.start'),false);
});

test('withdrawing the DSH call signal cancels the pending approval without starting monitoring',async()=>{
 const requested=gate(),calls:string[]=[],state={resourceId:'protocol-A',version:'1',sessionId:'',sessionState:'STOPPED'},signal=new AbortController();
 const service={access:{forAgent:async(_agentId:string,modelId:string)=>({modelId,rootPath:'C:/A',sources:[]})},forAgent:async(method:string)=>{
  calls.push(method);
  if(method==='tm.monitor.list')return {status:'OK',binding:{resource_id:state.resourceId,version:state.version},profiles:[{profile_id:'profile-A',name:'QA',runtime:{state:state.sessionState,sessionId:state.sessionId}}]};
  if(method==='tm.monitor.workspace')return {status:'OK',sessions:[]};
  return {status:'OK'};
 }};
 const tools=createMonitoringTools(service as never,async request=>{
  requested.resolve('requested');
  return await new Promise<boolean>(resolve=>{
   if(request.signal.aborted){resolve(false);return;}
   request.signal.addEventListener('abort',()=>resolve(false),{once:true});
  });
 });
 const tool=tools.find(item=>item.name==='vtsuite_monitor_start')!;
 const result=executeWithDshRuntime(tools,tool.name,{modelId:'model-A',profileId:'profile-A'},signal.signal);
 await requested.promise;signal.abort(new Error('QA withdrew request'));const outcome=await result;
 assert.equal(calls.includes('tm.monitor.start'),false);
 assert.equal(resultStatus(outcome),'ABORTED');
});

test('a start-stop session identity change during approval is rejected even after state returns to STOPPED',async()=>{
 const approval=gate(),requested=gate(),calls:string[]=[],state={resourceId:'protocol-A',version:'1',sessionId:'session-before',sessionState:'STOPPED'};
 const service={access:{forAgent:async(_agentId:string,modelId:string)=>({modelId,rootPath:'C:/A',sources:[]})},forAgent:async(method:string)=>{
  calls.push(method);
  if(method==='tm.monitor.list')return {status:'OK',binding:{resource_id:state.resourceId,version:state.version},profiles:[{profile_id:'profile-A',name:'QA',runtime:{state:state.sessionState,sessionId:state.sessionId}}]};
  if(method==='tm.monitor.workspace')return {status:'OK',sessions:state.sessionState==='STOPPED'?[]:[{profileId:'profile-A',sessionId:state.sessionId,state:state.sessionState}]};
  if(method==='tm.monitor.start'){state.sessionId='session-agent-start';state.sessionState='RUNNING';return {status:'OK'}};
  return {status:'OK'};
 }};
 const tools=createMonitoringTools(service as never,async()=>{requested.resolve('requested');return await approval.promise==='allowed-once';});
 const tool=tools.find(item=>item.name==='vtsuite_monitor_start')!;
 const result=executeWithDshRuntime(tools,tool.name,{modelId:'model-A',profileId:'profile-A'});
 await requested.promise;state.sessionId='session-external-start-stop';state.sessionState='STOPPED';approval.resolve('allowed-once');const outcome=await result;
 assert.equal(calls.includes('tm.monitor.start'),false,'a transient session change cannot pass an equality-only STOPPED check');
 assert.equal(resultStatus(outcome),'MONITOR_REQUEST_STALE');
});
