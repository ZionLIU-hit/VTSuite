import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft, type CommandDefinition } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { protocolStructures } from '../packages/vtsuite-telecommand-ui/src/protocol-structures.js';
import { SceneTemplateFields } from '../packages/vtsuite-telecommand-ui/src/scene-template-fields.js';
import { sceneFieldIndices } from '../packages/vtsuite-telecommand-ui/src/scene-template.js';

function scene(id:string, slots:number[], extended=false): CommandDefinition {
  const parameters: Record<string,any>[] = [];
  let seen = false;
  for (const [slot,number] of slots.entries()) {
    if (!number) {
      if (slot && !slots[slot - 1]) continue;
      let end = slot + 1;
      while (end < slots.length && !slots[end]) ++end;
      parameters.push({input_mode:'fixed',input_type:'原码',byte_order:'big',type:'raw',fixed_value:'00'.repeat(276 * (end - slot)),
        name:'保留字节 '+(slot * 276)+'–'+(end * 276 - 1)});
      continue;
    }
    for(let i=0; i<38; ++i) {
      const byte = slot * 276 + (i < 7 ? i*4 : 28+(i-7)*8);
      const options = [{value:1,label:'坐标A'}, {value:2,label:'坐标B'}];
      if(extended) options.unshift({value:0,label:'不更新'});
      const name = ['场景编号','参数1','注入四元数坐标系选择','注入角速度坐标系选择'][i] ?? ('参数'+i);
      parameters.push({name:name+(seen ? '（字节 '+byte+'）' : ''),input_mode:'parameter',
        input_type:i<7?'sint32':'float64', output_type:i<7?'sint32Inv':'float64Inv', byte_order:'little',
        metadata:{xlsx_initial_value:i===0?String(number):'1'}, unit:'无',remark:'',
        input_options:i===2||i===3?options:[]});
    }
    seen=true;
  }
  return {command_id:id,name:'场景'+id,category:'动力学',packet_format:'sunwise_control',generator_type:'normal',target_type:'standard',
    metadata:{sunwise_control:{node:'VXWORK',function_id:221,interface_id:91,unit_id:slots.length,split_994:true}}, parameters};
}
function setup() {
  const controller = new TelecommandController({ subscribe:()=>()=>{},getSnapshot:()=>({selectedId:'m'}) } as any,
    (async () => {throw Error('unexpected transport');}) as any);
  const commands = [scene('A',[1]),scene('B',[1,2,3,4,7,0,0],true),scene('C',[0,0,0,0,0,1,2,3])];
  const protocolDraft=createProtocolDraft({resourceId:'r',version:'v',commands});
  controller.patch({protocolDraft,protocol:{status:'OK',resourceId:'r',version:'v'}});
  return {controller,commands};
}
test('scene template combines slot counts and only the supported coordinate enum extension',()=>{
  const rows=[scene('A',[1]),scene('B',[1,2,3,4,7,0,0],true),scene('C',[0,0,0,0,0,1,2,3])];
  const bad=scene('bad',[1],true);bad.parameters[2].input_options[0].label='其他';
  const reserved=scene('fixed',[1,0]);reserved.parameters[38].fixed_value='FF'.repeat(276);
  const other=scene('unrelated',[1]);other.metadata.sunwise_control.interface_id++;
  const groups=protocolStructures([...rows,bad,reserved,other]);
  assert.equal(groups.length,4);assert.equal(groups[0].name,'动力学场景注入');
  assert.deepEqual(groups[0].members,rows);
});
test('reserved slots are displayed in place but are absent from the 38 template rows',async()=>{
  const {controller}=setup();
  try {
    controller.openPreset('C');
    const html=renderToStaticMarkup(React.createElement(SceneTemplateFields,{controller,state:controller.getSnapshot()}));
    assert.equal((html.match(/data-field-index=/g)??[]).length,38);
    assert.equal((html.match(/ · 预留/g)??[]).length,5);
    assert.match(html,/位置 6 · 场景 1/);assert.doesNotMatch(html,/（字节/);
    assert.doesNotMatch(html,/不更新/);
    controller.openPreset('B');
    assert.match(renderToStaticMarkup(React.createElement(SceneTemplateFields,{controller,state:controller.getSnapshot()})),/不更新/);
  }finally{await controller.dispose();}
});
test('template documentation follows logical fields across slots, leaving defaults, reserved bytes and enum profiles private',async()=>{
  const {controller,commands}=setup();
  try {
    controller.openPreset('C');controller.patch({page:'edit'});
    const [first,second] = sceneFieldIndices(commands[2].parameters);
    controller.editField(second[2],{metadata:{xlsx_initial_value:'2'}});
    const one=controller.snapshotForExport();
    assert.deepEqual([...one.changed],['C']);
    controller.editField(first[2],{unit:'角度',remark:'参考'});
    controller.patch({syncPresetFields:true});
    const all=controller.snapshotForExport();
    assert.deepEqual([...all.changed].sort(),['A','B','C']);
    const expected=structuredClone(commands);
    expected[2].parameters[second[2]].metadata.xlsx_initial_value='2';
    for(const command of expected)for(const indices of sceneFieldIndices(command.parameters)){
      Object.assign(command.parameters[indices[2]],{unit:'角度',remark:'参考'});
    }
    assert.deepEqual(all.commands,expected);
    assert.equal(protocolStructures(all.commands).length,1);
    assert.deepEqual(controller.getSnapshot().protocolDraft!.commands,commands);
  }finally{await controller.dispose();}
});

test('ordinary shared templates preserve all three initial-value storage forms',async()=>{
  const {controller}=setup();
  try {
    const commands = [{metadata:{xlsx_initial_value:'7'}},{default_value:0},{output_value:9}]
      .map((value,i)=>({command_id:'P'+i,name:'预设'+i,category:'测试',
        metadata:{sunwise_control:{node:'VXWORK'}},parameters:[{name:'v',input_type:'float64',unit:'s',...value}]}));
    assert.equal(protocolStructures(commands).length,1);
    controller.patch({protocolDraft:createProtocolDraft({resourceId:'r',version:'v',commands})});
    controller.openPreset('P0'); controller.patch({page:'edit'});
    controller.editField(0,{unit:'ms',metadata:{xlsx_initial_value:'99'}});
    controller.patch({syncPresetFields:true});
    const changed=controller.snapshotForExport();
    for(const i of [1,2]) assert.deepEqual(changed.commands[i].parameters[0],{...commands[i].parameters[0],unit:'ms'});
    assert.equal(protocolStructures(changed.commands).length,1);
  }finally{await controller.dispose();}
});
