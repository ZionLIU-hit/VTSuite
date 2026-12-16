import {test} from 'node:test';
import ExcelJS from 'exceljs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, mkdir, realpath, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {VtcCatalogStore} from '../packages/vtsuite-telecommand-ui/src/vtc-catalog-store.js';
import {decodeResourceId} from '../packages/vtsuite-library/src/search/resources.js';

async function fixture(t: {after(fn:()=>Promise<void>):void}) {
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'vtc-catalog-')));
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
    return async (action:string,id?:string,code?:string):Promise<any>=>store.request(scope,
      {action,id,code,...(action === 'pick_commands' && {path:path.dirname(settings)})},new AbortController().signal,
      async()=>{assert.notEqual(action, 'pick_commands'); return file;},async rid=>{opened.push(rid);return {status:'OK',openedCount:2};},async filename=>{registered.push(filename);return 'p';});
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

test('command directories preserve BIN bindings without importing protocols or requiring a catalog',async t=>{
  const f=await fixture(t); await f.prepare();
  await rm(f.file);
  const {id,bins,fields,count}=(await f.req('pick_commands')).preview;
  assert.deepEqual([bins,fields,count],[2,0,0]);
  assert.deepEqual(await readdir(f.dir),[]);
  await assert.rejects(f.make()('install',id));
  const loaded=await f.req('install',id);
  assert.equal(loaded.protocolId,undefined);
  assert.deepEqual(decodeResourceId(f.opened[0]),['source',id]);
  assert.deepEqual(f.registered,[]);
  const home=path.join(f.dir,id);
  assert.deepEqual((await readdir(home)).sort(),['bin-settings.json','甲']);
  assert.deepEqual(await readFile(path.join(home,'bin-settings.json')),await readFile(f.settings));
  const view=await f.make()('browse',id);
  assert.deepEqual(view.items.map((row:any)=>[row.code,row.group]),[['SW_1','甲'],['SW_2','甲']]);
  assert.deepEqual((await f.req('list')).directories,[id]);
  await assert.rejects(f.req('load_protocol',id),/没有可加载/);
  await writeFile(f.file,'invalid catalog');
  assert.equal((await f.req('pick_commands')).preview.id,id);
  await f.req('install',id);
  await f.make()('load_bins',id);
  assert.deepEqual(await readdir(f.dir),[id]);
  assert.equal(f.opened.length,3);
  assert.equal(f.registered.length,0);
});
test('legacy mixed batches reopen by model and activate once without repacking',async t=>{
  const f=await fixture(t); await f.prepare();
  const hash=createHash('sha256').update(f.json).update(await readFile(f.settings)).digest('hex');
  const id='VTC-SW-'+hash.slice(0,12).toUpperCase();
  const home=path.join(f.dir,id);
  await cp(path.dirname(f.settings),home,{recursive:true});
  await writeFile(path.join(home,'command_catalog.json'),f.json);
  assert.deepEqual((await f.req('list')).directories,[]);
  await f.req('load',id);
  assert.deepEqual(decodeResourceId(f.opened[0]),['source',id]);
  const editable = path.join(f.dir,id,'protocol.json');
  assert.deepEqual(f.registered,[editable]);
  assert.equal(await readFile(editable,'utf8'), f.json);
  const edited = f.json.replace('样例','修改');
  await writeFile(editable, edited);
  assert.equal((await f.make()('load_protocol',id)).protocolId,'p');
  assert.equal(f.opened.length,1);
  assert.equal(await readFile(editable,'utf8'), edited);
  const binOnly = await f.make()('load_bins',id);
  assert.equal(binOnly.protocolId,undefined);
  assert.equal(f.registered.length,2);
  const view=await f.make()('browse',id,'SW_A');
  assert.equal(view.fields[0].name,'温度'); assert.equal(view.fields[0].value,'低温 (0)');
  assert.equal(await readFile(path.join(f.dir,id,'command_catalog.json'),'utf8'),f.json);
  assert.deepEqual(await readdir(f.dir),[id]);
  await writeFile(path.join(f.dir,'.vtc-load-once'),id);
  assert.equal((await f.make()('startup')).loaded.id,id);
  assert.equal((await f.make()('startup')).loaded,undefined);
  assert.equal(f.opened.length,3);
  assert.equal(await readFile(editable,'utf8'), edited);
});

test('catalog alone can be imported without touching adjacent commands or losing Excel initial values', async t => {
  const f = await fixture(t); await f.prepare();
  const legacy=(await f.req('pick')).preview;
  assert.deepEqual([legacy.count,legacy.bins],[1,0]);
  await writeFile(f.settings,'invalid');
  const {preview} = await f.req('pick_protocol');
  assert.equal(preview.id,legacy.id);
  assert.equal(preview.count,1);
  assert.equal(preview.bins,0);
  const loaded = await f.req('install',preview.id);
  assert.equal(loaded.protocolId,'p');
  assert.equal(f.opened.length,0);
  const json = JSON.parse(await readFile(f.registered[0],'utf8'));
  assert.equal(json.commands[0].packet_format,'sunwise_control');
  assert.equal(json.commands[0].parameters[0].metadata.xlsx_initial_value,'0');
});
test('VTC import prevents path escapes, detects changes after preview and publishes no partial batch',async t=>{
  const f=await fixture(t);await f.prepare();
  const {id}=(await f.req('pick_commands')).preview;
  await writeFile(path.join(f.root,'commands','甲','b.bin'),'changed');
  await assert.rejects(f.req('install',id),/校验/);
  await writeFile(f.settings, (await readFile(f.settings,'utf8'))+' ');
  await assert.rejects(f.req('install',id),/变化/);
  await writeFile(f.settings,JSON.stringify({schema_version:'1.0',bins:{'../escape.bin':f.entry('a')}}));
  await assert.rejects(f.req('pick_commands'),/路径/);
  await rm(f.settings);
  await assert.rejects(f.req('pick_commands'),/bin-settings.json/);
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

test('B command workbook preserves distinct codes with equal bytes and replaces names by snapshot',async t=>{
  const f=await fixture(t), file=path.join(f.root,'发送指令集.xlsx');
  const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('sheet1');
  sheet.addRow(['序号','名称','功能ID（十进制）','功能子ID（十进制）','内容（十六进制）','发送方向','备注']);
  sheet.addRow(['00007','样例',1,2,'0001','系统管理单元','BZ3001']);
  sheet.addRow([21,{richText:[{text:'合'},{text:'并'}]},1,2,'0001','系统管理单元','BZ3002']);
  sheet.getCell('A3').numFmt='0000';
  await book.xlsx.writeFile(file);
  const store=new VtcCatalogStore();
  let selected=file;
  const run=async(action:string,id?:string):Promise<any>=>store.request(
    {actor:{kind:'ui'},modelId:'m',rootPath:f.root,sources:[{id:'source',resourceKind:'command_library',
    type:'directory',displayName:'指令',absolutePath:f.dir,modelId:'m',category:'指令'}]},
    {action,id},new AbortController().signal,async()=>selected,
    async()=>({status:'OK',openedCount:2}),async()=>{throw Error('unexpected protocol');});
  const {preview}=await run('pick_b');
  assert.equal(preview.bCount,2);
  assert.equal(preview.bWorkbook,true);
  await run('install',preview.id);
  const {items}=await run('browse',preview.id);
  assert.deepEqual(items.map((x:any)=>[x.code,x.name]),[['00007','样例'],['0021','合并']]);
  const home=path.join(f.dir,preview.id,'B令');
  for(const code of ['00007','0021'])assert.deepEqual(await readFile(path.join(home,code+'.bin')),Buffer.from([0,17,1,0,1]));
  selected=(await run('export_b',preview.id)).path;
  assert.equal((await run('pick_b')).preview.id,preview.id);
  selected=file;
  await run('pick_b');
  sheet.getCell('B2').value='改名';
  await book.xlsx.writeFile(file);
  await assert.rejects(run('install',preview.id),/变化/);
  const next=(await run('pick_b')).preview;
  await run('install',next.id);
  assert.equal((await run('browse',next.id)).items[0].name,'改名');
  assert.equal((await run('browse',preview.id)).items[0].name,'样例');
  sheet.getCell('A3').value=7;
  await book.xlsx.writeFile(file);
  await assert.rejects(run('pick_b'),/重复/);
  sheet.getCell('A3').value=30;sheet.getCell('E3').value=1;
  await book.xlsx.writeFile(file);
  await assert.rejects(run('pick_b'),/HEX/);
});
