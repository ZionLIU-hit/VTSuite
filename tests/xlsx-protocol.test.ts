import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { addCommand, createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { importProtocolDraft, inspectHeader, mapProtocolSheet, openProtocolWorkbook, xlsxPacketChoices } from '../packages/vtsuite-telecommand-ui/src/xlsx-protocol.js';

const roles = ['packet_version','packet_type','secondary_header_flag','primary_apid','sequence_flags','sequence_count',
  'packet_data_length','pus_version','pus_flags','service_type','service_subtype','packet_counter','spare','secondary_apid','source_address','destination_address','packet_checksum'];
const template = { command_id: 'TC_001', name: '模板', packet_format: 'zlq', format: { packet_format: 'zlq' },
  parameters: [...roles.map(role => ({ packet_role: role, name: role })), { name: '示例业务字段' }] };

test('XLSX mapped worksheet, repeated names, prefix, fixed data, enum and defaults round trip to an editable ZLQ draft', async () => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('说明').addRow(['非协议表']);
  const sheet = book.addWorksheet('指令');
  sheet.addRow(['遥控格式']);
  sheet.addRow(['参数名称','数据类型','初始值','字节序','固定值','取值含义','单位','必填']);
  sheet.addRow(['保留','原码','','','0xAA BB']);
  sheet.addRow(['状态','uint8','开','','','0:关；1:开']);
  sheet.addRow(['状态','float','1.5','小端','','','V','否']);
  sheet.addRow(['计数','int32','','','0']);
  const workbook = await openProtocolWorkbook(new Blob([await book.xlsx.writeBuffer()]));
  const inspected = inspectHeader(workbook[1]);
  assert.equal(inspected.header, 2);
  const { fields, issues } = mapProtocolSheet(workbook[1], '输入.xlsx', 2, inspected.mapping, 'EE 01');
  assert.deepEqual(issues, []);
  assert.deepEqual(fields.map(f => f.name), ['类型标识','保留','状态','状态 [5]','计数']);
  assert.deepEqual(fields.map(f => f.fixed_value), ['EE01', 'AABB', undefined, undefined, '0']);
  assert.equal(fields[2].input_type, '对查值');
  assert.equal(fields[2].definition_default, 1);
  assert.equal(fields[3].byte_order, 'little');
  assert.equal(fields[3].required, false);
  assert.equal(fields[3].metadata.source_sheet, '指令');
  const definition = importProtocolDraft(template, fields, 'NEW', '导入', '');
  assert.equal(definition.parameters.length, 22);
  assert.equal(definition.parameters[16].checksum.algorithm, 'ck1_ck2');
  assert.equal(definition.metadata.pad_payload_to_even, true);
  assert.deepEqual(definition.format, definition.command_packet_template.compiled_format);
  assert.equal(definition.generator_type, 'normal');
  assert.equal(definition.parameters.some((p: any) => p.name === '示例业务字段'), false);
  const initial = createProtocolDraft({ resourceId: 'demo', version: 'v1', commands: [] });
  const draft = addCommand(initial, definition);
  assert.equal(draft.dirty, true);
  assert.equal(initial.commands.length, 0);
  assert.throws(() => addCommand(draft, definition), /重复/);
});

test('manual sheet selection and invalid values give per-row issues without silently guessing field types', () => {
  const sheet = new ExcelJS.Workbook().addWorksheet('工位');
  sheet.addRow(['标题']);
  sheet.addRow(['代号','格式','取值']);
  sheet.addRow(['坏类型','错误','1']);
  sheet.addRow(['溢出','uint8','256']);
  sheet.addRow(['坏常量','原码','ABC']);
  sheet.addRow(['公式','uint16',{ formula: '1+1' }]);
  const inspected = inspectHeader(sheet, 2);
  assert.equal(inspected.header, 2);
  assert.throws(() => mapProtocolSheet(sheet, '', 2, inspected.mapping, ''), /请选择/);
  assert.throws(() => mapProtocolSheet(sheet, '', 2, { name: 1, type: 1 }, ''), /同一列/);
  const result = mapProtocolSheet(sheet, '', 2, { name: 1, type: 2, fixed: 3 }, '');
  assert.equal(result.issues.length, 4);
  assert.match(result.issues[0], /第 3 行/);
  assert.match(result.issues[1], /超出/);
  assert.match(result.issues[2], /完整字节/);
  assert.match(result.issues[3], /公式/);
});

test('layout reuse preserves explicit constants, excludes source business fields and never mutates original', () => {
  const source = { ...template, parameters: [...template.parameters, {
    name: '协议末尾', input_mode: 'fixed', fixed_value: 'AA', metadata: { shared_packet_field: true, packet_position: 'suffix' },
  }], metadata: { parameter_injection: true }, generator_type: 'memory_dump' };
  const definition = importProtocolDraft(template, [{ name: '表中内容' }], 'ID', '导入', '分类', source);
  assert.equal(definition.metadata.parameter_injection, undefined);
  assert.deepEqual(definition.parameters.slice(-2).map((f: any) => f.name), ['表中内容','协议末尾']);
  assert.equal(definition.parameters.length, 19);
  assert.throws(() => importProtocolDraft(template, [{ name: '协议末尾' }], 'ID', '导入', '分类', source), /重名/);
  assert.equal(source.parameters.at(-1)?.name, '协议末尾');
});

test('enum defaults retain numeric zero and raw choices preserve leading zero bytes', () => {
  const sheet = new ExcelJS.Workbook().addWorksheet('配置');
  sheet.addRow(['参数名称', '参数类型', '初始值', '取值含义']);
  sheet.addRow(['开关', 'uint8', '关', '0:关；1:开']);
  sheet.addRow(['组合', '原码', '模式一', '0001:模式一；0002:模式二']);
  const { fields, issues } = mapProtocolSheet(sheet, '设置.xlsx', 1, inspectHeader(sheet).mapping, '');
  assert.deepEqual(issues, []);
  assert.equal(fields[0].definition_default, 0);
  assert.equal(fields[0].input_options[0].value, 0);
  assert.equal(fields[1].input_type, '指令组合');
  assert.equal(fields[1].definition_default, '0001');
});


function reference(id: string, address = 0x0418) {
  const command = importProtocolDraft(template, [{ name: id + '参数' }], id, id, '', undefined, { destination_address: address });
  for (const field of command.parameters) {
    if (field.packet_role) field.input_mode = field.initial_value == null ? 'fixed' : 'parameter';
  }
  return command;
}

test('XLSX prefers current, recent, then only applicable layout, ignoring duplicate payloads and invalid references', () => {
  const current = reference('current'), same = reference('same'), recent = reference('recent', 0x0420);
  const commands = [same, recent, current];
  const result = xlsxPacketChoices(commands, 'current', 'recent');
  assert.deepEqual(result.choices.map(c => c.command_id), ['current', 'recent']);
  assert.equal(result.selected, 'current');
  assert.equal(xlsxPacketChoices(commands, '', 'recent').selected, 'recent');
  assert.equal(xlsxPacketChoices(commands, '').selected, '');
  const broken = reference('broken');
  broken.parameters.shift();
  const ineligible = [broken, { ...recent, enabled: false }, { ...recent, binary_passthrough: true },
    { ...recent, generator_type: 'memory_write' }, { ...recent, metadata: { telemetry_replacement: true } }];
  assert.equal(xlsxPacketChoices([...ineligible, current], 'broken', 'recent').selected, 'current');
  assert.deepEqual(xlsxPacketChoices(ineligible, 'recent').choices, []);
});

test('XLSX inherits ZLQ initial values, explicit empty choices and checksum, applying only validated HEX edits', () => {
  const command = reference('source');
  const field = (cmd: typeof command, role: string) => cmd.parameters.find((p: any) => p.packet_role === role);
  const address = field(command, 'destination_address');
  assert.deepEqual(address.input_options.map((o: any) => o.value), [0x0404, 0x0418, 0x0420]);
  address.input_options = [];
  address.metadata = { destination_options_configured: true };
  command.interface_id = 'original-interface';
  command.metadata.parameter_injection = true;
  field(command, 'packet_checksum').checksum.algorithm = 'sum';
  const [source] = xlsxPacketChoices([command], 'source').choices;
  const apply = (overrides = {}) => importProtocolDraft(template, [{ name: '新字段' }], 'new', '新指令', '', source, overrides);
  assert.equal(field(apply(), 'destination_address').initial_value, 0x0418);
  const edited = apply({ destination_address: 0x0420, service_type: 0 });
  assert.equal(field(edited, 'destination_address').initial_value, 0x0420);
  assert.deepEqual(field(edited, 'destination_address').input_options, []);
  assert.equal(field(edited, 'service_type').initial_value, 0);
  assert.deepEqual(field(edited, 'service_subtype').input_options.map((o: any) => o.value), [3,4]);
  assert.equal(field(edited, 'packet_checksum').checksum.algorithm, 'sum');
  assert.equal(edited.metadata.xlsx_packet_reference, 'source');
  assert.equal(edited.metadata.parameter_injection, undefined);
  assert.equal(edited.interface_id, undefined);
  assert.deepEqual(edited.parameters.filter((p: any) => !p.packet_role).map((p: any) => p.name), ['新字段']);
  assert.equal(address.initial_value, 0x0418);
  assert.throws(() => apply({ destination_address: 65536 }), /十六进制/);
  assert.throws(() => apply({ service_type: '' }), /十六进制/);
});

test('XLSX reuses TW2 headers and shared prefix without copying the source payload or ZLQ fields', () => {
  const standard = { command_id: 'STD', name: '标准', packet_format: 'tw2',
    format: { include_header: true, packet_id: 'AA BB', packet_control: '00 12', packet_type: '0A' },
    parameters: [{ name: '常量', input_mode: 'fixed', fixed_value: 'AA', metadata: { shared_packet_field: true } }, { name: '原数据' }] };
  const [source] = xlsxPacketChoices([standard], 'STD').choices;
  const result = importProtocolDraft(template, [{ name: '新数据' }], 'new', '导入', '', source);
  assert.equal(result.packet_format, 'tw2');
  assert.equal(result.command_packet_template.compiled_format.packet_id, 'AA BB');
  assert.deepEqual(result.parameters.map((p: any) => p.name), ['常量', '新数据']);
  assert.equal(result.metadata.pad_payload_to_even, false);
});

test('XLSX retains a legacy named destination as a numeric initial without changing its source', () => {
  const source = reference('legacy');
  const address = source.parameters.find((field: any) => field.packet_role === 'destination_address');
  address.initial_value = '综2';
  const choices = xlsxPacketChoices([source], 'legacy');
  assert.equal(choices.selected, 'legacy');
  const copy = importProtocolDraft(template, [{ name: 'value' }], 'copy', 'copy', '', choices.choices[0]);
  assert.equal(copy.parameters.find((field: any) => field.packet_role === 'destination_address').initial_value, 0x0418);
  assert.equal(address.initial_value, '综2');
});

test('XLSX custom payloads do not inherit ZLQ headers, implicit checksums or scene bindings', () => {
  const source = { command_id: 'plain', name: '空白', packet_format: 'custom',
    format: { packet_format: 'custom', include_header: false, checksum_bytes: 0, auto_reserve: false },
    parameters: [{ name: '原数据' }] };
  const { choices } = xlsxPacketChoices([source, { ...source, command_id: 'scene', metadata: { scene_template: true } }], 'scene');
  assert.deepEqual(choices.map(c => c.command_id), ['plain']);
  for (const layout of [choices[0]!, { ...source, command_id: '' }]) {
    const result = importProtocolDraft(template, [{ name: '新数据' }], 'new', '导入', '', layout);
    assert.equal(result.packet_format, 'custom');
    assert.equal(result.command_packet_template.compiled_format.checksum_bytes, 0);
    assert.equal(result.format.include_header, false);
    assert.deepEqual(result.parameters.map((p: any) => p.name), ['新数据']);
    assert.equal(result.metadata.xlsx_packet_reference, layout.command_id || undefined);
  }
});
