import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';

async function fixture() {
  const root = path.resolve('.local/tests/tm-runtime', randomUUID()); await mkdir(root, { recursive: true });
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '合成遥测集成测试' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  await library.catalog.bindSession(model.id, 'tm-integration-session', signal);
  const source = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol', category: '协议与配置' }, signal);
  const manager = new RuntimeManager({ executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'), stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library); await service.initialize();
  const tools = createTelemetryTools(service, async () => true);
  const run = async (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === 'vtsuite_tm_' + name)!.execute(args, { signal, agent: { id: 'tm-integration-session' } } as never) as Promise<Record<string, any>>;
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel('tm.' + method, { ...args, modelId: model.id }, signal);
  return { root, signal, library, model, source, manager, service, run, call, async dispose() { await service.dispose(); await manager.stop(); } };
}

const child=(id:string,value:number)=>({schemaVersion:'2.0',protocolId:id,protocolName:id,telemetryModel:{schemaVersion:'1.0',offsetBase:'payload_start',templates:[{id:id+'-header',fields:[{id:'id',startBit:0,width:8,role:'packet_identifier'}],payload:{offsetBit:8}}],packets:[{id,name:id,templateId:id+'-header',match:[{fieldId:'id',value:String(value)}]}]},telemetry:[{id:id+'-value',name:id,dataType:'UInt8',streamPosition:0,declaredLength:1,packetBindings:[{packetId:id}]}]});
test('cross-source packet move preserves header decoding and rewrites saved/temporary page and plot references',async()=>{
 const f=await fixture();try{
 const set={documentType:'vtm.protocol-set',schemaVersion:'1.0',protocolSetId:'set',protocolSetName:'set',sources:[{sourceId:'one',groupName:'one',channel:'onboard',originalFilename:'one.json',protocol:child('P',1)},{sourceId:'two',groupName:'two',channel:'onboard',originalFilename:'two.json',protocol:child('Q',2)}]};
 const created=await f.call('protocol.create',{protocol:set,saveTo:{sourceId:f.source.id,relativePath:'set.json'},activate:true});const rid=created.resourceId;
 const reference={sourceId:'one',packetId:'P',telemetryId:'P-value'};
 const page=await f.call('page.create',{name:'page',protocolResourceId:rid,references:[reference]});await f.call('page.save',{pageId:page.page.id,expectedRevision:page.page.revision});
 await f.call('preferences.update',{preferences:{plotTemplates:[{id:'plot',name:'plot',type:'time',references:[reference]}]}});
 const args={resourceId:rid,version:created.version,protocolSourceId:'one'};
 const folder=await f.call('packet.organize',{...args,action:'create',name:'电源'});const folderId=folder.organization.folders[0].id;
 await f.call('packet.organize',{...args,action:'assign',packetId:'P',folderId});
 const originalCall=f.manager.call.bind(f.manager);f.manager.call=(async(method:string,...rest:any[])=>{if(method==='tm.protocol.update')throw new Error('simulated write failure');return (originalCall as any)(method,...rest);}) as any;
 await assert.rejects(f.call('packet.organize',{...args,action:'move',packetId:'P',targetSourceId:'two'}),/simulated/);f.manager.call=originalCall;
 assert.equal((await f.call('page.list')).pages[0].references[0].sourceId,'one','failed write restores persisted page references');
 const result=await f.call('packet.organize',{...args,action:'move',packetId:'P',targetSourceId:'two'});assert.equal(result.status,'OK');
 const disk=JSON.parse(await readFile(path.join(f.root,'set.json'),'utf8'));assert.equal(disk.sources[0].protocol.telemetry.length,0);assert.equal(disk.sources[1].protocol.telemetry.length,2);
 assert.equal((await f.call('page.list')).pages[0].references[0].sourceId,'two');assert.equal((await f.call('preferences.get')).preferences.plotTemplates[0].references[0].sourceId,'two');
 const decoded=await f.call('decode',{resourceId:rid,hex:'0105',channel:'onboard'});assert.equal(decoded.items.find((v:any)=>v.telemetryId==='P-value').rawValue,'5');
 assert.equal((await f.call('packet.organize',{...args,action:'list'})).organization.assignments.P,undefined);
 await assert.rejects(f.call('packet.organize',{...args,action:'move',packetId:'P',targetSourceId:'two'}));
 assert.deepEqual(JSON.parse(await readFile(path.join(f.root,'set.json'),'utf8')),disk);
 }finally{await f.dispose();}
});
test('nested packet folders persist, reject duplicate siblings and delete only organization',async()=>{
 const f=await fixture();try{
 const created=await f.call('protocol.create',{protocol:child('P',1),saveTo:{sourceId:f.source.id,relativePath:'p.json'},activate:true});const args={resourceId:created.resourceId,version:created.version};
 const root=(await f.call('packet.organize',{...args,action:'create',name:'根'})).organization.folders[0].id;
 const childFolder=(await f.call('packet.organize',{...args,action:'create',name:'子',parentId:root})).organization.folders[1].id;
 await f.call('packet.organize',{...args,action:'assign',packetId:'P',folderId:childFolder});
 await assert.rejects(f.call('packet.organize',{...args,action:'create',name:'子',parentId:root}),/同级/);
 const reopened=new TelemetryService(f.manager,f.library);const read=await reopened.forModel('tm.packet.organize',{...args,action:'list',modelId:f.model.id},f.signal);assert.equal(read.organization.assignments.P,childFolder);await reopened.dispose();
 await f.call('packet.organize',{...args,action:'remove',folderId:root});assert.equal((await f.call('packet.organize',{...args,action:'list'})).organization.folders.length,0);
 assert.equal(JSON.parse(await readFile(path.join(f.root,'p.json'),'utf8')).telemetry.length,1);
 }finally{await f.dispose();}
});
