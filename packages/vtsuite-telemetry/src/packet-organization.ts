type J=Record<string,any>;
export interface Organization { folders:{id:string;name:string;parentId:string}[]; assignments:Record<string,string> }
export const emptyOrganization=():Organization=>({folders:[],assignments:{}});
export function organize(org:Organization,args:J):Organization {
 const next=structuredClone(org),action=args.action;
 if(action==='create'||action==='rename'){
  const name=String(args.name??'').trim(),parentId=action==='create'?String(args.parentId??''):next.folders.find(f=>f.id===args.folderId)?.parentId;
  if(!name||parentId===undefined||parentId&&!next.folders.some(f=>f.id===parentId))throw new Error('文件夹名称或父文件夹无效。');
  if(next.folders.some(f=>f.parentId===parentId&&f.id!==args.folderId&&f.name.toLocaleLowerCase()===name.toLocaleLowerCase()))throw new Error('同级文件夹名称已存在。');
  if(action==='create')next.folders.push({id:crypto.randomUUID(),name,parentId});else next.folders.find(f=>f.id===args.folderId)!.name=name;
 }else if(action==='remove'){
  if(!next.folders.some(f=>f.id===args.folderId))throw new Error('文件夹不存在。');
  const removed=new Set([args.folderId]);let count=0;while(count!==removed.size){count=removed.size;for(const f of next.folders)if(removed.has(f.parentId))removed.add(f.id);}
  next.folders=next.folders.filter(f=>!removed.has(f.id));for(const [id,folder]of Object.entries(next.assignments))if(removed.has(folder))delete next.assignments[id];
 }else if(action==='assign'){
  if(args.folderId&&!next.folders.some(f=>f.id===args.folderId))throw new Error('目标文件夹不存在。');
  if(!args.packetId)throw new Error('请选择分包。');if(args.folderId)next.assignments[args.packetId]=args.folderId;else delete next.assignments[args.packetId];
 }else throw new Error('未知文件夹操作。');return next;
}
export function movePacket(document:J,sourceId:string,targetId:string,packetId:string,packetName?:string){
 const result=structuredClone(document);if(result.documentType!=='vtm.protocol-set'||sourceId===targetId)throw new Error('请选择协议集内不同的目标来源。');
 const source=result.sources.find((s:J)=>s.sourceId===sourceId),target=result.sources.find((s:J)=>s.sourceId===targetId);if(!source||!target)throw new Error('来源已不存在。');
 const packets=source.protocol.telemetryModel?.packets??[],selected=packets.filter((p:J)=>p.id===packetId||!p.id&&p.name===packetName);if(selected.length!==1)throw new Error('分包不存在或名称不唯一，请重新加载协议。');
 const packet=selected[0];packet.id=packetId;const targetPackets=target.protocol.telemetryModel?.packets??[];
 if(targetPackets.some((p:J)=>p.id===packetId||p.name===packet.name))throw new Error('目标来源已有同 ID 或同名分包。');
 const moving:J[]=[],remaining:J[]=[];
 for(const field of source.protocol.telemetry??[]){
  const bindings=field.packetBindings??[],picked=bindings.filter((b:J)=>b.packetId===packetId),owns=picked.length>0||!bindings.length&&field.subsystem===packet.name;
  if(!owns){remaining.push(field);continue;}
  const copy=structuredClone(field);const ns=['onboard','dynamics'].includes(source.channel)?source.channel:sourceId.toLowerCase().replace(/[^a-z0-9_]+/g,'_');copy.aliases=[...new Set([...(copy.aliases??[]),ns+'/'+copy.id,ns+'.'+copy.id])];copy.endianness??=source.protocol.defaultEndianness??'BigEndian';copy.bitNumbering??=source.protocol.defaultBitNumbering??'Unspecified';if(bindings.length)copy.packetBindings=picked.map((b:J)=>({...b,...(b.sourceId?{sourceId:targetId}:{})}));
  if(copy.sourceIds)copy.sourceIds=copy.sourceIds.map((id:string)=>id===sourceId?targetId:id);
  if(copy.identity?.sourceId===sourceId)copy.identity.sourceId=targetId;
  moving.push(copy);const retained=bindings.filter((b:J)=>b.packetId!==packetId);if(retained.length)remaining.push({...field,packetBindings:retained});
 }
 if(!moving.length)throw new Error('所选分包没有遥测定义。');
 const targetFields=target.protocol.telemetry??[];if(moving.some(f=>targetFields.some((v:J)=>v.id===f.id)))throw new Error('目标来源已有同 ID 遥测，移动未执行。');
 source.protocol.telemetry=remaining;source.protocol.telemetryModel.packets=packets.filter((p:J)=>p!==packet);
 const templates=[...(target.protocol.telemetryModel?.templates??[])];for(const template of source.protocol.telemetryModel.templates??[]){if(template.id!==packet.templateId)continue;const existing=templates.find((t:J)=>t.id===template.id);if(existing&&JSON.stringify(existing)!==JSON.stringify(template))throw new Error('目标来源有同 ID 的不同报头模板。');if(!existing)templates.push(structuredClone(template));}
 target.protocol.telemetry=[...targetFields,...moving];target.protocol.telemetryModel={...target.protocol.telemetryModel,templates,packets:[...targetPackets,packet]};
 source.protocol.packetOrder=source.protocol.telemetryModel.packets.map((p:J)=>p.name??p.id);target.protocol.packetOrder=target.protocol.telemetryModel.packets.map((p:J)=>p.name??p.id);
 const ids=new Set(moving.map(f=>f.id));
 const remap=(value:any):any=>Array.isArray(value)?value.map(remap):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,k==='sourceId'&&v===sourceId&&value.packetId===packetId&&ids.has(value.telemetryId)?targetId:remap(v)])):value;
 return {protocol:remap(result),remap,telemetryIds:[...ids]};
}
