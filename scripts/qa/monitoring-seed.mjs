// Test-only Cordis overlay. Never bundled or loaded by the product profile.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
export const name='monitoring-acceptance-fixture';
export const inject=['vtsuiteLibrary','vtsuiteLibraryUi','vtsuiteTelemetry','tools','sessionController'];
export async function apply(ctx,config){
 const signal=new AbortController().signal,tm=ctx.vtsuiteTelemetry,lib=ctx.vtsuiteLibrary;
 const root=path.resolve(config.root),report={baseline:'3319f9e429658196b44fdef78d7da43cfe97be02',status:'STARTING',models:[],commands:[]};
 await mkdir(root,{recursive:true});
 const output=()=>writeFile(path.join(root,'report.json'),JSON.stringify(report,null,2));
 const call=(model,op,args={})=>tm.forModel('tm.'+op,{modelId:model.id,...args},signal);
 try{
  const catalog=await lib.catalog.load(signal);
  for(const name of ['合成型号 A','合成型号 B']){
   let model=catalog.models.find(m=>m.name===name);
   if(!model){const result=await ctx.vtsuiteLibraryUi.request('project_initialize',{name,rootPath:path.join(root,name),initializeGit:false},signal);if(result.status!=='OK')throw new Error(JSON.stringify(result));model={id:result.modelId,name,rootPath:result.rootPath,workspaceId:result.workspaceId};}
   const existingSource=(await lib.catalog.load(signal)).sources.find(s=>s.modelId===model.id&&s.absolutePath===path.join(model.rootPath,'协议'));
   const source=existingSource?await lib.catalog.updateSource({sourceId:existingSource.id,resourceKind:'tm_protocol'},signal):await lib.catalog.register({modelId:model.id,path:path.join(model.rootPath,'协议'),resourceKind:'tm_protocol',category:'协议与配置'},signal);
   const fields=[{id:'V_A',name:'母线电压 A',dataType:'Float64',streamPosition:0,declaredLength:8,unit:'V'},{id:'V_B',name:'母线电压 B',dataType:'Float64',streamPosition:8,declaredLength:8,unit:'V'},{id:'RAW64',name:'精确 UInt64 原码',dataType:'UInt64',streamPosition:16,declaredLength:8},{id:'STATE',name:'工作模式',dataType:'UInt8',streamPosition:24,declaredLength:1,enumMapping:{'0':'待机','1':'运行','2':'故障'}},{id:'COUNT',name:'计数器',dataType:'UInt16',streamPosition:25,declaredLength:2}];
   for(let i=1;i<=120;i++)fields.push({id:'MANY_'+i,name:'模板遥测 '+String(i).padStart(3,'0')+' · 长名称',dataType:'Float64',streamPosition:0,declaredLength:8,unit:'V'});
   const protocol={schemaVersion:'2.0',protocolId:'synthetic-monitor',protocolName:'合成状态监视协议',telemetry:fields};
   const set={documentType:'vtm.protocol-set',schemaVersion:'1.0',protocolSetId:'synthetic-set',protocolSetName:'状态监视验收协议集',sources:[{sourceId:'synthetic',groupName:'合成遥测',channel:'onboard',originalFilename:'synthetic.json',protocol}]};
   const made=await call(model,'protocol.create',{protocol:set,saveTo:{sourceId:source.id,relativePath:'monitor-set.json'},overwrite:true,activate:config.emptyProtocol!==true});
   model.resourceId=made.resourceId;report.models.push(model);
   if(config.emptyProfiles)continue;
   const criterion={criterion_id:randomUUID(),telemetry_id:'V_A',telemetry_name:'母线电压 A',telemetry_type:'Float64',op:'greater_equal',value:1,target_configured:true};
   const rule={rule_id:randomUUID(),name:'电压连续监视',description:'仅合成数据，不连接设备。',enabled:true,severity:'WARNING',alarm_action:'ALARM',alarm_direction:'WHEN_FALSE',judgement_interval:{requirement:'HOLD',start:{type:'IMMEDIATE',entry_window_ms:0,logic:'AND',criteria:[]},end:{type:'SESSION_END',logic:'AND',criteria:[]}},assertion:{logic:'AND',criteria:[criterion]},timing:{start_delay_ms:0,continuous_satisfaction_ms:0,abnormal_confirm_ms:0,recovery_confirm_ms:0}};
   const profile={document_type:'vtm.monitoring-profile',schema_version:'1.0',profile_id:'qa-primary',name:'合成连续监视准则',description:'配置与事件验收',version:'1.0',groups:[{group_id:'qa-group',name:'电源分组',rules:[rule,{...structuredClone(rule),rule_id:randomUUID(),name:'第二条监视规则'}]}]};
   await call(model,'monitor.save',{profile});
   await call(model,'monitor.save',{profile:{...profile,profile_id:'qa-secondary',name:'并行准则 · 长名称用于检查省略与提示'}});
   await call(model,'monitor.template.save',{template:{templateId:'qa-template',name:'电源监视模板',folder:'电源',description:'模板插入、解析与变量预览验收',profile}});
   const manyTemplate=structuredClone(profile);manyTemplate.groups[0].rules[0].assertion.criteria=fields.filter(f=>f.id.startsWith('MANY_')).map(f=>({...criterion,criterion_id:randomUUID(),telemetry_id:f.id,telemetry_name:f.name}));manyTemplate.groups[0].rules= manyTemplate.groups[0].rules.slice(0,1);
   await call(model,'monitor.template.save',{template:{templateId:'qa-template-many',name:'大量遥测模板 · 120 项',folder:'压力验收',description:'搜索、多列和预览高度验收',profile:manyTemplate}});
   const many={...structuredClone(profile),profile_id:'qa-many',name:'大量规则验收 · 150 条'};many.groups[0].rules=Array.from({length:150},(_,i)=>({...structuredClone(rule),rule_id:'many-'+i,name:'规则 '+String(i+1).padStart(3,'0')+' · 长名称滚动与选择保持'}));await call(model,'monitor.save',{profile:many});
  }
  report.status='READY';await output();
 }catch(error){report.status='FAIL';report.error=String(error);await output();return;}
 // Finite, local-only acceptance actions; no arbitrary method, path or code input.
 let busy=false,last='';const original=tm.forModel.bind(tm);let readMode='normal',readModel=report.models[0].id;
 tm.forModel=async(method,args,sig)=>{if(args.modelId===readModel&&['tm.monitor.list','tm.monitor.workspace'].includes(method)){if(readMode==='fail')throw new Error('合成连接失败（验收注入）');if(readMode==='delay')await new Promise(r=>setTimeout(r,2500));}return original(method,args,sig);};
 const timer=setInterval(async()=>{if(busy)return;busy=true;try{
  const command=JSON.parse(await readFile(path.join(root,'command.json'),'utf8'));if(!command.id||command.id===last)return;last=command.id;const model=report.models[command.model==='B'?1:0];let result;
  if(['normal','fail','delay'].includes(command.action)){readMode=command.action;readModel=model.id;result={readMode,modelId:readModel};}
  else if(['start','pause','resume','stop'].includes(command.action))result=await call(model,'monitor.'+command.action,{profileId:command.profile==='secondary'?'qa-secondary':'qa-primary'});
  else if(command.action==='stopAll')result=await call(model,'monitor.stopAll');
  else if(command.action==='sample'){
   const bytes=Buffer.alloc(27);bytes.writeDoubleBE(command.abnormal?0:2,0);bytes.writeDoubleBE(3,8);bytes.writeBigUInt64BE(9007199254740993n,16);bytes[24]=1;bytes.writeUInt16BE(1,25);result=await call(model,'decode',{resourceId:model.resourceId,hex:bytes.toString('hex'),apply:true});
  }else if(command.action==='emptyProfiles'){await call(model,'monitor.stopAll');const profiles=await call(model,'monitor.list');for(const p of profiles.profiles)await call(model,'monitor.remove',{profileId:p.profile_id});result={status:'OK'};}
  else if(command.action==='unload')result=await call(model,'protocol.close');
  else if(command.action==='load')result=await call(model,'protocol.open',{resourceId:model.resourceId});
  else if(command.action==='toolRead'){
   const current=await lib.catalog.load(signal),actor=current.models.find(m=>m.id===report.models[0].id),tool='vtsuite_monitor_profiles';
   if(!ctx.tools.get(tool))throw new Error('Monitoring tool not registered');
   const resolved=await ctx.sessionController.resolveAgent(actor.agentSessionId);
   if(!resolved.agent)throw new Error('QA model session could not resolve: '+JSON.stringify(resolved));
   result=await ctx.tools.execute({name:tool,arguments:{modelId:model.id},signal,callId:'qa-monitor-'+command.id,agent:resolved.agent});
  }
  else throw new Error('Unsupported fixture action');
  report.commands.push({id:command.id,action:command.action,status:'OK',result});await output();
 }catch(error){if(error.code!=='ENOENT'){report.commands.push({id:last,status:'ERROR',error:String(error)});await output();}}finally{busy=false;}},250);
 ctx.effect(()=>()=>{clearInterval(timer);tm.forModel=original;});
}
