import path from 'node:path';
import {mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {createServices} from '../packages/vtsuite-library/src/tools/index.js';
import {RuntimeManager} from '../packages/vtsuite-runtime-host/src/manager.js';
import {TelemetryService} from '../packages/vtsuite-telemetry/src/service.js';
export const remediationFixture=async()=>{
 const directory=path.resolve('.local/tests/moon1',randomUUID());await mkdir(directory,{recursive:true});const signal=new AbortController().signal;
 const library=createServices({catalogPath:path.join(directory,'catalog.json')});
 const modelA=await library.catalog.create({name:'monitor-a'},signal),modelB=await library.catalog.create({name:'monitor-b'},signal);
 const directoryA=path.join(directory,'model-a'),directoryB=path.join(directory,'model-b');await mkdir(directoryA);await mkdir(directoryB);
 const sources=new Map<string,any>();
 for(const [model,root] of [[modelA,directoryA],[modelB,directoryB]] as const){await library.catalog.change(signal,c=>{c.models.find(v=>v.id===model.id)!.rootPath=root;});sources.set(model.id,await library.catalog.register({modelId:model.id,path:root,resourceKind:'tm_protocol'},signal));}
 const manager=new RuntimeManager({executable:path.resolve(process.env.VTSUITE_TEST_RUNTIME??'packages/vtsuite-all/runtime/vtsuite-runtime.exe'),stateDirectory:path.join(directory,'runtime')});
 const telemetry=new TelemetryService(manager,library);await telemetry.initialize();
 const call=(modelId:string,method:string,args:Record<string,unknown>={})=>telemetry.forModel('tm.'+method,{modelId,...args},signal);
 const open=async(modelId:string,fields:Record<string,any>[],activate=true)=>{const result=await call(modelId,'protocol.create',{protocol:{schemaVersion:'2.0',protocolId:'core-'+modelId,protocolName:'Core '+modelId,telemetry:fields},saveTo:{sourceId:sources.get(modelId).id,relativePath:'telemetry-'+modelId+'.json'},activate});return result.resourceId;};
 const rootFor=(modelId:string)=>path.join(directory,modelId===modelA.id?'model-a':'model-b');
 const scope={directory,rootFor,signal,library,manager,telemetry,modelA,modelB,call,open,
 profile:(id:string,rules:Record<string,any>[],name=id)=>({document_type:'vtm.monitoring-profile',schema_version:'1.0',profile_id:id,name,description:'',version:'1.0',groups:[{group_id:'group-'+id,name:'rules',rules}]}),
 rule:(id:string,criterion:Record<string,any>,settings:Record<string,any>={})=>({rule_id:id,name:id,description:'',enabled:true,severity:'WARNING',alarm_action:'ALARM',interval_preset:'FULL',alarm_direction:'WHEN_FALSE',judgement_interval:{requirement:'CHECK_ONCE',start:{type:'IMMEDIATE',entry_window_ms:0,logic:'AND',criteria:[]},end:{type:'SESSION_END',logic:'AND',criteria:[]}},assertion:{logic:'AND',criteria:[{criterion_id:id+'-criterion',...criterion}]},timing:{start_delay_ms:0,continuous_satisfaction_ms:0,abnormal_confirm_ms:0,recovery_confirm_ms:0},...settings}),
 async dispose(){await telemetry.dispose();await manager.stop();}};
 return scope;
};
export const field=(id:string,type:string,extra:Record<string,any>={})=>({id,name:id,dataType:type,streamPosition:0,declaredLength:/64$/.test(type)?8:/32$/.test(type)?4:/16$/.test(type)?2:1,...extra});
