import { matchingLookupOptions } from '../packages/vtsuite-telecommand-ui/src/command-value-editor.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bitDefinitionsIssue, candidateIssue, changeFieldType, rangeIssue } from '../packages/vtsuite-telecommand-ui/src/field-rules.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { tcFixture } from './tc-fixtures.js';

test('field editors reject overlaps, candidate overflow, malformed combinations and reversed ranges', () => {
  const a = { name: '模式', high_bit: 2, low_bit: 0, candidate_values: [{ label: '最大值', value: '0x7' }] };
  assert.equal(bitDefinitionsIssue([a], 8), '');
  assert.match(bitDefinitionsIssue([a, { name: '标志', high_bit: 3, low_bit: 2 }], 8), /重叠/);
  assert.match(bitDefinitionsIssue([{ ...a, high_bit: 8 }], 8), /范围无效/);
  assert.match(bitDefinitionsIssue([{ ...a, candidate_values: [{ label: '过大', value: '0x8' }] }], 8), /超出/);
  assert.equal(bitDefinitionsIssue([{ ...a, high_bit: 63, candidate_values: [{ value: '0xFFFFFFFFFFFFFFFF' }] }], 64), '');
  assert.equal(candidateIssue([{ label: '动作', value: '0x00:10' }], true), '');
  assert.match(candidateIssue([{ label: '动作', value: 'ABC' }], true), /十六进制/);
  assert.match(candidateIssue([{ label: '动作', value: 'AA' }, { label: '动作', value: 'BB' }], true), /重复/);
  assert.match(rangeIssue(['A'], 'A', '校验'), /有效/);
  assert.match(rangeIssue(['A', 'B'], 'B', 'A'), /之前/);
  assert.equal(rangeIssue(['长度', 'A'], '长度', '长度'), '');
});

test('repeated field type changes clear obsolete aliases, while leaving unrelated metadata intact', () => {
  const oldWindow = globalThis.window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const controller = new TelecommandController(library as any, async () => ({ status: 'OK' }));
  try {
    const original = { name: '参数', input_type: '校验和', output_type: 'uint16', checksum: { algorithm: 'sum', start_field: 'A', end_field: 'A' },
      computed_length: { start_field: 'A' }, bit_items: [{ high_bit: 2, low_bit: 0 }], enum_entries: [{ label: '旧选项', value: 1 }], metadata: { definition_default: 4, owner: 'fixture' } };
    const row = { index: 0, fieldId: 'field', field: original };
    controller.patch({ fields: [row], fieldCount: 1, originalFields: { 0: original } });
    for (const type of ['自动长度', '指令组合', '原码', 'uint32']) {
      const next = changeFieldType(controller.currentField(row), type);
      controller.editField(0, next.patch, next.remove);
      const edited = controller.currentField(row);
      assert.equal(edited.input_type, type);
      for (const key of ['checksum', 'computed_length', 'bit_items', 'enum_entries']) assert.ok(!(key in edited), key);
      assert.deepEqual(edited.metadata, { owner: 'fixture' });
    }
    assert.equal(controller.currentField(row).input_mode, 'parameter');
    assert.equal(controller.currentField(row).output_type, 'uint32');
    assert.ok(changeFieldType(original, 'uint08').needsConfirmation);
  } finally {
    void controller.dispose();
    if (oldWindow === undefined) delete (globalThis as any).window;
    else globalThis.window = oldWindow;
  }
});

test('seven field types survive native save, reopen, generate and decode in the same protocol', async () => {
  const f = await tcFixture();
  try {
    const q = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    const opened = await f.call('tc.protocol.open', q);
    const command = (await f.call('tc.command.describe', q)).definition as Record<string, any>;
    const parameters = [
      { name: '长度', input_type: '自动长度', computed_length: { start_field: '长度', end_field: '数值', result_type: 'uint8', byte_order: 'big' } },
      { name: '数值', input_type: 'uint16', byte_order: 'big' },
      { name: '原码', input_type: '原码', input_mode: 'fixed', fixed_value: 'AA 55' },
      { name: '对查', input_type: '对查值', output_type: 'uint08', input_options: [{ value: 1, label: '启用' }] },
      { name: '组合', input_type: '指令组合', input_options: [{ value: '07 08', label: '动作' }, { value: '09 0A', label: '备用' }] },
      { name: '位域', input_type: '按位编辑', output_type: 'uint08', bit_items: [{ name: '模式', high_bit: 1, low_bit: 0, candidate_values: [{ value: 2, label: '选项二' }] }] },
      { name: '校验', input_type: '校验和', checksum: { algorithm: 'sum', start_field: '长度', end_field: '位域', result_type: 'uint16', byte_order: 'little' } },
    ];
    const updated = await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, commandChanges: [{ commandId: q.commandId, definition: { ...command, parameters } }] });
    const saved = await readFile(f.protocolPath, 'utf8');
    await f.call('tc.protocol.close', q);
    await f.call('tc.protocol.open', q);
    const reloaded = ((await f.call('tc.command.describe', q)).definition as any).parameters;
    assert.deepEqual(reloaded.map((field: any) => field.input_type), parameters.map(field => field.input_type));
    assert.equal(reloaded[2].fixed_value, 'AA 55');
    assert.deepEqual(reloaded[0].computed_length, parameters[0].computed_length);
    assert.deepEqual(reloaded[3].input_options, parameters[3].input_options);
    assert.deepEqual(reloaded[4].input_options, parameters[4].input_options);
    assert.equal(reloaded[5].bit_items[0].candidate_values[0].value, 2);
    assert.deepEqual(reloaded[6].checksum, parameters[6].checksum);
    const args = { ...q, parameters: { 数值: 258, 对查: '启用', 组合: '动作', 位域: { 模式: '选项二' } } };
    const preview = await f.call('tc.command.preview', args);
    assert.match(String(preview.hex), /03 01 02 AA 55 01 07 08 02 17 01/i);
    const generated = await f.call('tc.command.generate', args);
    assert.ok((generated.artifacts as any[]).length > 0);
    const decoded = (await f.call('tc.command.decode', { ...q, hex: preview.hex })).decoded as any;
    const match = decoded.matches.find((candidate: any) => candidate.command_id === q.commandId);
    assert.ok(match, JSON.stringify(decoded));
    assert.deepEqual(match.fields.map((field: any) => field.name ?? field.field_name), parameters.map(field => field.name));
    assert.match(JSON.stringify(match.fields), /启用/);
    assert.match(JSON.stringify(match.fields), /动作/);
    assert.match(JSON.stringify(match.fields), /选项二/);
    const invalid = parameters.map((field, i) => i === 6 ? { ...field, checksum: { ...field.checksum, end_field: '校验' } } : field);
    await assert.rejects(f.call('tc.protocol.update', { ...q, expectedVersion: updated.version, commandChanges: [{ commandId: q.commandId, definition: { ...command, parameters: invalid } }] }), /校验和字段之前/);
    assert.equal(await readFile(f.protocolPath, 'utf8'), saved);
  } finally { await f.dispose(); }
});

test('lookup search combines label and raw code while preserving the exact option', () => {
  const choices = [{ label: 'A 断开', value: 0 }, { label: 'A 接通', value: 1 }, { label: 'B 接通', value: 2 }];
  const result = matchingLookupOptions(choices, '1　接通 a');
  assert.deepEqual(result, [choices[1]]);
  assert.equal(result[0], choices[1]);
  assert.deepEqual(matchingLookupOptions(choices, 'B 断开'), []);
});
