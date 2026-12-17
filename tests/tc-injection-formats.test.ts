import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { injectionFormats } from '../packages/vtsuite-telecommand-ui/src/injection-format-store.js';
import { applyInjectionFormat, extractFormat, formatForTarget } from '../packages/vtsuite-telecommand-ui/src/injection-format.js';
import { vtcPacketDefaults } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';

const tw2={command_id:'A',name:'sample',packet_format:'tw2',
  format:{packet_id:'1234',packet_control:'A0 01',packet_type:'12',checksum_bytes:1,interface_id:'private'},
  parameters:[{name:'sampleField',input_mode:'fixed',fixed_value:5}],metadata:{default_interface_id:'private'}};
const schema=['packet_version','packet_type','secondary_header_flag','primary_apid','sequence_flags','sequence_count',
  'packet_data_length','pus_version','pus_flags','service_type','service_subtype','packet_counter','spare',
  'secondary_apid','source_address','destination_address','packet_checksum'].map(name=>({name,packet_role:name}));
const zlq={command_id:'B',name:'test',packet_format:'zlq',format:{fill_byte:'00'},metadata:{pad_payload_to_even:true},
  command_packet_template:{compiled_format:{fill_byte:'AA'}},parameters:[...vtcPacketDefaults(schema,'normal'),
  {name:'fixed',input_mode:'fixed',metadata:{shared_packet_field:true,packet_position:'prefix'},fixed_value:15},
  {name:'business',input_mode:'parameter'}]};

test('formats retain only the wire settings and shared constants, never routes, generator or payload',()=>{
  const a=extractFormat(tw2);
  assert.doesNotMatch(JSON.stringify(a),/sample|private|interface/);
  const b=extractFormat(zlq);
  assert.equal(b.format.fill_byte,'AA');
  assert.equal(b.parameters.length,18);
  assert.equal(b.parameters.at(-1)?.name,'fixed');
  assert.equal(b.metadata.pad_payload_to_even,true);
  assert.deepEqual(extractFormat(b),b);
  const applied=formatForTarget(tw2,b);
  assert.equal(applied.metadata.default_interface_id,'private');
  assert.deepEqual(applied.parameters.at(-1),tw2.parameters[0]);
  assert.throws(()=>extractFormat({...tw2,metadata:{sunwise_control:{}}}),/主控/);
  assert.throws(()=>formatForTarget({...tw2,metadata:{sunwise_control:{}}},b),/主控/);
  assert.throws(()=>formatForTarget({...tw2,metadata:{parameter_injection:true}},a),/仅支持/);
  assert.throws(()=>extractFormat({...zlq,parameters:[]}),/缺失/);
  assert.throws(()=>extractFormat({...tw2,format:{packet_id:'01'}}),/TW2/);
});

test('draft application keeps edits, field ids, compiled settings, existing lookup dictionaries and target interface',async()=>{
  const lib={getSnapshot:()=>({selectedId:'model'}),subscribe:()=>()=>{}};
  const controller=new TelecommandController(lib as any,async()=>{throw Error('unexpected host call');});
  try {
    const command={...tw2,command_packet_template:{compiled_format:tw2.format}};
    const protocolDraft=createProtocolDraft({resourceId:'lib',version:'v',commands:[command]});
    controller.patch({protocolDraft,definition:command,commandId:'A',protocol:{status:'OK',resourceId:'lib'},
      fieldCount:1,fieldIdsByCommand:{A:['id1']},edits:{0:{name:'edited'}},added:[{name:'extra'}],addedFieldIds:['id2'],
      commandPatch:{metadata:{default_interface_id:'changed'}},modal:{kind:'injection-formats'}});
    const snapshot=controller.getSnapshot();
    applyInjectionFormat(controller,extractFormat(zlq),snapshot);
    const edited=controller.getSnapshot();
    assert.equal(edited.page,'edit');assert.ok(edited.dirty);assert.ok(edited.previewStale);
    assert.equal(edited.modal,null);
    assert.deepEqual(edited.fieldIdsByCommand.A.slice(-2),['id1','id2']);
    const result=controller.snapshotForExport().commands[0];
    assert.equal(result.metadata.default_interface_id,'changed');
    assert.deepEqual(result.parameters.slice(-2).map((f:any)=>f.name),['edited','extra']);
    assert.equal(result.command_packet_template.compiled_format.fill_byte,'AA');
    assert.throws(()=>applyInjectionFormat(controller,extractFormat(tw2),snapshot),/变化/);
    const field=result.parameters.find((f:any)=>f.packet_role==='service_type');
    field.metadata={header_options_configured:true};field.input_options=[{label:'keep',value:23}];
    const reused=formatForTarget(result,extractFormat(zlq));
    assert.deepEqual(reused.parameters.find(f=>f.packet_role==='service_type')?.input_options,field.input_options);
  } finally {await controller.dispose();}
});

test('format storage isolates models and libraries, rejects stale and duplicate writes and supports rename and deletion',async t=>{
  const rootPath=await mkdtemp(path.join(tmpdir(),'format-test-'));
  t.after(()=>rm(rootPath,{force:true,recursive:true}));
  const request=(args:Record<string,unknown>,lib='a',modelId='M')=>injectionFormats({
    modelId,rootPath,actor:{kind:'ui'},sources:[{id:'p',type:'directory',modelId,absolutePath:rootPath,displayName:'demo',category:'协议'}]},
    {resourceId:resourceId('p',lib+'.json'),...args},new AbortController().signal);
  const newFormat={name:'test',layout:extractFormat(zlq)};
  const update={action:'save',revision:'',formats:[newFormat]};
  const first=await request(update);
  assert.deepEqual((await request({action:'list'})).formats,first.formats);
  assert.equal((await request({action:'list'},'b')).formats.length,0);
  assert.equal((await request({action:'list'},'a','another')).formats.length,0);
  await assert.rejects(request(update),/更新/);
  await assert.rejects(request({...update,formats:[newFormat,newFormat]}),/已存在/);
  await assert.rejects(request({...update,resourceId:resourceId('other','a.json')}),/不属于/);
  const next=await request({...update,revision:first.revision,formats:[{...newFormat,name:'second'}]});
  assert.equal(next.formats[0].name,'second');
  await request({...update,revision:next.revision,formats:[]});
  assert.deepEqual((await request({action:'list'})).formats,[]);
});

test('legacy control layouts remain readable but no longer overwrite a command or its fragmentation',()=>{
  const c={node:'VXWORK',function_id:2,interface_id:3,unit_id:4,split_994:true};
  const legacy={format:{},parameters:[],packet_format:'sunwise_control',metadata:{sunwise_control:c}};
  assert.deepEqual(extractFormat(legacy),legacy);
  const original={...tw2,...legacy,metadata:{...legacy.metadata,default_interface_id:'private',sunwise_payload_size:23}};
  assert.throws(()=>extractFormat(original),/保留/);
  assert.throws(()=>formatForTarget(original,legacy),/保存指令/);
  assert.throws(()=>extractFormat({...legacy,metadata:{sunwise_control:{...c,unit_id:256}}}),/无效/);
});

test('free layout retains payload and user defined framing fields, without implicit checksums',()=>{
  const custom=extractFormat({packet_format:'custom',format:{fixed_length:true,fixed_length_bytes:6,fill_byte:'AA'},
    parameters:[{name:'prefix',input_mode:'fixed',fixed_value:2,metadata:{shared_packet_field:true}}]});
  assert.deepEqual(extractFormat(custom),custom);
  const result=formatForTarget(zlq,custom);
  assert.equal(result.format.include_header,false);
  assert.equal(result.format.checksum_bytes,0);
  assert.equal(result.format.fixed_length_bytes,6);
  assert.deepEqual(result.parameters.map(f=>f.name),['prefix','business']);
  assert.throws(()=>formatForTarget({...zlq,generator_type:'memory_dump'},custom),/内存/);
});
