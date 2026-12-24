import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { protocolStructures } from '../packages/vtsuite-telecommand-ui/src/protocol-structures.js';

function fixture() {
  const library = { subscribe: () => () => {}, getSnapshot: () => ({selectedId: 'model'}) };
  const calls: string[] = [];
  const controller = new TelecommandController(library as any, (async (op: string) => {
    calls.push(op); return {status:'OK'};
  }) as any);
  const commands = ['a','b','c'].map((id, i) => ({
    command_id: id, name: '样本' + id, category: '目录' + i,
    metadata: {sunwise_control: {node: i < 2 ? 'VXWORK' : 'VXWORKB'}, sunwise_source: id + '.xml'},
    parameters: [{name: '采样', input_type: 'float64', unit: 's', metadata: {xlsx_initial_value: String(i + 1)}},
      {name:'保留',input_mode:'fixed',fixed_value:'00',input_type:'hex'}],
  }));
  const protocolDraft = createProtocolDraft({commands, resourceId:'r',version:'v'});
  controller.patch({protocolDraft, protocol:{status:'OK',resourceId:'r',version:'v'},
    valuesByCommand:{a:{采样:'999'}},valueBindingsByCommand:{a:{采样:{input_mode:'parameter', input_type:'float64',data_type:''}}}});
  controller.patch({presetFolder:'目录0'});
  return {controller, calls, commands};
}

test('opening a preset always uses its own initial values without persisting, sending or changing recent inputs', async () => {
  const {controller,calls,commands} = fixture();
  try {
    controller.openPreset('a');
    const state = controller.getSnapshot();
    assert.equal(state.presetSession,true);
    assert.equal(state.page,'generate');
    assert.deepEqual(state.values,{采样:'1',保留:'00'});
    controller.setValue('采样','123');
    assert.equal(controller.getSnapshot().values.采样,'123');
    controller.openPreset('b');
    assert.equal(controller.getSnapshot().values.采样,'2');
    controller.openPreset('a');
    controller.setValue('采样','22');
    await controller.clearValues();
    assert.equal(controller.getSnapshot().values.采样,'1');
    assert.equal(controller.getSnapshot().valuesByCommand.a.采样,'999');
    assert.deepEqual(controller.getSnapshot().protocolDraft?.commands,commands);
    assert.equal(controller.getSnapshot().presetFolder,'目录0');
    await controller.flushPendingValues();
    assert.deepEqual(calls,[]);
  } finally { await controller.dispose(); }
});

test('template edits synchronize by default and may split one instance without losing its own initial value', async () => {
  const {controller,commands} = fixture();
  try {
    controller.openPreset('a');
    controller.patch({page:'edit'});
    controller.editField(0,{metadata:{xlsx_initial_value:'27'}});
    assert.equal(controller.getSnapshot().canSyncPresetFields,false);
    assert.deepEqual([...controller.snapshotForExport().changed],['a']);
    controller.editField(0,{unit:'ms'});
    assert.equal(controller.getSnapshot().syncPresetFields,true);
    assert.equal(controller.snapshotForExport().commands[1].parameters[0].unit,'ms');
    controller.patch({syncPresetFields:false});
    controller.editField(0,{remark:'编辑'});
    assert.equal(controller.getSnapshot().syncPresetFields,false);
    const single = controller.snapshotForExport();
    assert.deepEqual(single.commands[1],commands[1]);
    assert.equal(protocolStructures(single.commands).length,3);
    controller.patch({syncPresetFields:true});
    const shared = controller.snapshotForExport();
    assert.deepEqual([...shared.changed].sort(), ['a','b']);
    assert.equal(shared.commands[0].parameters[0].metadata.xlsx_initial_value,'27');
    assert.equal(shared.commands[1].parameters[0].unit,'ms');
    assert.equal(shared.commands[1].parameters[0].metadata.xlsx_initial_value,'2');
    assert.deepEqual(shared.commands[1].metadata,commands[1].metadata);
    assert.equal(shared.commands[1].category,commands[1].category);
    assert.deepEqual(shared.commands[2],commands[2]);
    assert.equal(protocolStructures(shared.commands).length,2);
    assert.deepEqual(controller.getSnapshot().protocolDraft?.commands,commands);
    controller.openPreset('b');
    assert.equal(controller.getSnapshot().modal?.kind,'unsaved');
    assert.equal(controller.getSnapshot().commandId,'a');
    await controller.afterUnsaved({type:'preset', commandId:'b'});
    assert.equal(controller.getSnapshot().commandId,'b');
    assert.equal(controller.getSnapshot().syncPresetFields,false);
  } finally { await controller.dispose(); }
});

test('edited defaults and all affected presets are checked before writing a shared field', async () => {
  const {controller} = fixture();
  try {
    controller.openPreset('a');
    controller.patch({page:'edit'});
    controller.editField(0,{metadata:{xlsx_initial_value:'bad'}});
    assert.throws(() => controller.snapshotForExport(), /样本a.*有效数值/);
    controller.editField(0,{metadata:{xlsx_initial_value:'1'},max:1});
    controller.patch({syncPresetFields:true});
    assert.throws(() => controller.snapshotForExport(), /样本b.*最大值/);
    controller.patch({syncPresetFields:false});
    assert.deepEqual([...controller.snapshotForExport().changed],['a']);
  } finally { await controller.dispose(); }
});

test('protocol tree selection leaves the temporary preset and restores remembered inputs for that same ID', async () => {
  const {controller} = fixture();
  try {
    controller.openPreset('a');
    controller.setValue('采样', '88');
    await controller.selectCommand('a', true, 'generate');
    assert.equal(controller.getSnapshot().presetSession, false);
    assert.equal(controller.getSnapshot().values.采样, '999');
    controller.openPreset('a');
    assert.equal(controller.getSnapshot().values.采样, '1');
  } finally { await controller.dispose(); }
});
