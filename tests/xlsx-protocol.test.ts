import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { addCommand, createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { importProtocolDraft, inspectHeader, mapProtocolSheet, openProtocolWorkbook } from '../packages/vtsuite-telecommand-ui/src/xlsx-protocol.js';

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
