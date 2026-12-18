import assert from 'node:assert/strict';
import test from 'node:test';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import { TelemetryController, type Definition } from '../packages/vtsuite-telemetry-ui/src/controller.js';

function fixture(changeVersion = false) {
  const calls: Definition[] = [];
  const library = { getSnapshot: () => ({ selectedId:'demo' }), subscribe: () => () => {} } as unknown as LibraryController;
  const base = { protocolName:'目标', edsByteOffset:4, telemetryModel:{packets:[{id:'A',name:'电源'}]} };
  const controller = new TelemetryController(library, async (op, args) => {
    calls.push({op, ...args});
    if (op === 'pick_import_protocol') return {status:'OK',draftId:'id',sourceNames:['温度.xlsx','遥测.xml'],sourceName:'合并协议',
      protocol:{protocolName:'导入',telemetryModel:{packets:[{id:'B',name:'温度'},{id:'C',name:'遥测'}]}},
      definitions:['B','C'].map((packetId,i)=>({id:'T'+i,name:'值'+i,packetBindings:[{packetId}],streamPosition:2,streamBit:7,declaredLength:1}))};
    if (args.method === 'tm.protocol.snapshot') return {status:'OK',version:changeVersion && args.offset ? 'v2':'v1',
      protocol:base, total:2, definitions:[{id:'X'+(args.offset || 0),name:'旧值',packetBindings:[{packetId:'A'}],streamPosition:4+Number(args.offset||0),streamBit:7,declaredLength:1}]};
    return {status:'OK',valid:true,errorTotal:0,warningTotal:0};
  });
  return {controller,calls};
}

test('multi-source append inherits offset and keeps versioned originals until an explicit save', async t => {
  const {controller,calls} = fixture();
  t.after(()=>controller.dispose());
  await controller.pickImportProtocol();
  await controller.selectImportTarget('base');
  const preview = () => controller.getSnapshot().editor!;
  assert.equal(preview().definitions[0].streamPosition,6);
  await controller.selectImportTarget('');
  assert.equal(preview().definitions[0].streamPosition,2);
  assert.deepEqual(preview().importDraft?.sourceNames,['温度.xlsx','遥测.xml']);
  await controller.selectImportTarget('base');
  await controller.confirmImport();
  const editor = preview();
  assert.equal(controller.getSnapshot().error,'');
  assert.equal(editor.protocol?.version,'v1');
  assert.equal(editor.protocol?.resourceId,'base');
  assert.equal(editor.originals.length,2);
  assert.equal(editor.originalMetadata?.telemetryModel.packets.length,1);
  assert.equal(editor.metadata?.protocolName,'目标');
  assert.equal(editor.metadata?.telemetryModel.packets.length,3);
  assert.deepEqual(editor.definitions.map(row=>row.streamPosition),[4,5,6,6]);
  assert.equal(editor.dirty,true);
  assert.ok(calls.every(c=>['pick_import_protocol','tm.protocol.snapshot','tm.protocol.importValidate'].includes(c.method??c.op)));
});

test('changed saved JSON between pages leaves the incoming draft intact', async t => {
  const {controller} = fixture(true);
  t.after(()=>controller.dispose());
  await controller.pickImportProtocol();
  const before = controller.getSnapshot().editor;
  await controller.selectImportTarget('base');
  assert.match(controller.getSnapshot().error,/分页读取期间改变/);
  assert.equal(controller.getSnapshot().editor,before);
});

async function singleWorkbook(controller: TelemetryController, id = 'T1') {
  controller.setImportDraft({ draftId:'one', status:'OK' }, {
    protocolName:'输入', telemetry:[{id, name:'温度', streamPosition:2, streamBit:7, declaredLength:1}],
  }, '温度.xlsx');
  await controller.selectImportTarget('base');
  return () => controller.getSnapshot().editor!;
}

test('one XLSX defaults to a named new packet on the selected JSON without writing it', async t => {
  const {controller,calls} = fixture();
  t.after(()=>controller.dispose());
  const editor = await singleWorkbook(controller);
  assert.deepEqual(editor().importTarget?.packet,{packetId:'',name:'温度',replace:false});
  controller.updatePacketDestination({name:'  热控  '});
  await controller.confirmImport();
  assert.equal(controller.getSnapshot().error,'');
  assert.equal(editor().protocol?.version,'v1');
  assert.equal(editor().protocol?.resourceId,'base');
  assert.equal(editor().originals.length,2);
  assert.equal(editor().originalMetadata?.telemetryModel.packets.length,1);
  const packets = editor().metadata?.telemetryModel.packets;
  assert.deepEqual(packets.map((p:Definition)=>p.name),['电源','热控']);
  assert.deepEqual(editor().definitions.map(d=>d.streamPosition),[4,5,6]);
  assert.deepEqual(editor().definitions[2].packetBindings,[{packetId:packets[1].id}]);
  assert.equal(editor().dirty,true);
  assert.ok(calls.every(c=>['tm.protocol.snapshot','tm.protocol.importValidate'].includes(c.method)));
});

test('empty or duplicate packet names keep preview editable, with existing packet append available', async t => {
  const {controller} = fixture();
  t.after(()=>controller.dispose());
  const editor = await singleWorkbook(controller);
  controller.updatePacketDestination({name:' '});
  await controller.confirmImport();
  assert.match(controller.getSnapshot().error,/请输入新分包名称/);
  controller.updatePacketDestination({name:'电源'});
  await controller.confirmImport();
  assert.match(controller.getSnapshot().error,/分包名称.*重复/);
  assert.equal(editor().importTarget?.base.definitions.length,2);
  controller.updatePacketDestination({packetId:'A',replace:false});
  await controller.confirmImport();
  assert.equal(controller.getSnapshot().error,'');
  assert.equal(editor().metadata?.telemetryModel.packets.length,1);
  assert.deepEqual(editor().definitions.map(d=>d.id),['X0','X1','T1']);
  assert.deepEqual(editor().definitions[2].packetBindings,[{packetId:'A'}]);
});

test('cross-packet duplicate ids cannot silently overwrite originals or append', async t => {
  const {controller} = fixture();
  t.after(()=>controller.dispose());
  const editor = await singleWorkbook(controller,'X0');
  for (const packetId of ['','A']) {
    controller.updatePacketDestination({packetId,replace:false});
    await controller.confirmImport();
    assert.match(controller.getSnapshot().error,/X0 已在目标协议中使用/);
    assert.equal(editor().importTarget?.base.definitions[0].name,'旧值');
    assert.equal(editor().importDraft?.draftId,'one');
  }
  controller.updatePacketDestination({replace:true});
  await controller.confirmImport();
  assert.equal(controller.getSnapshot().error,'');
  assert.deepEqual(editor().definitions.map(d=>d.name),['温度']);
  assert.equal(editor().originals[0].name,'旧值');
});

test('explicit import renumber keeps originals and unconflicted IDs, remapping workbook references only', async t => {
  const {controller} = fixture();
  t.after(()=>controller.dispose());
  const editor = await singleWorkbook(controller,'X0');
  controller.patchEditor({
    metadata:{...editor().metadata, conditionDefinitions:{c:{telemetryId:'X0'}}},
    definitions:[
      editor().definitions[0],
      {id:'X2', name:'X0', streamPosition:7, declaredLength:1, sourceFieldId:'X0', signTelemetryId:'X0',
        conversion:{formula:{expression:'X0 + X02',dependencies:['X0','X02']}},
        decodeCondition:{children:[{telemetryId:'X0',value:'X0'}]}},
    ],
  });
  controller.renumberImportConflicts();
  assert.equal(controller.getSnapshot().error,'');
  assert.deepEqual(editor().definitions.map(d=>d.id),['X3','X2']);
  assert.equal(editor().metadata?.conditionDefinitions.c.telemetryId,'X3');
  const linked = editor().definitions[1];
  assert.equal(linked.name,'X0');
  assert.equal(linked.sourceFieldId,'X3');
  assert.equal(linked.signTelemetryId,'X3');
  assert.deepEqual(linked.conversion.formula,{expression:'X3 + X02',dependencies:['X3','X02']});
  assert.deepEqual(linked.decodeCondition.children,[{telemetryId:'X3',value:'X0'}]);
  await controller.confirmImport();
  assert.equal(controller.getSnapshot().error,'');
  assert.deepEqual(editor().definitions.map(d=>d.id),['X0','X1','X3','X2']);
  assert.equal(editor().definitions[0].name,'旧值');
});

test('folder selection and per-packet replacement only change the target draft', async t => {
  const {controller, calls} = fixture();
  t.after(() => controller.dispose());
  await controller.pickImportProtocol(true);
  assert.equal(calls[0].folder, true);
  const preview = () => controller.getSnapshot().editor!;
  controller.patchEditor({ metadata: { ...preview().metadata,
    telemetryModel: { packets: [{id:'B', name:'电源'}, {id:'C', name:'温度'}] } } });
  await controller.selectImportTarget('base');
  controller.setMergeActions({ B:'replace' });
  assert.equal(preview().importTarget?.base.definitions.length, 2);
  await controller.confirmImport();
  assert.equal(controller.getSnapshot().error, '');
  assert.deepEqual(preview().metadata?.telemetryModel.packets.map((p: Definition) => p.name), ['电源','温度']);
  assert.deepEqual(preview().definitions.map(d => d.id), ['T0', 'T1']);
  assert.equal(preview().definitions[0].packetBindings[0].packetId, 'A');
  assert.equal(preview().originals[0].id, 'X0');
  assert.equal(preview().dirty, true);
  assert.ok(calls.every(c => ['pick_import_protocol','tm.protocol.snapshot','tm.protocol.importValidate'].includes(c.method ?? c.op)));
});

test('one template sheet becomes a named packet and can replace a legacy unbound JSON explicitly', async t => {
  const library = { getSnapshot: () => ({selectedId:'demo'}), subscribe: () => () => {} } as unknown as LibraryController;
  const controller = new TelemetryController(library, async (op,args) => {
    const row = { id:'TM01', name:'新温度', subsystem:'热控', streamPosition:0, streamBit:7, declaredLength:1, sourceSymbol:'temp' };
    if (op === 'pick_import_protocol') return {status:'OK',draftId:'d',sourceName:'热控.xlsx',
      protocol:{protocolName:'热控'},definitions:[row]};
    if (args.method === 'tm.protocol.snapshot') return {status:'OK',version:'v1',
      protocol:{protocolName:'旧表'}, total:1, definitions:[{ ...row, name:'旧温度', subsystem:'热控' }]};
    return {status:'OK',valid:true,errorTotal:0,warningTotal:0};
  });
  t.after(() => controller.dispose());
  const editor = () => controller.getSnapshot().editor!;
  await controller.pickImportProtocol();
  assert.equal(editor().metadata?.telemetryModel.packets[0].name, '热控');
  assert.equal(editor().definitions[0].packetBindings[0].packetId, editor().metadata?.telemetryModel.packets[0].id);
  await controller.selectImportTarget('old');
  assert.ok(!editor().importTarget?.replaceFlat);
  controller.setReplaceFlat(true);
  await controller.confirmImport();
  assert.equal(controller.getSnapshot().error, '');
  assert.equal(editor().originals[0].name, '旧温度');
  assert.equal(editor().definitions.length, 1);
  assert.equal(editor().definitions[0].name, '新温度');
  assert.equal(editor().metadata?.protocolName, '旧表');
  assert.equal(editor().metadata?.telemetryModel.packets.length, 1);
  assert.equal(editor().protocol?.version, 'v1');
});
