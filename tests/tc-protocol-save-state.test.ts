import assert from 'node:assert/strict';
import test from 'node:test';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { validateGenerationValues } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';

const field = (name: string) => ({ name, input_type: 'uint08', output_type: 'uint08', byte_order: 'big' });
async function fixture(parameters: Record<string, any>[]) {
  return commandFixture([{ command_id: 'a', name: 'A', parameters }, { command_id: 'b', name: 'B', parameters: [field('B')] }]);
}

async function commandFixture(commands: { command_id: string; name: string; parameters: Record<string, any>[] }[]) {
  const puts: Record<string, any>[] = [];
  const c = new TelecommandController({ subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model' }) } as any,
    async (_, args) => {
      if (args.method === 'tc.command.inputs.put') puts.push(args);
      if (args.method === 'tc.command.inputs.get' && args.commandId === 'a' && puts.length)
        return { status: 'OK', values: puts.at(-1)!.values, bindings: puts.at(-1)!.bindings };
      return { status: 'OK', version: 'v2' };
    });
  c.patch({ protocol: { status: 'OK', resourceId: 'r', version: 'v1' }, mode: 'protocol', page: 'edit',
    protocolDraft: createProtocolDraft({ resourceId: 'r', version: 'v1', commands }) });
  await c.selectCommand('a', true, 'edit');
  return { c, puts };
}

test('save applies removals and additions once and keeps generation inputs through a command switch', async t => {
  const { c } = await fixture([field('Mode'), field('Value')]);
  t.after(() => c.dispose());
  c.setValue('Value', '17');
  c.removeField(0);
  c.patch({ preview: { status: 'OK', hex: 'old' } });
  assert.ok(await c.saveProtocol());
  assert.deepEqual(c.getSnapshot().values, { Value: '17' });
  assert.equal(c.getSnapshot().preview, undefined);
  c.editField(1, field('Extra'));
  c.setValue('Extra', '21');
  assert.ok(await c.saveProtocol());
  const saved = c.getSnapshot();
  assert.deepEqual(saved.values, { Value: '17', Extra: '21' });
  assert.equal(validateGenerationValues(saved.fields.map(row => row.field), saved.values), undefined);
  c.editField(0, { name: 'Renamed' });
  c.setValue('Renamed', '32');
  const [a, b] = saved.fieldIdsByCommand.a;
  assert.ok(c.moveField(b, a, 'before'));
  assert.ok(await c.saveProtocol());
  await c.selectCommand('b', true, 'generate');
  await c.selectCommand('a', true, 'generate');
  assert.deepEqual(c.getSnapshot().fields.map(row => row.field.name), ['Extra', 'Renamed']);
  assert.deepEqual(c.getSnapshot().values, { Extra: '21', Renamed: '32' });
});

test('the next edit can remove properties after saving a structural change', async t => {
  const { c } = await fixture([field('Mode'), { ...field('Value'), min: 0, max: 100 }]);
  t.after(() => c.dispose());
  c.removeField(0);
  assert.ok(await c.saveProtocol());
  c.editField(0, {}, ['min', 'max']);
  assert.ok(await c.saveProtocol());
  assert.deepEqual(c.getSnapshot().fields[0].field, field('Value'));
});

test('removing a property on the second page survives save and reload', async t => {
  const { c } = await fixture(Array.from({ length: 201 }, (_, i) => ({ ...field('P' + i), max: 42 })));
  t.after(() => c.dispose());
  await c.loadFields();
  c.editField(200, {}, ['max']);
  assert.ok(await c.saveProtocol());
  await c.loadFields();
  assert.deepEqual(c.getSnapshot().fields[200].field, field('P200'));
  assert.equal(c.getSnapshot().fields[199].field.max, 42);
});

test('the same typed value under a new field binding must be persisted again', async t => {
  const { c, puts } = await fixture([field('A')]);
  t.after(() => c.dispose());
  c.setValue('A', '12');
  await c.flushValues();
  c.editField(0, { input_type: 'uint16', output_type: 'uint16' });
  assert.ok(await c.saveProtocol());
  assert.deepEqual(c.getSnapshot().values, {});
  c.setValue('A', '12');
  await c.flushValues();
  assert.equal(puts.length, 2);
  assert.equal(puts[1].bindings.A.input_type, 'uint16');
  await c.selectCommand('b', true, 'generate');
  await c.selectCommand('a', true, 'generate');
  assert.deepEqual(c.getSnapshot().values, { A: '12' });
});

test('recent input bindings follow native numeric type and byte order without changing saved fields', async t => {
  const { c, puts } = await fixture([
    { ...field('A'), input_type: 'uint16', output_type: 'uint16Inv', byte_order: 'little' },
    { ...field('B'), input_type: 'sint16', output_type: 'sint16Inv', byte_order: 'little' },
    { ...field('C'), input_type: '对查值', input_options: [{ label: '开', value: 1 }] },
    { ...field('D'), input_type: '原码', input_mode: 'raw', output_type: '值', byte_order: 'little' },
  ]);
  t.after(() => c.dispose());
  c.editField(0, { input_type: 'uint32', output_type: 'uint32' });
  c.editField(1, { byte_order: 'big' });
  c.editField(2, { byte_order: 'little' });
  assert.ok(await c.saveProtocol());
  c.setValue('A', '17');
  c.setValue('B', '-11');
  c.setValue('C', 1);
  c.setValue('D', 'AA');
  await c.flushValues();
  assert.deepEqual(puts[0].bindings, {
    A: { input_type: 'uint32', data_type: 'uint32Inv', input_mode: 'parameter' },
    B: { input_type: 'sint16', data_type: 'sint16', input_mode: 'parameter' },
    C: { input_type: '对查值', data_type: 'uint08Inv', input_mode: 'parameter' },
    D: { input_type: '原码', data_type: '值', input_mode: 'raw' },
  });
  assert.equal(c.getSnapshot().fields[0].field.output_type, 'uint32');
  await c.selectCommand('b', true, 'generate');
  await c.selectCommand('a', true, 'generate');
  assert.deepEqual(c.getSnapshot().values, { A: '17', B: '-11', C: 1, D: 'AA' });
});

test('shared presets keep independent values through a move, save, switch and second save', async t => {
  const commands = ['a', 'b'].map((command_id, i) => ({
    command_id, name: command_id, metadata: { sunwise_control: { node: 'VXWORK' } },
    parameters: [
      { ...field('A'), metadata: { xlsx_initial_value: String(10 * i + 1) } },
      { ...field('B'), metadata: { xlsx_initial_value: String(10 * i + 2) }, max: 90 },
      { ...field('C'), input_mode: 'fixed', fixed_value: 3 },
    ],
  }));
  const { c } = await commandFixture(commands);
  t.after(() => c.dispose());
  const [a, b] = c.getSnapshot().fieldIdsByCommand.a;
  assert.ok(c.moveField(b, a, 'before'));
  assert.ok(c.getSnapshot().syncPresetFields);
  assert.ok(await c.saveProtocol());
  assert.deepEqual(c.getSnapshot().values, { B: '2', A: '1', C: 3 });
  await c.selectCommand('b', true, 'edit');
  assert.deepEqual(c.getSnapshot().values, { B: '12', A: '11', C: 3 });
  c.editField(0, { remark: '新说明' }, ['max']);
  assert.ok(c.getSnapshot().syncPresetFields);
  assert.ok(await c.saveProtocol());
  await c.selectCommand('a', true, 'generate');
  assert.deepEqual(c.getSnapshot().values, { B: '2', A: '1', C: 3 });
  assert.equal(c.getSnapshot().fields[0].field.max, undefined);
  assert.equal(c.getSnapshot().fields[0].field.remark, '新说明');
});
