import ExcelJS from 'exceljs';
import type { CommandDefinition } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { importProtocolDraft, mapProtocolSheet, xlsxPacketChoices } from '../packages/vtsuite-telecommand-ui/src/xlsx-protocol.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import { newZlqCommand } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';
import { tcFixture } from './tc-fixtures.js';

type Field = Record<string, any>;
const suggestions: Record<string, { label: string; value: number }[]> = {
  service_type: [{ label: '84', value: 0x84 }],
  service_subtype: [{ label: '03', value: 3 }, { label: '04', value: 4 }],
  destination_address: [{ label: '示例终端', value: 0x0418 }],
};

test('ZLQ 包头候选允许列表外的数值和 HEX 输入，不把十进制 API 值当作十六进制标签', async t => {
  const f = await tcFixture();
  t.after(() => f.dispose());
  const { definition } = await f.call('tc.protocol.template', { generatorType: 'normal', packetFormat: 'zlq' });
  const template = newZlqCommand(definition as Field, 'normal');
  const parameters = template.parameters.filter(p => p.packet_role);
  for (const field of parameters) {
    if (suggestions[field.packet_role]) field.input_options = suggestions[field.packet_role];
  }
  const command = { ...template, command_id: 'LOOKUP', parameters };
  await writeFile(f.protocolPath, JSON.stringify({ commands: [command] }));
  const q = { protocolResourceId: f.protocolResourceId, commandId: 'LOOKUP' };
  const opened = await f.call('tc.protocol.open', q);
  const describe = async () => (await f.call('tc.command.describe', q)).definition as Field;
  const header = async (input: Field) => {
    const result = await f.call('tc.command.preview', { ...q, parameters: input });
    assert.equal(result.checksumValid, true);
    const hex = String(result.hex).replaceAll(' ', '');
    return [hex.slice(14, 18), hex.slice(28, 32)];
  };
  assert.deepEqual(await header({}), ['8403', '0404']);
  assert.deepEqual(await header({ service_type: 0x85, service_subtype: 0x06, destination_address: 0xA031 }), ['8506', 'A031']);
  assert.deepEqual(await header({ service_type: '0x84', service_subtype: 4, destination_address: '示例终端' }), ['8404', '0418']);
  assert.deepEqual(await header({ service_type: '84', destination_address: '0404' }), ['5403', '0194']);
  assert.deepEqual(await header({ service_type: 84, destination_address: 404 }), ['5403', '0194']);
  for (const input of [{ service_type: 256 }, { service_subtype: -1 }, { destination_address: 65536 }])
    await assert.rejects(header(input));

  const stored = await describe();
  const edits = stored.parameters.flatMap((field: Field, index: number) => {
    if (!suggestions[field.packet_role]) return [];
    assert.deepEqual(field.input_options, suggestions[field.packet_role]);
    const key = field.packet_role === 'destination_address' ? 'destination_options_configured' : 'header_options_configured';
    // The old enum/enum_entries aliases still exist on the stored field.
    return [{ index, patch: { input_options: [], metadata: { ...field.metadata, [key]: true } } }];
  });
  assert.equal(edits.length, 3);
  await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, fieldEdits: edits });
  await f.call('tc.protocol.close', q);
  await f.call('tc.protocol.open', q);
  for (const field of (await describe()).parameters.filter((field: Field) => suggestions[field.packet_role])) {
    assert.deepEqual(field.input_options, []);
    assert.deepEqual(field.enum_entries, []);
    assert.deepEqual(field.enum, {});
    const key = field.packet_role === 'destination_address' ? 'destination_options_configured' : 'header_options_configured';
    assert.equal(field.metadata[key], true);
  }
  assert.deepEqual(await header({}), ['8403', '0404']);
});

test('XLSX 新指令继承当前包头与自定义候选，导入时改地址不影响原指令，保存重开后包头和数据保持一致', async t => {
  const f = await tcFixture();
  t.after(() => f.dispose());
  const { definition } = await f.call('tc.protocol.template', { generatorType: 'normal', packetFormat: 'zlq' });
  const template = definition as CommandDefinition;
  const current = { ...newZlqCommand(template, 'normal'), command_id: 'SOURCE', name: '当前协议' };
  for (const field of current.parameters) {
    if (field.packet_role === 'service_type') field.initial_value = 0x85;
    if (field.packet_role === 'destination_address') {
      field.initial_value = 0x0418;
      field.metadata = { destination_options_configured: true };
      field.input_options = suggestions.destination_address;
    }
  }
  const original = structuredClone(current);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('command');
  sheet.addRow(['参数名称', '类型']);
  sheet.addRow(['reading', 'uint08']);
  const { fields, issues } = mapProtocolSheet(sheet, 'example.xlsx', 1, { name: 1, type: 2 }, '');
  assert.deepEqual(issues, []);
  const { choices, selected } = xlsxPacketChoices([current], current.command_id);
  assert.equal(selected, current.command_id);
  const source = choices.find(item => item.command_id === selected);
  const derived = importProtocolDraft(template, fields, 'XLSX', '示例', '', source,
    { destination_address: 0xA031 }, [current]);
  assert.deepEqual(current, original);
  await writeFile(f.protocolPath, JSON.stringify({ commands: [current] }));
  const q = { protocolResourceId: f.protocolResourceId };
  const opened = await f.call('tc.protocol.open', q);
  await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, commands: [current, derived] });
  await f.call('tc.protocol.close', q);
  await f.call('tc.protocol.open', q);
  const args = { ...q, commandId: 'XLSX' };
  const stored = (await f.call('tc.command.describe', args)).definition as Field;
  const destination = stored.parameters.find((field: Field) => field.packet_role === 'destination_address');
  assert.deepEqual(destination.input_options, suggestions.destination_address);
  assert.equal(destination.metadata.destination_options_configured, true);
  const result = await f.call('tc.command.preview', { ...args, parameters: { reading: 7 } });
  assert.equal(result.checksumValid, true);
  const hex = String(result.hex).replaceAll(' ', '');
  assert.equal(hex.slice(14, 18), '8503');
  assert.equal(hex.slice(28, -4), 'A03107AA');
});
