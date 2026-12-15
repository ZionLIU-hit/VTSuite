import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {VtcCatalogStore} from '../packages/vtsuite-telecommand-ui/src/vtc-catalog-store.js';
import {decodeResourceId} from '../packages/vtsuite-library/src/search/resources.js';

async function fixture(t: {after(fn:()=>Promise<void>):void}) {
  const root=await mkdtemp(path.join(os.tmpdir(),'vtc-catalog-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const dir=path.join(root,'指令'), file=path.join(root,'command_catalog.json');
  await mkdir(dir);
  const json=JSON.stringify({commands:[{command_id:'SW_A',name:'样例',category:'甲类',packet_format:'sunwise_control',
    parameters:[{name:'温度',input_type:'float32',unit:'℃',metadata:{xlsx_initial_value:'0'},input_options:[{value:'0',label:'低温'}]}]}]});
  await writeFile(file,json);
  const scope={actor:{kind:'ui' as const},modelId:'m',rootPath:root,sources:[{type:'directory' as const,resourceKind:'command_library' as const,
    id:'source',modelId:'m',absolutePath:dir,category:'指令',displayName:'指令'}]};
  const opened:string[]=[], registered:string[]=[];
  const make=()=>{
    const store=new VtcCatalogStore();
    return async (action:string,id?:string,code?:string):Promise<any>=>store.request(scope,{action,id,code},new AbortController().signal,
      async()=>file,async rid=>{opened.push(rid);return {status:'OK',openedCount:2};},async filename=>{registered.push(filename);return 'p';});
  };
  const settings=path.join(root,'commands','bin-settings.json');
  const entry=(id:string)=>({resource_id:id,target_type:'standard',binary_payload_semantics:'command_payload',
    main_control_binding:{sunwise_control:{node:'VXWORK',function_id:1,unit_id:0,interface_id:1},name:'示例',
      sha256:createHash('sha256').update('same').digest('hex')}});
  const prepare=async()=>{
    await mkdir(path.join(root,'commands','甲'),{recursive:true});
    for (const k of ['a','b']) await writeFile(path.join(root,'commands','甲',k+'.bin'),'same');
    await writeFile(settings,JSON.stringify({schema_version:'1.0',bins:{'甲/a.bin':entry('SW_1'),'甲/b.bin':entry('SW_2')}}));
  };
  return {root,dir,file,settings,prepare,entry,opened,registered,make,req:make(),json};
}

test('VTC catalog preserves both bindings for identical BINs, reopens by model and activates once',async t=>{
  const f=await fixture(t); await f.prepare();
  const {id,bins,fields}=(await f.req('pick')).preview;
  assert.deepEqual([bins,fields],[2,1]);
  assert.deepEqual(await readdir(f.dir),[]);
  await assert.rejects(f.make()('install',id));
  await f.req('install',id);
  assert.deepEqual(decodeResourceId(f.opened[0]),['source',id]);
  assert.deepEqual(f.registered,[]);
  const view=await f.make()('browse',id,'SW_A');
  assert.equal(view.fields[0].name,'温度'); assert.equal(view.fields[0].value,'低温 (0)');
  assert.equal(await readFile(path.join(f.dir,id,'command_catalog.json'),'utf8'),f.json);
  await f.req('pick');await f.req('install',id);
  assert.deepEqual(await readdir(f.dir),[id]);
  await writeFile(path.join(f.dir,'.vtc-load-once'),id);
  assert.equal((await f.make()('startup')).loaded.id,id);
  assert.equal((await f.make()('startup')).loaded,undefined);
  assert.equal(f.opened.length,3);
});
test('VTC import prevents path escapes, detects changes after preview and publishes no partial batch',async t=>{
  const f=await fixture(t);await f.prepare();
  const {id}=(await f.req('pick')).preview;
  await writeFile(path.join(f.root,'commands','甲','b.bin'),'changed');
  await assert.rejects(f.req('install',id),/校验/);
  await writeFile(f.file,f.json+' ');
  await assert.rejects(f.req('install',id),/变化/);
  await writeFile(f.settings,JSON.stringify({schema_version:'1.0',bins:{'../escape.bin':f.entry('a')}}));
  await assert.rejects(f.req('pick'),/路径/);
  await assert.rejects(f.req('browse','../other'));
  assert.deepEqual(await readdir(f.dir),[]);assert.equal(f.opened.length,0);
});
test('Standalone ordinary VTC JSON uses the existing protocol editor without opening a BIN directory',async t=>{
  const f=await fixture(t);
  await writeFile(f.file,f.json.replace('sunwise_control','tw2'));
  const {id}=(await f.req('pick')).preview;
  const result=await f.req('install',id);
  assert.equal(result.protocolId,'p');assert.equal(f.registered.length,1);
  assert.equal(f.opened.length,0);
});
