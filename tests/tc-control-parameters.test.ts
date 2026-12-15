import assert from 'node:assert/strict';
import test from 'node:test';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { controlParameterRows, controlSceneGroups, controlSceneProtocols } from '../packages/vtsuite-telecommand-ui/src/control-parameters.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { validateGenerationValues } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';

const field = (name: string, initial: string) => ({
  name, input_type: 'sint32', required: true, metadata: { xlsx_initial_value: initial },
});
const scene = {
  name: '场景样例', command_id: 'SCENE', metadata: { sunwise_control: { node: 'sample' }, sunwise_source: 'sample.xlsx' },
  parameters: [
    { name: '保留', input_mode: 'fixed', input_type: 'hex', fixed_value: '00' },
    field('场景编号', '6'),
    ...Array.from({ length: 200 }, (_, i) => field('参数' + i, '0')),
    field('场景编号（字节 805）', '7'),
    { ...field('温度（字节 809）', '-1'), unit: '°C' },
  ],
};
const normal = { command_id: 'NORMAL', name: '场景样例', parameters: [field('场景编号', '1')] };

test('control scenes follow actual catalog field boundaries and preserve indices beyond the editor page', () => {
  const rows = scene.parameters.map((field, index) => ({ field, index, fieldId: String(index) }));
  assert.deepEqual(controlSceneProtocols([normal, scene]), [scene]);
  const groups = controlSceneGroups(rows);
  assert.deepEqual(groups.map(g => g.label), ['场景 6', '场景 7']);
  assert.equal(controlParameterRows(rows, groups[0], '').length, 202);
  assert.deepEqual(controlParameterRows(rows, groups[1], '温度 °C').map(r => r.index), [203]);
  assert.equal(controlParameterRows(rows, undefined, '场景编号').length, 2);
});

test('control protocol initial values populate the complete form, respect edits and reset without changing ordinary defaults', async () => {
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
  const tc = new TelecommandController(library as any, async () => ({ status: 'OK' }));
  const protocol = { resourceId: 'p', version: '1', status: 'OK' };
  const protocolDraft = createProtocolDraft({ ...protocol, commands: [normal, scene] });
  tc.patch({ protocol, protocolDraft });
  try {
    await tc.selectCommand('SCENE', true, 'generate');
    const state = tc.getSnapshot();
    assert.equal(state.fields.length, 200);
    assert.equal(state.values['保留'], '00');
    assert.equal(state.values['参数0'], '0');
    assert.equal(state.values['温度（字节 809）'], '-1');
    assert.equal(validateGenerationValues(scene.parameters, state.values), undefined);
    tc.setValue('参数0', '12');
    assert.equal(tc.getSnapshot().values['参数0'], '12');
    assert.deepEqual(tc.getSnapshot().valuesByCommand.SCENE, { 参数0: '12' });
    await tc.clearValues();
    assert.equal(tc.getSnapshot().values['参数0'], '0');
    assert.deepEqual(tc.getSnapshot().valuesByCommand.SCENE, {});
    await tc.selectCommand('NORMAL', true, 'generate');
    assert.deepEqual(tc.getSnapshot().values, {});
  } finally {
    await tc.dispose();
  }
});
