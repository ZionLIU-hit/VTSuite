import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { createComposition } from '../packages/vtsuite-telecommand-ui/src/composition-editor.js';
import { compositionPresets, compositionValues, filterCompositionSources, parseComposition, type CompositionSlot } from '../packages/vtsuite-telecommand-ui/src/composition.js';

const blank: CompositionSlot = { kind: '预留', values: [], name: '预留' };
function command(id = 'regular', extended = false) {
  const parameters: Record<string, any>[] = [];
  const names = ['场景编号', '轨道坐标系', '注入四元数坐标系选择', '注入角速度坐标系选择'];
  for (let j = 0; j < 38; j++) {
    const input_type = j < 7 ? 'sint32' : 'float64';
    const options = [{label:'A', value:1}, {label:'B', value:2}];
    if (extended) options.unshift({label:'不更新', value:0});
    parameters.push({ name:names[j] ?? '量' + j, input_type, output_type:input_type + 'Inv', byte_order:'little',
      input_mode:'parameter', metadata:{xlsx_initial_value:j === 0 ? '7' : '1'}, input_options:j === 2 || j === 3 ? options : [] });
  }
  return { command_id:id, name:id, packet_format:'sunwise_control', generator_type:'normal', target_type:'standard',
    parameters, metadata:{ sunwise_control:{node:'VXWORK',function_id:221,interface_id:91,unit_id:1,split_994:true} } };
}

test('legacy send preferences do not block compatible scene templates or split preset lists', () => {
  const old = { ...command('A'), target_type:'dynamics', send_interface_profile:{profile_id:'dynamics', target_type:'dynamics'} };
  const current = { ...command('B'), target_type:undefined };
  const scene = parseComposition(command())!;
  for (const item of [old,current]) {
    assert.equal(parseComposition(item)?.signature,scene.signature);
    assert.equal(parseComposition(item)?.templateKey,scene.templateKey);
  }
  assert.deepEqual(compositionPresets([old,current],scene)[0].sources?.map(x => x.commandId),['A','B']);
});

test('scene compatibility retains enum profiles, numbering, offsets and zero reserved sections', () => {
  const a = command(), b = command('扩展',true), c = command('两槽');
  const append = c.parameters.map((field,i) => ({ ...field, name:field.name + '（字节 ' + (276 + (i<7 ? i*4 : 28+(i-7)*8)) + '）' }));
  c.parameters.push(...append);
  c.metadata.sunwise_control.unit_id = 2;
  const base = parseComposition(a)!, ext = parseComposition(b)!;
  assert.equal(base.templateKey,ext.templateKey);
  assert.notEqual(base.signature,ext.signature);
  const choices = compositionPresets([a,b,c],base);
  assert.equal(choices.length,1);
  assert.deepEqual(choices[0].sources?.map(x => x.commandId), ['regular','两槽','两槽']);
  const pair=parseComposition(c)!;
  assert.deepEqual(pair.initial.map(s=>s.values[0]),['7','7']);
  assert.deepEqual(compositionValues(base.fields,[blank,...pair.initial,blank]),[null,...pair.initial.map(s=>s.values),null]);
  c.parameters[39].byte_order='big';
  assert.equal(parseComposition(c),undefined);
  c.parameters[39].byte_order='little';
  c.parameters[39].name='错误位置';
  assert.equal(parseComposition(c),undefined);
  a.metadata.sunwise_control.unit_id = 3;
  a.parameters.unshift({ name:'保留字节 0–551', input_mode:'fixed', fixed_value:'00'.repeat(552),
    input_type:'原码', type:'raw', byte_order:'big' });
  assert.deepEqual(parseComposition(a)!.initial.slice(0,2),[blank,blank]);
  a.parameters[0].fixed_value='AA'.repeat(552);
  assert.equal(parseComposition(a),undefined);
});

test('preset picker indexes every original source by full name and ID without duplicating shared values', () => {
  const first=command('SW_00112233445566778899'), duplicate=command('SW_AA11223344556677BB99'), different=command('SW_03');
  duplicate.name='另一个来源';
  different.parameters[37].metadata.xlsx_initial_value='1.25';
  const parsed = parseComposition(first)!;
  const choices=compositionPresets([first,duplicate,different,command('其他枚举',true)],parsed);
  assert.equal(choices.length,2);
  assert.equal(choices[0].name,first.name);
  assert.equal(choices[0].sources?.length,2);
  for (const query of ['另一个来源',duplicate.command_id,'ZLQ_6677BB99','ZLQ_AA11223344556677BB99']) {
    assert.deepEqual(filterCompositionSources(choices,query),[choices[0]]);
  }
  assert.equal(filterCompositionSources(choices,'其他枚举').length,0);
  assert.deepEqual(filterCompositionSources(choices,'SW_03'),[choices[1]]);
  assert.equal(first.parameters[37].metadata.xlsx_initial_value,'1');
});

test('panel requests contain values only, scoped to the opened version, with hash-bound local save', async t => {
  const definition=command(), hash='1'.repeat(64);
  const parsed=parseComposition(definition)!;
  const calls:string[]=[];
  const controller = new TelecommandController({getSnapshot:()=>({selectedId:'m'}),subscribe:()=>()=>{}} as any, async(op,args:any)=>{
    assert.equal(op,'api');
    assert.equal(args.modelId,'m');
    assert.equal(args.expectedVersion,'v1');
    assert.equal(args.protocolResourceId,'p');
    assert.equal(args.commandId,'regular');
    assert.equal(args.definition,undefined);
    calls.push(args.method);
    if (args.compositions) return {status:'OK',items:[{resourceId:'saved',name:'已保存',slots:[null,parsed.initial[0].values],
      totalLength:800,unitId:0,slotNames:['预留','我的场景']}]};
    if (args.method==='tc.composition.list') return { status:'OK',items:[{name:'文件'+args.offset,values:parsed.initial[0].values}],nextOffset:args.offset ? null : 1 };
    assert.equal(args.slots[0],null);
    assert.equal(args.slots[1][0],'9');
    if (args.totalLength !== undefined) {
      assert.equal(args.totalLength,900);
      assert.equal(args.unitId,0);
      if (args.method==='tc.composition.preview') return {status:'OK',totalBytes:900,hex:'00 '.repeat(900),payloadHash:hash,vtcControl:{unit_id:0}};
      assert.equal(args.expectedUnitId,0);
      assert.deepEqual(args.slotNames,[blank.name,parsed.initial[0].name]);
    }
    if (args.method==='tc.composition.preview') return {status:'OK',totalBytes:552,hex:'00 '.repeat(552),payloadHash:hash};
    assert.equal(args.method,'tc.composition.save');
    assert.equal(args.expectedHash,hash);
    return {status:'OK',resourceId:'bin-1',file:{name:'new.bin'}};
  });
  t.after(()=>controller.dispose());
  const protocolDraft=createProtocolDraft({resourceId:'p',version:'v1',commands:[definition,command('扩展',true)]});
  controller.patch({page:'generate',mode:'protocol',protocol:{status:'OK',resourceId:'p',version:'v1'},protocolDraft,
    definition,commandId:definition.command_id,values:{场景编号:'9'},fieldCount:38});
  assert.equal(controller.hasCompositionDraft(controller.getSnapshot()),false);
  const panel=controller.compositionSession(parsed,()=>{});
  const slots=[blank,...panel.initial];
  assert.equal(panel.initial[0].values[0],'9');
  assert.equal(panel.presets[0].values[0],'7');
  assert.equal(panel.presets.length,1);
  panel.remember!(createComposition(slots));
  assert.equal(controller.hasCompositionDraft(controller.getSnapshot()),true);
  controller.patch({page:'catalog'});
  await assert.rejects(panel.preview(slots),/已变化/);
  controller.patch({page:'generate'});
  assert.deepEqual(controller.compositionSession(parsed,()=>{}).restored?.items,slots);
  assert.deepEqual((await panel.loadBins()).map(x=>x.kind),['BIN','BIN']);
  await assert.rejects(panel.preview([blank]),/有效场景/);
  const bad=structuredClone(slots);
  bad[1].values[2]='0';
  await assert.rejects(panel.preview(bad),/选项/);
  const result=await panel.preview(slots);
  assert.equal((await panel.save(slots,'new',result.payloadHash)).resourceId,'bin-1');
  assert.equal(controller.getSnapshot().catalogRevision,1);
  assert.equal(controller.getSnapshot().pending.length,0);
  const loaded = await panel.loadCompositions!();
  assert.deepEqual(loaded[0].options,{totalLength:800,unitId:0});
  assert.equal(loaded[0].initial[1].name,'我的场景');
  const options = {totalLength:900,unitId:0};
  await assert.rejects(panel.preview(slots,{totalLength:551}),/总长度/);
  const reviewed = await panel.preview(slots, options);
  assert.equal(reviewed.unitId,0);
  await panel.save(slots,'custom',reviewed.payloadHash,options,reviewed.unitId);
  panel.remember!(undefined);
  controller.patch({protocol:{status:'OK',resourceId:'p',version:'v2'}});
  await assert.rejects(panel.save(slots,'after-change',result.payloadHash),/已变化/);
  assert.deepEqual(calls,['tc.composition.list','tc.composition.list','tc.composition.preview','tc.composition.save',
    'tc.composition.list','tc.composition.preview','tc.composition.save']);
});
