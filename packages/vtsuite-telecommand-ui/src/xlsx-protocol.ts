import type ExcelJS from 'exceljs';
import { numericTypes, wireTypeName } from './field-rules.js';
import { reusePacketLayout, vtcPacketDefaults, type PacketParameter } from './packet-format.js';
import { normalizeType, parseOptions } from './parameter-table.js';
import { chunkCommandChanges, type CommandDefinition } from './protocol-draft.js';

export const columnNames = {
  name: ['参数名称', '名称', '字段名称', 'name', 'parameter'],
  type: ['数据类型', '参数类型', '类型', 'type', 'datatype'],
  initial: ['初始值', '输入数据', '初始化值', '默认值', '值', 'input', 'value'],
  fixed: ['固定值', '固定HEX', '常量', 'fixedvalue', 'constant'],
  order: ['字节序', '端序', 'endianness', 'byteorder'],
  options: ['取值含义', '对查值', '枚举', 'options'],
  unit: ['单位', '量纲', 'unit'],
  required: ['必填', '是否必填', 'required'],
  output: ['工程值', '输出值/工程值', '输出值', 'output', 'engineeringvalue'],
  remark: ['备注', '数据说明', '说明', 'remark', 'description'],
};
export type ColumnKey = keyof typeof columnNames;
export const keys = Object.keys(columnNames) as ColumnKey[];
export type ColumnMap = Partial<Record<ColumnKey, number>>;
const token = (text: string) => text.toLowerCase().replace(/[\s_/／-]/g, '');
const alias = new Map(keys.flatMap(key => columnNames[key].map(title => [token(title), key] as const)));

export async function openProtocolWorkbook(file: Blob) {
  const { default: Excel } = await import('exceljs');
  const book = new Excel.Workbook();
  await book.xlsx.load(await file.arrayBuffer());
  if (!book.worksheets.length) throw new Error('工作簿中没有可读取的工作表。');
  return book.worksheets;
}

export function inspectHeader(sheet: ExcelJS.Worksheet, requestedRow?: number) {
  const rows: number[] = [];
  let detected = 0;
  const columns = new Set<number>();
  function detect(row: ExcelJS.Row) {
    const map: ColumnMap = {};
    row.eachCell((cell, column) => {
      const key = alias.get(token(cell.text));
      if (key && !map[key]) map[key] = column;
    });
    return map;
  }
  sheet.eachRow((row, index) => {
    rows.push(index);
    if (!detected) {
      const map = detect(row);
      if (map.name && map.type) detected = index;
    }
    if (index >= (requestedRow ?? detected)) row.eachCell((_, col) => columns.add(col));
  });
  const header = requestedRow ?? (detected || rows[0]);
  if (!header || !rows.includes(header)) throw new Error('工作表为空或表头行不存在。');
  const row = sheet.getRow(header);
  return { header, mapping: detect(row), columns: [...columns].sort((a,b) => a-b).map(index => ({
    index, title: row.getCell(index).text.trim() || '未命名列',
  })) };
}

function readCell(cell: ExcelJS.Cell): string {
  let value = cell.value;
  if (value == null) return '';
  if (typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    if (value.result == null) throw new Error(cell.address + ' 公式缺少缓存，请先用 Excel 计算后保存。');
    value = value.result;
  }
  if (typeof value === 'object') {
    if ('error' in value) throw new Error(cell.address + ' 含 Excel 错误。');
    if ('richText' in value) return value.richText.map(part => part.text).join('').trim();
    if ('text' in value) return value.text.trim();
    throw new Error(cell.address + ' 请使用文本或数值。');
  }
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new Error(cell.address + ' 整数可能丢失精度，请使用文本。');
  }
  return String(value).trim();
}

function hex(text: string) {
  const value = text.replace(/\s+/g, '').replace(/0x/ig, '');
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) throw new Error('HEX 必须由完整字节组成。');
  return value.toUpperCase();
}
function typeName(text: string) {
  if (/^(原码|raw|hex|固定hex)$/i.test(text)) return '原码';
  const type = wireTypeName(text.replace(/^sint8$/i, 'sint08'));
  return numericTypes.includes(type) ? type : wireTypeName(normalizeType(text));
}
function checkValue(text: string, type: string) {
  if (type === '原码') return hex(text);
  if (type.startsWith('float')) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ||
        !Number.isFinite(type === 'float32' ? Math.fround(Number(text)) : Number(text))) throw new Error('无效的浮点数 ' + text);
    return text;
  }
  if (!/^[+-]?(?:\d+|0x[0-9a-f]+)$/i.test(text)) throw new Error('无效的整数 ' + text);
  const n = BigInt(text.replace(/^[+-]/, '')) * (text.startsWith('-') ? -1n : 1n);
  const signed = type.startsWith('sint');
  const limit = 1n << BigInt(Number(type.slice(-2)) - (signed ? 1 : 0));
  if (n < (signed ? -limit : 0n) || n >= limit) throw new Error(text + ' 超出 ' + type + ' 范围。');
  return text;
}

export function mapProtocolSheet(sheet: ExcelJS.Worksheet, filename: string, header: number, mapping: ColumnMap, prefix: string) {
  if (!mapping.name || !mapping.type) throw new Error('请选择参数名称和数据类型对应的列。');
  const mapped = keys.filter(k => mapping[k]);
  if (new Set(mapped.map(key => mapping[key])).size !== mapped.length) throw new Error('同一列不能映射到多个字段。');
  const names = new Set<string>(), fields: PacketParameter[] = [], issues: string[] = [];
  if (prefix.trim()) {
    names.add('类型标识');
    fields.push({ name: '类型标识', input_type: '原码', input_mode: 'fixed', output_type: '值', fixed_value: hex(prefix), byte_order: 'big', required: true });
  }
  sheet.eachRow((row, index) => {
    if (index <= header) return;
    try {
      const read = (key: ColumnKey) => mapping[key] ? readCell(row.getCell(mapping[key]!)) : '';
      if (!mapped.some(key => read(key))) return;
      const display = read('name');
      if (!display) throw new Error('参数名称为空。');
      let name = display;
      if (names.has(name)) name += ' [' + index + ']';
      while (names.has(name)) name += '_';
      names.add(name);
      const fixed = read('fixed');
      const type = typeName(read('type') || (fixed ? '原码' : ''));
      const order = token(read('order')), required = token(read('required'));
      if (!['', 'big', 'be', '大端', '大端序', 'little', 'le', '小端', '小端序'].includes(order)) throw new Error('无法识别字节序 ' + order);
      const optional = ['否', '可选', 'false', 'no', '0', 'n', '×'].includes(required);
      if (!optional && !['', '是', '必填', 'true', 'yes', '1', 'y', '√'].includes(required)) throw new Error('无法识别必填值 ' + required);
      const optionText = read('options');
      const options = parseOptions(optionText, type === '原码' ? 'raw' : type);
      if (optionText && options.length !== optionText.split(/[;；\n]/).filter(part => part.trim()).length) {
        throw new Error('请用“值：含义”逐行填写枚举，或取消此列映射。');
      }
      const lookup = options.length > 0 && !fixed;
      // Native treats a string in 对查值 as a label. Store numeric defaults
      // in the same representation as their options, including zero.
      const normalize = (value: string) => {
        const checked = checkValue(value, type);
        if (!lookup || type === '原码') return checked;
        const n = checked.startsWith('-') ? -Number(checked.slice(1)) : Number(checked.replace(/^\+/, ''));
        if (!type.startsWith('float') && !Number.isSafeInteger(n)) throw new Error('枚举值超出安全整数范围。');
        return n;
      };
      const choices = options.map(o => ({ label: o.label, value: normalize(o.value) }));
      if (new Set(choices.map(o => o.label)).size !== choices.length) throw new Error('枚举含义重复。');
      const value = fixed || read('initial');
      const input = value ? normalize(options.find(option => option.label === value)?.value ?? value) : '';
      if (lookup && value && !choices.some(o => o.value === input)) throw new Error('初始值不在已定义的枚举中。');
      fields.push({
        name, input_type: lookup ? (type === '原码' ? '指令组合' : '对查值') : type,
        input_mode: fixed ? 'fixed' : type === '原码' && !lookup ? 'raw' : 'parameter', output_type: type === '原码' ? '值' : type,
        ...(fixed ? { fixed_value: input } : value ? { input_value: input, definition_default: input } : {}),
        byte_order: ['little', 'le', '小端', '小端序'].includes(order) ? 'little' : 'big',
        required: !optional, unit: read('unit'), remark: read('remark'), output_value: read('output'), input_options: lookup ? choices : [],
        metadata: { source_file: filename, source_sheet: sheet.name, source_row: index, xlsx_display_name: display },
      });
    } catch (err) { issues.push(sheet.name + ' 第 ' + index + ' 行 · ' + (err as Error).message); }
  });
  if (!issues.length && fields.length === Number(!!prefix.trim())) throw new Error('表头下没有可导入字段。');
  return { fields, issues };
}

export function importProtocolDraft(template: CommandDefinition, fields: PacketParameter[], commandId: string,
  name: string, category: string, source?: CommandDefinition): CommandDefinition {
  if (!commandId.trim() || !name.trim()) throw new Error('请填写指令 ID 和名称。');
  const candidate = { ...structuredClone(template), generator_type: 'normal', parameters: fields,
    command_id: commandId.trim(), name: name.trim(), category: category.trim() || '未分类' };
  if (source && source.packet_format !== 'zlq') throw new Error('请选择 ZLQ 报文配置。');
  const layout = reusePacketLayout(candidate, source ?? {
    packet_format: 'zlq', parameters: vtcPacketDefaults(template.parameters, 'normal'),
    format: { ...template.format, fixed_length: false, auto_reserve: false, fill_byte: 'AA' },
    metadata: { pad_payload_to_even: true },
  });
  const definition = { ...candidate, ...layout,
    command_packet_template: { ...template.command_packet_template, compiled_format: structuredClone(layout.format) } };
  chunkCommandChanges([{ commandId: candidate.command_id, definition }]);
  return definition;
}
