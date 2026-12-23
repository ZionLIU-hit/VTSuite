import {test} from 'node:test';
import ExcelJS from 'exceljs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, mkdir, realpath, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {VtcCatalogStore} from '../packages/vtsuite-telecommand-ui/src/vtc-catalog-store.js';
import {bCommandCode, bDisplayIdentity, readBWorkbook} from '../packages/vtsuite-telecommand-ui/src/b-workbook.js';
import {decodeResourceId} from '../packages/vtsuite-library/src/search/resources.js';

async function fixture(t: {after(fn:()=>Promise<void>):void}, openedCount=2) {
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
      async()=>{assert.notEqual(action, 'pick_commands'); return file;},async rid=>{opened.push(rid);return {status:'OK',openedCount};},async filename=>{registered.push(filename);return 'p';});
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
  return {root,dir,file,settings,prepare,entry,opened,registered,make,req:make(),json,scope};
}

test('separate scene batches share a template without masking instances or colliding on snapshot names', async t => {
  const f=await fixture(t);
  await f.prepare();
  for (const id of ['SW_A','SW_B']) {
    const row = { ...f.entry(id),template_id:'T06' };
    const instances = [{ command_id:id, name:'示例', category:'甲', template_id:'T06', scene_slots:['S1'],
      ...(id==='SW_B' && {totalLength:340,unitId:0}) }];
    const preset_instances = {template_ids:{T06:'template'}, instances,
      scene_snapshots:{S1:{template_id:'T06',enum_profile:0,values:[id]}},enum_profiles:[[]]};
    await writeFile(f.settings,JSON.stringify({schema_version:'1.0',bins:{'甲/a.bin':row,'甲/b.bin':f.entry('SW_X')},preset_instances}));
    await f.req('install',(await f.req('pick_commands')).preview.id);
  }
  const result=await new VtcCatalogStore().request(f.scope,{action:'template_instances',templateId:'T06',commandId:'template'},
    new AbortController().signal, async()=>null, async()=>({status:'OK'}), async()=>'p') as any;
  assert.equal(result.instances.length,2);
  assert.equal(result.profiles.length,1);
  for (const item of result.instances) {
    assert.equal(result.snapshots[item.scene_slots[0]].values[0],item.command_id);
    assert.equal(item.totalLength,item.command_id==='SW_B'?340:undefined);
    assert.equal(item.unitId,item.command_id==='SW_B'?0:undefined);
  }
});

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
test('command directories accept old dynamics and absent target hints without rewriting bindings',async t=>{
  const f=await fixture(t); await f.prepare();
  const settings=JSON.parse(await readFile(f.settings,'utf8'));
  settings.bins['甲/a.bin'].target_type='dynamics';
  delete settings.bins['甲/b.bin'].target_type;
  await writeFile(f.settings,JSON.stringify(settings));
  const {id,bins}=(await f.req('pick_commands')).preview;
  assert.equal(bins,2);
  await f.req('install',id);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.dir,id,'bin-settings.json'),'utf8')),settings);
});

test('legacy VTC names expose business numbers and keep distinct resources and original names for search', async t=>{
  const f = await fixture(t,3);
  await f.prepare();
  const data = JSON.parse(await readFile(f.settings,'utf8'));
  const ids = ['SW_E732E6A09974424D827BAF0DABF118E2','SW_5D9B11439A074EE2A08AC73660835A67'];
  for (const [i, row] of Object.values<any>(data.bins).entries()) {
    row.resource_id = ids[i];
    row.main_control_binding.name = 'BZ2001转太阳定向';
  }
  data.bins['甲/c.bin'] = f.entry('LOCAL_1');
  data.bins['甲/c.bin'].main_control_binding.name = 'BZ2001转太阳定向';
  await writeFile(path.join(f.root,'commands','甲','c.bin'),'same');
  await writeFile(f.settings, JSON.stringify(data));
  const {id} = (await f.req('pick_commands')).preview;
  await f.req('install',id);
  const view = await f.make()('browse',id);
  assert.equal(view.info.bCount,0);
  assert.equal(view.items[2].code,'LOCAL_1');
  assert.equal(view.items[2].name,'BZ2001转太阳定向');
  assert.deepEqual(view.items.slice(0,2).map((r:any)=>[r.code,r.name,r.originalName,r.resourceId]),
      ids.map(id=>['BZ2001','转太阳定向','BZ2001转太阳定向',id]));
  assert.deepEqual(await readFile(path.join(f.dir,id,'bin-settings.json')),await readFile(f.settings));
});

test('name prefixes support ASCII descriptions but workbook remarks take precedence',()=>{
  for (const [raw, note, serial, code, name] of [
    ['BZ2024GNC开始发送空空数据','',undefined,'BZ2024','GNC开始发送空空数据'],
    ['BZ2121ZHYZ_采集分离位口使能','',undefined,'BZ2121','ZHYZ_采集分离位口使能'],
    ['bz2002— 转恒星定向','BZ2002','7','BZ2002','转恒星定向'],
    ['BZ2001转太阳定向','BZ3001','7','BZ3001','BZ2001转太阳定向'],
    ['BZ2001转太阳定向','备注','7','BZ2001','转太阳定向'],
    ['BZ2001','',undefined,'BZ2001','BZ2001'],
    ['BZ1234567890123名称','',undefined,undefined,'BZ1234567890123名称'],
    ['名称BZ2001','BZ3001',undefined,undefined,'名称BZ2001'],
  ] as const) {
    const display=bDisplayIdentity(raw,note,serial);
    assert.deepEqual([display.code,display.name],[code,name]);
  }
});

test('one physical master keeps old batch identities, scene snapshots and the embedded B workbook',async t=>{
  const f=await fixture(t,3);
  const home=path.join(f.dir,'主控导出');
  await mkdir(path.join(home,'器上指令'),{recursive:true});
  await mkdir(path.join(home,'前置站'));
  const hash=(value: Buffer | string)=>createHash('sha256').update(value).digest('hex');
  const first='VTC-SW-111111111111', second='VTC-SW-222222222222';
  const preset=(id:string)=>({template_ids:{T06:'template'},enum_profiles:[[]],
    instances:[{command_id:id,name:'示例',category:'器上指令',template_id:'T06',scene_slots:['S1']}],
    scene_snapshots:{S1:{template_id:'T06',enum_profile:0,values:[id]}}});
  const b=f.entry('SW_XLSX_MENU_0001'), bytes=Buffer.from([0,17,1,0,1]);
  b.main_control_binding.sha256=hash(bytes);
  const settings=JSON.stringify({schema_version:'1.0',bins:{
    '器上指令/a.bin':{...f.entry('SW_A'),template_id:'T06'},
    '器上指令/b.bin':{...f.entry('SW_B'),template_id:'T06'},
    '前置站/c.bin':b,
  },preset_batches:{[first]:preset('SW_A'),[second]:preset('SW_B')}});
  const origins={'command_catalog.json':first,'器上指令/a.bin':first,'器上指令/b.bin':second,'前置站/c.bin':first};
  await writeFile(path.join(home,'command_catalog.json'),f.json);
  await writeFile(path.join(home,'bin-settings.json'),settings);
  await f.prepare();
  const legacyIndexes={[first]:hash(await readFile(f.settings))};
  await writeFile(path.join(home,'.vtc-master.json'),JSON.stringify({
    schemaVersion:1,origins,legacyIndexes,settingsSha256:hash(settings),catalogSha256:hash(f.json)}));
  await writeFile(path.join(home,'器上指令/a.bin'),'same');
  await writeFile(path.join(home,'器上指令/b.bin'),'same');
  await writeFile(path.join(home,'前置站/c.bin'),bytes);
  const store=new VtcCatalogStore();
  const run=(action:string,args:Record<string,unknown>={})=>store.request(f.scope,{action,id:'主控导出',...args},
    new AbortController().signal,async()=>workbook, async rid=>{
      assert.deepEqual(decodeResourceId(rid),['source','主控导出']);
      return {status:'OK',openedCount:3};
    }, async()=>{throw Error('unexpected protocol');},async rid=>{
      assert.deepEqual(decodeResourceId(rid),['source','主控导出']);
      return {status:'OK',revision:'1',items:[],nextOffset:null};
    });
  let workbook='';
  const list=await run('list');
  assert.deepEqual(list.ids,['主控导出']);
  assert.deepEqual(list.workbooks,[]);
  const files=await run('browse');
  assert.equal(files.info.bCount,1);
  assert.deepEqual(files.items.map((item:any)=>item.group),['器上指令','器上指令','前置站']);
  assert.equal((await run('browse',{view:'protocol'})).items[0].code,'SW_A');
  assert.equal((await run('browse',{code:'SW_A'})).fields[0].name,'温度');
  const presets=await run('template_instances',{templateId:'T06',commandId:'template'});
  assert.equal(presets.instances.length,2);
  for (const item of presets.instances) {
    const key=item.command_id==='SW_A'?'器上指令/a.bin':'器上指令/b.bin';
    assert.deepEqual(decodeResourceId(item.resourceId),['source',origins[key]+'/'+key]);
    assert.equal(presets.snapshots[item.scene_slots[0]].values[0],item.command_id);
  }
  const {preview}=await run('pick_commands',{path:home});
  assert.equal((await run('install',{id:preview.id})).loaded.id,'主控导出');
  const old=await run('pick_commands',{path:path.dirname(f.settings)});
  await assert.rejects(run('install',{id:old.preview.id}),/已合并/);
  const copy=path.join(f.root,'外部主控');
  await cp(home,copy,{recursive:true});
  const duplicate=await run('pick_commands',{path:copy});
  assert.equal((await run('install',{id:duplicate.preview.id})).loaded.id,'主控导出');
  assert.deepEqual(await readdir(f.dir),['主控导出']);
  await writeFile(path.join(f.dir,'.vtc-load-once'),second);
  assert.equal((await run('startup')).loaded.id,'主控导出');
  assert.equal((await run('startup')).loaded,undefined);
  await writeFile(path.join(f.dir,'.vtc-load-once'),first);
  assert.equal((await f.req('startup')).protocolId,'p');
  assert.deepEqual(f.registered,[path.join(home,'protocol.json')]);
  workbook=(await run('export_b')).path;
  const picked=await run('pick_b',{chooseLocation:true});
  assert.equal(picked.preview.bCount,1);
  await assert.rejects(run('b_destination',{id:picked.preview.id,path:path.join(home,'器上指令')}),/主控导出/);
  await writeFile(path.join(home,'bin-settings.json'),settings+' ');
  await assert.rejects(run('load_bins'),/安装清单/);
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

test('B command workbook preserves distinct codes with equal bytes and replaces names in the same folder',async t=>{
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
  assert.deepEqual(items.map((x:any)=>[x.code,x.serial,x.name]),[['BZ3001','00007','样例'],['BZ3002','0021','合并']]);
  const home=path.join(f.dir,preview.id,'B令');
  for(const code of ['00007','0021'])assert.deepEqual(await readFile(path.join(home,code+'.bin')),Buffer.from([0,17,1,0,1]));
  selected=(await run('export_b',preview.id)).path;
  assert.equal((await run('pick_b')).preview.id,preview.id);
  selected=file;
  await run('pick_b');
  sheet.getCell('B2').value='改名';
  sheet.getCell('G2').value='BZ3002';
  await book.xlsx.writeFile(file);
  await assert.rejects(run('install',preview.id),/变化/);
  const next=(await run('pick_b')).preview;
  const updated = await run('install',next.id);
  assert.equal(updated.loaded.id,preview.id);
  assert.deepEqual((await run('list')).workbooks,[preview.id]);
  const changed = (await run('browse',updated.loaded.id)).items;
  assert.equal(changed[0].name,'改名');
  assert.deepEqual(changed.map((x:any)=>x.code), ['BZ3002','BZ3002']);
  assert.notEqual(changed[0].resourceId,changed[1].resourceId);
  assert.equal((await run('browse',preview.id)).items[0].name,'改名');
  sheet.getCell('A3').value=7;
  await book.xlsx.writeFile(file);
  await assert.rejects(run('pick_b'),/重复/);
  sheet.getCell('A3').value=30;sheet.getCell('E3').value=1;
  await book.xlsx.writeFile(file);
  await assert.rejects(run('pick_b'),/HEX/);
});

test('B workbook uses the business number in remarks without changing the numeric key', () => {
  for (const [note, expected] of [
    ['BZ3027','BZ3027'], [' sz51223 ','SZ51223'], ['MZ0042 测试','MZ0042'], ['测试（备份） PZ012','PZ012'],
    ['BZ1001 BZ1002','0527'], ['备注 7','0527'], ['ABC123','0527'], ['BZ123A','0527'], ['','0527'],
  ]) assert.equal(bCommandCode(note,'0527'),expected);
});

async function bExportFixture(t: {after(fn:()=>Promise<void>):void}, names?:string[]) {
  const f = await fixture(t,3);
  await mkdir(path.join(f.root,'commands','甲'),{recursive:true});
  const bytes = Buffer.from('001101AABB','hex');
  const originalHash = createHash('sha256').update(bytes).digest('hex');
  const bins: Record<string, unknown> = {};
  for (const id of ['0001','0002','0003']) {
    const key = '甲/' + id + '.bin';
    const entry = f.entry('SW_XLSX_MENU_' + id);
    Object.assign(entry.main_control_binding, { name: names?.[Number(id)-1] ?? '原始' + id, sha256: originalHash, description: '备注 ' + id });
    bins[key] = entry;
    await writeFile(path.join(f.root,'commands',key), bytes);
  }
  const settings = JSON.stringify({schema_version:'1.0',bins});
  await writeFile(f.settings, settings);
  const {id} = (await f.req('pick_commands')).preview;
  await f.req('install',id);
  const store = new VtcCatalogStore();
  const run = async (page:(folderId:string,offset:number)=>Promise<Record<string,unknown>>):Promise<any> =>
    store.request(f.scope, {action:'export_b',id}, new AbortController().signal, async()=>null,
      async()=>{throw Error('unexpected open');}, async()=>{throw Error('unexpected register');}, page);
  const edit = { relativePath:'甲/0001.bin', originalHash, name:'新名称', node:'VXWORKC', hex:'00 07 af',
    defaultInterfaceId:'local-only' };
  return { f, id, run, edit, settings, bytes, home:path.join(f.dir,id) };
}

test('B export overlays saved edits by batch and path, without changing the imported files or exporting local routes',async t=>{
  const { f, id, run, edit, settings, bytes, home } = await bExportFixture(t);
  const offsets:number[]=[];
  const result = await run(async(folder,offset)=>{
    assert.deepEqual(decodeResourceId(folder), ['source',id]);
    offsets.push(offset);
    const changes = offset ? {...edit,relativePath:'甲/0003.bin',name:'第二页',node:'VXWORKB',hex:'0C'} : edit;
    return {status:'OK',items:[changes],revision:'one',nextOffset:offset ? null : 1};
  });
  assert.deepEqual(offsets,[0,1]);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(result.path);
  const sheet = book.worksheets[0];
  assert.equal(sheet.columnCount,7);
  assert.deepEqual(sheet.getSheetValues().slice(2).map(row=>Object.values(row ?? {})),[
    ['0001','新名称',1,1,'0007AF','高通模拟器','备注 0001'],
    ['0002','原始0002',1,1,'AABB','前置站VX','备注 0002'],
    ['0003','第二页',1,1,'0C','综1模拟器','备注 0003'],
  ]);
  const reimport=await readBWorkbook(await readFile(result.path),new AbortController().signal);
  assert.deepEqual([...reimport.payloads.values()].map(bin=>bin.toString('hex')),['0011010007af','001101aabb','0011010c']);
  assert.equal(await readFile(path.join(home,'bin-settings.json'),'utf8'),settings);
  assert.deepEqual(await readFile(path.join(home,edit.relativePath)),bytes);
  assert.equal((await f.req('browse',id)).items[0].name,'原始0001');
});

test('B export retains name-based codes across edits and reimport, without altering source names',async t=>{
  const {run,edit}=await bExportFixture(t,['bz2001—转太阳定向','BZ2002转恒星定向','BZ2024GNC测试']);
  const result=await run(async()=>({status:'OK',items:[
    {...edit,name:'新名称'}, {...edit,relativePath:'甲/0003.bin',name:'2号目标'},
  ],revision:'one',nextOffset:null}));
  const restored=await readBWorkbook(await readFile(result.path),new AbortController().signal);
  const rows=Object.values<any>(JSON.parse(restored.settings.toString()).bins).map(row=>row.main_control_binding);
  assert.deepEqual(rows.map(r=>r.name),['bz2001—新名称','BZ2002转恒星定向','BZ2024 2号目标']);
  assert.deepEqual(rows.map(r=>bDisplayIdentity(r.name,r.description,r.b_number).code),['BZ2001','BZ2002','BZ2024']);
});

test('B export rejects conflicting edit snapshots, invalid rows and tampered originals before publishing',async t=>{
  const { f, id, run, edit, home } = await bExportFixture(t);
  const page = {status:'OK',items:[edit],revision:'first',nextOffset:null};
  await assert.rejects(run(async(_,offset)=>offset ? {...page,revision:'changed'} : {...page,nextOffset:1}),/指令库已变化/);
  await assert.rejects(run(async()=>({...page,nextOffset:0})),/分页/);
  await assert.rejects(run(async()=>({...page,status:'FAILED'})),/无法读取/);
  await assert.rejects(run(async()=>({...page,items:[edit,edit]})),/不匹配/);
  for (const patch of [{relativePath:'../other.bin'},{originalHash:'0'.repeat(64)},{hex:'00A'},{name:''},{node:'other'}])
    await assert.rejects(run(async()=>({...page,items:[{...edit,...patch}]})),/不匹配|无效/);
  await writeFile(path.join(home,edit.relativePath),Buffer.from('00110155','hex'));
  await assert.rejects(run(async()=>page),/校验/);
  assert.deepEqual(await readdir(f.dir),[id]);
});
