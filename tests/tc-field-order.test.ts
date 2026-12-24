import assert from 'node:assert/strict';
import test from 'node:test';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { fieldOrder, payloadRows } from '../packages/vtsuite-telecommand-ui/src/field-order.js';

const field = (name:string) => ({name, input_type:'uint08', byte_order:'big'});
function fixture(parameters:Record<string,any>[], controls=false) {
  const commands = ['a','b'].map((command_id,i) => ({
    command_id, name:'指令'+command_id, metadata:controls ? {sunwise_control:{node:'VXWORK'}} : {},
    parameters:parameters.map((f,j) => controls && f.input_mode !== 'fixed'
      ? {...f, metadata:{xlsx_initial_value:String(10*i+j+1)}} : f),
  }));
  const library = {subscribe:()=>()=>{}, getSnapshot:()=>({selectedId:'model'})};
  const controller = new TelecommandController(library as any, async () => ({status:'OK',version:'v2'}));
  controller.patch({protocol:{status:'OK',resourceId:'r',version:'v1'},
    protocolDraft:createProtocolDraft({resourceId:'r',version:'v1',commands}), commandId:'a',
    page:'edit', mode:'protocol', definition:commands[0], fieldCount:parameters.length,
    fieldMatchedCount:parameters.length, nextFieldOffset:parameters.length>200 ? 200 : undefined,
    fields:commands[0].parameters.slice(0,200).map((field,index)=>({index, fieldId:'f'+index, field})),
    fieldIdsByCommand:{a:parameters.map((_,i)=>'f'+i)}, preview:{status:'OK'},
  });
  return controller;
}
const names = (c:TelecommandController) => c.snapshotForExport().commands[0].parameters.map((f:Record<string,any>)=>f.name);

test('before/after insertion is stable, rotates edited values and identities through added and removed slots', async t=>{
  const fixed = {...field('B'), input_mode:'fixed',fixed_value:5,metadata:{source:'legacy'}};
  const c=fixture([field('A'),fixed,field('C'),field('D')]);
  t.after(()=>c.dispose());
  const before=c.getSnapshot();
  assert.equal(c.moveField('f0','f0','after'),false);
  assert.equal(c.moveField('f0','f1','before'),false);
  assert.equal(c.moveField('f1','f0','after'),false);
  assert.equal(c.getSnapshot(),before);
  c.editField(1,{name:'B1',remark:'changed'});
  c.removeField(2);
  c.patch({added:[field('E')],addedFieldIds:['extra']});
  assert.ok(c.moveField('f1','extra','after'));
  assert.deepEqual(names(c),['A','D','E','B1']);
  assert.deepEqual(c.snapshotForExport().commands[0].parameters[1],field('D'));
  assert.deepEqual(c.getSnapshot().added,[{...fixed,name:'B1',remark:'changed'}]);
  assert.equal(c.getSnapshot().highlightedField,4);
  assert.ok(c.getSnapshot().previewStale);
  assert.ok(c.moveField('extra','f0','before'));
  assert.deepEqual(names(c),['E','A','D','B1']);
  assert.deepEqual(payloadRows(c.getSnapshot()).map(r=>r.fieldId),['extra','f0','f3','f1']);
  assert.equal(c.getSnapshot().highlightedField,0);
  assert.ok(await c.saveProtocol());
  assert.deepEqual(c.getSnapshot().fieldIdsByCommand.a,['extra','f0','f3','f1']);
  await c.selectCommand('b',true,'edit');
  await c.selectCommand('a',true,'edit');
  assert.deepEqual(names(c),['E','A','D','B1']);
  assert.equal(c.getSnapshot().fields[3].field.remark,'changed');
  assert.equal(c.getSnapshot().fieldOrigins,undefined);
});

test('packet roles, shared prefix/suffix and fixed templates stay locked and cannot be crossed',async t=>{
  const fixed = {...field('lock'),input_mode:'fixed', metadata:{shared_packet_field:true,packet_position:'suffix'}};
  const c=fixture([field('A'),field('B'),fixed,field('C'),{...field('H'),packet_role:'packet_checksum'},field('D')]);
  t.after(()=>c.dispose());
  assert.equal(c.moveField('f2','f0','before'),false);
  assert.equal(c.moveField('f0','f3','after'),false);
  assert.equal(c.moveField('f3','f5','after'),false);
  assert.equal(c.moveField('f0','f4','after'),false);
  for (const patch of [{fieldQuery:'a'}, {busy:'保存'}, {modal:{kind:'field-editor'}},
    {commandPatch:{metadata:{sunwise_payload_size:100}}},{commandPatch:{metadata:{scene_template:true}}},
    {commandPatch:{generator_type:'memory_write'}},{commandPatch:{metadata:{parameter_injection:true}}}]) {
    c.patch({fieldQuery:'',busy:'',modal:null,commandPatch:{},...patch});
    assert.equal(c.moveField('f0','f1','after'),false);
  }
  assert.equal(c.getSnapshot().dirty,false);
});

test('loading a second page enables cross-page moves without overwriting unloaded tail fields',async t=>{
  const c=fixture(Array.from({length:405},(_,i)=>({...field('p'+i),...(i===201?{max:42}:{})})));
  t.after(()=>c.dispose());
  c.patch({added:[field('extra')],addedFieldIds:['extra']});
  assert.equal(c.moveField('f198','extra','after'),false);
  assert.equal(c.moveField('f198','f201','after'),false);
  await c.loadFields();
  c.editField(201,{unit:'V'});
  assert.ok(c.moveField('f201','f198','before'));
  assert.deepEqual(names(c).slice(198,203),['p201','p198','p199','p200','p202']);
  assert.deepEqual(c.snapshotForExport().commands[0].parameters[201],field('p200'));
  assert.equal(c.getSnapshot().nextFieldOffset,400);
  await c.loadFields();
  assert.ok(c.moveField('extra','f403','before'));
  assert.deepEqual(names(c).slice(-4),['p402','extra','p403','p404']);
  assert.equal(c.getSnapshot().fields[198].fieldId,'f201');
  assert.equal(fieldOrder(c.getSnapshot(),payloadRows(c.getSnapshot())).size,406);
});

test('shared presets preserve independent initial values by source field, including fixed values and repeated moves',async t=>{
  const c=fixture([field('A'),field('B'),{...field('C'),input_mode:'fixed',fixed_value:3}],true);
  t.after(()=>c.dispose());
  c.editField(1,{metadata:{xlsx_initial_value:'22'}});
  assert.ok(c.moveField('f2','f0','before'));
  assert.ok(c.moveField('f1','f2','before'));
  assert.equal(c.getSnapshot().syncPresetFields,true);
  const shared=c.snapshotForExport().commands;
  const values=(i:number)=>shared[i].parameters.map((f:any)=>[f.name,f.metadata?.xlsx_initial_value??f.fixed_value]);
  assert.deepEqual(values(0),[['B','22'],['C',3],['A','1']]);
  assert.deepEqual(values(1),[['B','12'],['C',3],['A','11']]);
  c.patch({syncPresetFields:false});
  assert.equal(c.snapshotForExport().commands[1].parameters[0].name,'A');
});

test('saving a reordered definition preserves recent inputs by field name and nested type-specific settings',async t=>{
  const rich={...field('A'),input_options:[{value:1,label:'启动'}],metadata:{owner:'qa'}};
  const c=fixture([rich,field('B'),field('C')]);
  t.after(()=>c.dispose());
  const identity={input_type:'uint08',input_mode:'parameter',data_type:''};
  c.patch({valuesByCommand:{a:{A:'1',B:'2',C:'3'}},valueBindingsByCommand:{a:{A:identity,B:identity,C:identity}}});
  assert.ok(c.moveField('f0','f2','after'));
  assert.ok(await c.saveProtocol());
  assert.deepEqual(c.getSnapshot().values,{B:'2',C:'3',A:'1'});
  assert.deepEqual(c.getSnapshot().definition?.parameters,[field('B'),field('C'),rich]);
  assert.deepEqual(c.getSnapshot().fieldIdsByCommand.a,['f1','f2','f0']);
});
