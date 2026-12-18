import test from 'node:test';
import assert from 'node:assert/strict';
import { checkInstanceBin, instanceParameters, sameControl, instanceScene } from '../packages/vtsuite-telecommand-ui/src/catalog-instances.js';
import { presetCommands, protocolStructures } from '../packages/vtsuite-telecommand-ui/src/protocol-structures.js';
import type { Composition } from '../packages/vtsuite-telecommand-ui/src/composition.js';

const control = {node:'VXWORK', function_id:221, interface_id:91, unit_id:1, split_994:true};
const instance = {command_id:'id1', name:'实例', category:'甲/乙', hash:'abc', resourceId:'batch/path',
  values:[{xlsx_initial_value:'5'}, {}], control};
const template = { command_id:'tmpl', name:'协议', metadata:{vtsuite_template_id:'T01',sunwise_control:control},
  parameters:[{name:'值',input_mode:'parameter',metadata:{xlsx_initial_value:'3'}}, {name:'保留',input_mode:'fixed'}] };

test('standalone protocol templates do not become command library entries', () => {
  const definitions = [template, {...template,command_id:'other'}];
  assert.equal(protocolStructures(definitions).length,2);
  assert.deepEqual(presetCommands(definitions),[]);
  assert.deepEqual(instanceParameters(template,instance),{值:'5'});
  assert.equal(template.parameters[0].metadata?.xlsx_initial_value,'3');
  assert.throws(()=>instanceParameters(template,{...instance,values:[]}));
});

test('identical payloads cannot substitute different catalog IDs, folders, edited bytes or controls', () => {
  const metadata = {sourceCommandId:'id1',category:'甲/乙',commandName:'实例',vtcControl:control};
  const result = {resourceId:'batch/path',payloadHash:'abc',metadata};
  checkInstanceBin(instance,result);
  for (const change of [{sourceCommandId:'other'}, {category:'丙'}, {commandName:'其他'}, {editRevision:'1'},
      {vtcControl:{...control,node:'VXWORKBB'}},{vtcControl:{...control,interface_id:92}},
      {vtcControl:{...control,unit_id:2}}, {vtcControl:{...control,split_994:false}}])
    assert.throws(()=>checkInstanceBin(instance,{...result,metadata:{...metadata,...change}}));
  assert.throws(()=>checkInstanceBin(instance,{...result,resourceId:'other/path'}));
  assert.throws(()=>checkInstanceBin(instance,{...result,payloadHash:'xyz'}));
  assert.ok(sameControl(control,{...control,unit_id:4},4));
});

test('scene slots keep positions and repetitions without mixing coordinate profiles', () => {
  const options = [{label:'保留',value:'0'},{label:'更新',value:'1'}];
  const fields = Array.from({length:38},(_,i)=>({name:String(i),type:i<7?'sint32':'float64',unit:'',remark:'',
    options:i===2||i===3?options:[]}));
  const parsed = {fields, initial:[],rawFields:[],signature:'x',templateKey:'k'} as Composition;
  const a = {...instance,scene_slots:['S01',null,'S01']};
  const b = {...instance,command_id:'id2',scene_slots:['S02']};
  const values = fields.map(()=>({xlsx_initial_value:'1'}));
  const catalog = {instances:[a,b],snapshots:{S01:{enum_profile:1,values},S02:{enum_profile:0,values}},
    profiles:[options,options.slice(1)].map(input_options=>[{input_options},{input_options}])};
  const selected = instanceScene(parsed,catalog,a);
  assert.equal(selected.fields[2].options.length,1);
  assert.deepEqual(selected.initial.map(s=>s.kind),['参数','预留','参数']);
  assert.equal(selected.presets.length,1);
  assert.equal(selected.presets[0].sources?.length,2);
  assert.throws(()=>instanceScene(parsed,{...catalog,instances:[{...a,scene_slots:['S01','S02']}]},a));
});
