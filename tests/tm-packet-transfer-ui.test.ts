import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import { TelemetryController, type Definition } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { workbookBatchName } from '../packages/vtsuite-telemetry-ui/src/protocol-exchange.js';
import { exportOffset, ProtocolExport } from '../packages/vtsuite-telemetry-ui/src/protocol-export.js';

const field = { id:'T1', name:'状态位', streamPosition:2, streamBit:7, declaredLength:1 };
const model = { packets:[{id:'A',name:'状态'}] };

function fixture(draft: Definition = {}) {
  const calls: Definition[] = [];
  const library = { getSnapshot: () => ({ selectedId:'demo', sources:[
    {id:'s', modelId:'demo', exists:true, type:'directory', resourceKind:'tm_protocol', displayName:'协议'},
  ] }), subscribe: () => () => {} } as unknown as LibraryController;
  const controller = new TelemetryController(library, async (op, args) => {
    calls.push({op, ...args});
    if (op === 'pick_import_protocol') return { status:'OK', draftId:'new', sourceName:'电流.xlsx',
      protocol:{}, definitions:[field], ...draft };
    if (args.method === 'tm.protocol.importPage') return { status:'OK', definitions:[{...field, id:'T2'}] };
    if (args.method === 'tm.protocol.describe') return { status:'OK', version:'v2', file:{name:'平台.json'},
      protocol:args.resourceId === 'set' ? {documentType:'vtm.protocol-set', sources:[
        { sourceId:'origin', groupName:'来源', protocol:{telemetryModel:model,edsByteOffset:10} },
      ]} : {telemetryModel:model} };
    return { status:'OK', valid:true, errorTotal:0, warningTotal:0 };
  });
  return {controller,calls};
}

test('selected JSON export is independent of the active set and packet exports preselect XLSX', async t => {
  const {controller,calls} = fixture();
  t.after(() => controller.dispose());
  controller.patch({protocol:{ status:'OK', resourceId:'set', setMetadata:{documentType:'vtm.protocol-set'} }});
  const markup = () => {
    const state=controller.getSnapshot();
    return renderToStaticMarkup(createElement(ProtocolExport,{controller,state,modal:state.modal!}));
  };
  await controller.openExport('selected');
  assert.equal(calls[0].resourceId,'selected');
  assert.equal(calls[0].saved,true);
  assert.match(markup(),/平台-导出\.json/);
  assert.doesNotMatch(markup(),/选择协议来源|完整协议集/);
  await controller.openExport('set','origin','A');
  assert.equal(controller.getSnapshot().modal?.version,'v2');
  assert.match(markup(),/状态\.xlsx/);
  assert.match(markup(),/导出 XLSX/);
  assert.match(markup(),/实际解码位置（\+10 字节）/);
  assert.match(markup(),/原始 EDS 位置（0 字节）/);
  assert.match(markup(),/自定义 EDS 偏置/);
  assert.match(markup(),/来源/);
  assert.match(markup(),/>XML</);
  assert.match(markup(),/>JSON</);
});

test('paged XLSX import inherits the target offset once and returns to the unsaved target draft', async t => {
  const {controller,calls} = fixture({total:2});
  t.after(() => controller.dispose());
  controller.beginNewProtocolDraft();
  controller.metadata({protocolName:'新协议',edsByteOffset:6});
  await controller.pickPacketWorkbook();
  assert.equal(controller.getSnapshot().editor?.packetImport?.name,'电流');
  assert.equal(controller.getSnapshot().editor?.definitions[0].streamPosition,8);
  await controller.confirmImport();
  const editor=controller.getSnapshot().editor!;
  assert.equal(editor.isNew,true);
  assert.equal(editor.dirty,true);
  assert.equal(editor.metadata?.protocolName,'新协议');
  assert.equal(editor.metadata?.telemetryModel.packets[0].name,'电流');
  assert.deepEqual(editor.definitions.map(d=>d.streamPosition),[8,8]);
  assert.deepEqual(calls.map(c=>c.method??c.op),['pick_import_protocol','tm.protocol.importPage','tm.protocol.importValidate']);
  assert.equal(field.streamPosition,2);
});

test('cancel or duplicate leaves the parent draft intact and replace is explicit', async t => {
  const {controller} = fixture();
  t.after(() => controller.dispose());
  controller.beginNewProtocolDraft();
  controller.patchEditor({metadata:{telemetryModel:model},definitions:[{...field,name:'旧字段',packetBindings:[{packetId:'A'}]}], dirty:true});
  const parent=controller.getSnapshot().editor;
  await controller.pickPacketWorkbook('A');
  controller.closeEditor();
  assert.equal(controller.getSnapshot().editor,parent);
  await controller.pickPacketWorkbook('A');
  await controller.confirmImport();
  assert.match(controller.getSnapshot().error,/编号/);
  const target=controller.getSnapshot().editor!.packetImport!;
  assert.equal(target.parent,parent);
  controller.patchEditor({packetImport:{...target,replace:true}});
  await controller.confirmImport();
  assert.equal(controller.getSnapshot().editor!.definitions[0].name,field.name);
  assert.equal(parent!.definitions[0].name,'旧字段');
});

test('non-XLSX does not replace the current editor', async t => {
  const {controller} = fixture({sourceName:'来源.json'});
  t.after(() => controller.dispose());
  controller.beginNewProtocolDraft();
  const previous=controller.getSnapshot().editor;
  await controller.pickPacketWorkbook();
  assert.match(controller.getSnapshot().error,/xlsx/);
  assert.equal(controller.getSnapshot().editor,previous);
});

test('export origin distinguishes unchanged decoded, original EDS and signed absolute byte offsets', () => {
  assert.deepEqual(exportOffset('decoded', '-10'), {});
  assert.deepEqual(exportOffset('eds', '-10'), {exportEdsByteOffset:0});
  for (const text of ['+10', '-10', '0', ' 10 ']) {
    assert.deepEqual(exportOffset('custom', text), {exportEdsByteOffset:Number(text)});
  }
  for (const text of ['', '+', '-65536', '65536', '0.125', '1e2']) {
    assert.match(exportOffset('custom', text).error!, /整数/);
  }
});

test('XLSX batch name uses local time and the saved protocol short checksum', () => {
  const local = new Date(2026, 0, 2, 3, 4, 5);
  assert.equal(workbookBatchName('aBcD0123'.repeat(8), local), '20260102-030405_ABCD0123');
});
