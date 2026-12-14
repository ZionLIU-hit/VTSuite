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
