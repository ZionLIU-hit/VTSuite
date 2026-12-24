import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { fieldEndian, resolvedEditorType, resolvedWireType } from '../packages/vtsuite-telecommand-ui/src/field-rules.js';
import { changeLookup, lookupRows } from '../packages/vtsuite-telecommand-ui/src/lookup-wire.js';
import { inspectHeader, mapProtocolSheet } from '../packages/vtsuite-telecommand-ui/src/xlsx-protocol.js';
import { tcFixture } from './tc-fixtures.js';

const loaded = {
  name: '模式', input_type: '对查值', output_type: 'uint16Inv', type: 'uint16', byte_order: 'little',
  definition_default: 258, metadata: { owner: 'fixture', definition_default: 258 },
  input_options: [{ label: '关', value: 0 }, { label: '开', value: 258 }],
};

function update(field: Record<string, any>, edit: Parameters<typeof changeLookup>[1]) {
  const result = changeLookup(field, edit);
  assert.ok(result.patch, result.issue);
  return { ...field, ...result.patch };
}

test('editing lookup width and byte order updates all wire aliases without mutating the original field', () => {
  const big = update(loaded, { order: 'big' });
  assert.equal(big.output_type, 'uint16');
  assert.equal(fieldEndian(big), 'big');
  const wider = update(big, { wire: 'sint32' });
  assert.equal(resolvedWireType(wider), 'sint32');
  assert.equal(wider.input_type, '对查值');
  assert.equal(wider.type, 'sint32');
  const little = update(wider, { order: 'little' });
  assert.equal(little.output_type, 'sint32Inv');
  assert.deepEqual(little.input_options, loaded.input_options);
  assert.equal(loaded.output_type, 'uint16Inv');
  assert.equal(loaded.byte_order, 'little');
  const historical = { ...loaded, input_type: 'uint16', output_type: 'uint08' };
  assert.equal(resolvedEditorType(historical), '对查值');
  assert.equal(resolvedWireType(historical), 'uint16');
  assert.equal(update(historical, { wire: 'uint24' }).input_type, 'uint24');
});

test('editing lookup rows keeps the original default attached even after renaming and reordering', () => {
  const field = { ...loaded, input_value: '开', metadata: { ...loaded.metadata, xlsx_initial_value: '258' } };
  const [off, on] = lookupRows(field);
  const result = update(field, { rows: [{ ...on, value: '0x1234', label: '启动' }, off] });
  assert.equal(result.input_value, 0x1234);
  assert.equal(result.definition_default, 0x1234);
  assert.deepEqual(result.metadata, { owner: 'fixture', definition_default: 0x1234, xlsx_initial_value: '4660' });
  assert.deepEqual(result.enum, { 启动: 4660, 关: 0 });
  assert.deepEqual(result.enum_entries, result.input_options);
  assert.deepEqual(result.input_options[0], { label: '启动', value: 4660 });
  assert.match(changeLookup(field, { rows: [off] }).issue!, /初值/);
  assert.equal(loaded.input_options[1].value, 258);
});

test('narrowing validates every choice including unselected values and scaled encodings', () => {
  const base = { ...loaded, definition_default: 0, metadata: {} };
  assert.match(changeLookup(base, { wire: 'uint08' }).issue!, /第 2 个.*258.*uint08/);
  const check = (value: string | number, wire: string, scale = 1) => changeLookup(
    { ...base, scale, input_options: [{ value: 0, label: '关' }, { value, label: '开' }] }, { wire }).issue;
  assert.equal(check('-128', 'sint08'), undefined);
  assert.match(check(-129, 'sint08')!, /超出/);
  assert.match(check('-1', 'uint16')!, /超出/);
  assert.match(check('1.5', 'uint16')!, /小数/);
  assert.equal(check('1.5', 'float32'), undefined);
  assert.equal(check('1.5', 'uint08', 2), undefined);
  assert.match(check('128', 'uint08', 2)!, /超出/);
  assert.match(check('1e40', 'float32')!, /超出/);
  assert.match(check('0xnothex', 'uint16')!, /数字/);
});

test('Qt saves, reloads, generates and decodes edited, imported, numeric legacy and new lookup fields', async () => {
  const f = await tcFixture();
  try {
    const query = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    const { version } = await f.call('tc.protocol.open', query);
    const command = (await f.call('tc.command.describe', query)).definition as Record<string, any>;
    const sheet = new ExcelJS.Workbook().addWorksheet('配置');
    sheet.addRow(['参数名称', '参数类型', '初始值', '取值含义']);
    sheet.addRow(['开关', 'uint8', '关', '0:关；1:开']);
    const { fields, issues } = mapProtocolSheet(sheet, '设置.xlsx', 1, inspectHeader(sheet).mapping, '');
    assert.deepEqual(issues, []);
    const rows = lookupRows(loaded);
    rows[1].value = '0x1234';
    const parameters = [
      update(loaded, { wire: 'uint32', order: 'big', rows }),
      update(fields[0], { wire: 'uint16', order: 'little' }),
      update(command.parameters[0], { wire: 'uint16', order: 'big' }),
      update({ name: '新增', input_type: '对查值' }, { wire: 'uint16', order: 'little', rows: [{ label: '启动', value: '0x0102' }] }),
    ];
    await f.call('tc.protocol.update', { ...query, expectedVersion: version, commandChanges: [
      { commandId: query.commandId, definition: { ...command, parameters } },
    ] });
    await f.call('tc.protocol.close', query);
    await f.call('tc.protocol.open', query);
    const reopened = await f.call('tc.command.describe', query);
    const saved = (reopened.definition as Record<string, any>).parameters;
    assert.deepEqual(saved.map((field: any) => field.output_type), ['uint32', 'uint16Inv', 'uint16', 'uint16Inv']);
    assert.equal((reopened.initialValues as any).模式, 4660);
    assert.equal((reopened.initialValues as any).开关, 0);
    const args = { ...query, parameters: { 模式: 4660, 开关: 1, Mode: 1, 新增: 258 } };
    const preview = await f.call('tc.command.preview', args);
    assert.match(String(preview.hex), /00 00 12 34 01 00 00 01 02 01/i);
    assert.ok(((await f.call('tc.command.generate', args)).artifacts as any[]).length);
    const { decoded } = await f.call('tc.command.decode', { ...query, hex: preview.hex });
    const match = (decoded as any).matches.find((item: any) => item.command_id === query.commandId);
    assert.deepEqual(match.fields.map((field: any) => field.lookup_label), ['开', '开', '开启', '启动']);
  } finally { await f.dispose(); }
});
