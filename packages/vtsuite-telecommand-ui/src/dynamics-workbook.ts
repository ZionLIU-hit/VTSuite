import type ExcelJS from 'exceljs';

export interface DynamicsRow {
  index: number;
  offset: number;
  name: string;
  value: string;
  type: string;
  group: string;
  unit: string;
  note: string;
  options: {value: string; label: string}[];
  alias?: string;
  /** Preserve comments, hexadecimal keys and other text in the enum column. */
  enumText?: string;
}

export interface DynamicsWorkbook {
  totalBytes: number;
  rows: DynamicsRow[];
  /** Single-header controller exports and group extracts must be merged into a base first. */
  partial?: boolean;
}

const columns = ['序号','字节位置','名称','值','枚举值','数据类型','单位','分组名','备注'];
const sizes = new Map(Object.entries({
  BOOL: 1, BYTE: 1, INT16: 2, UINT16: 2, INT32: 4, UINT32: 4, INT64: 8, UINT64: 8, FLOAT: 4, DOUBLE: 8,
}));
const identity = (row: DynamicsRow) => JSON.stringify([row.group, row.name]);
const maxBytes = 16 * 1024 * 1024;

function width(type: string) {
  const size = sizes.get(type.toUpperCase());
  if (!size) throw Error('不支持的数据类型 ' + type);
  return size;
}

function put(row: DynamicsRow, view: DataView, at: number) {
  const type = row.type.toUpperCase(), size = width(type), value = row.value.trim();
  if (!value) throw Error('值不能为空');
  if (type === 'BOOL') {
    if (!/^(true|false|0|1)$/i.test(value)) throw Error('BOOL 只接受 TRUE、FALSE、1 或 0');
    view.setUint8(at, /^(true|1)$/i.test(value) ? 1 : 0);
    return;
  }
  if (type === 'FLOAT' || type === 'DOUBLE') {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) throw Error('请输入十进制数值');
    const number = Number(value);
    const result = type === 'FLOAT' ? Math.fround(number) : number;
    if (!Number.isFinite(result) || (result === 0 && /[1-9]/.test(value.split(/[eE]/)[0])))
      throw Error('超出 ' + type + ' 表示范围');
    if (type === 'FLOAT') view.setFloat32(at, result, true);
    else view.setFloat64(at, result, true);
    return;
  }
  if (!/^[+-]?\d+$/.test(value) || value.length > 64) throw Error(type + ' 需要十进制整数');
  const n = BigInt(value), bits = size * 8;
  const clipped = type.startsWith('INT') ? BigInt.asIntN(bits, n) : BigInt.asUintN(bits, n);
  if (n !== clipped) throw Error('超出 ' + type + ' 取值范围');
  if (size === 8) view.setBigUint64(at, n, true);
  else if (size === 4) view.setUint32(at, Number(n), true);
  else if (size === 2) view.setUint16(at, Number(n), true);
  else view.setUint8(at, Number(n));
}

export function validateDynamicsValue(row: DynamicsRow): string {
  try { put(row, new DataView(new ArrayBuffer(8)), 0); return ''; }
  catch (error) { return (error as Error).message; }
}

function validate(book: DynamicsWorkbook, view?: DataView) {
  if (!Number.isSafeInteger(book.totalBytes) || book.totalBytes <= 0 || book.totalBytes > maxBytes)
    throw Error('字节总数须为 1 至 ' + maxBytes + ' 的整数');
  if (!book.rows.length) throw Error('工作表中没有动力学变量');
  const seen = new Set<string>(), occupied = new Uint8Array(book.totalBytes);
  const scratch = new DataView(new ArrayBuffer(8));
  for (const row of book.rows) {
    try {
      if (!row.group.trim() || !row.name.trim()) throw Error('缺少分组名或变量名');
      if (seen.has(identity(row))) throw Error('同组变量名重复');
      seen.add(identity(row));
      if (!Number.isSafeInteger(row.index) || row.index < 0) throw Error('序号无效');
      const end = row.offset + width(row.type);
      if (!Number.isSafeInteger(row.offset) || row.offset < 0 || end > book.totalBytes) throw Error('字节位置越界');
      for (let i = row.offset; i < end; ++i) {
        if (occupied[i]) throw Error('与其他变量重叠于字节 ' + i);
        occupied[i] = 1;
      }
      put(row, view ?? scratch, view ? row.offset : 0);
    } catch (error) {
      throw Error('序号 ' + row.index + ' · ' + row.group + ' / ' + row.name + ' · ' + (error as Error).message);
    }
  }
}

export function encodeDynamicsPayload(book: DynamicsWorkbook): Uint8Array {
  if (book.partial) throw Error('请先将分组场景合并到完整底表');
  if (!Number.isSafeInteger(book.totalBytes) || book.totalBytes <= 0 || book.totalBytes > maxBytes)
    throw Error('字节总数无效');
  const bytes = new Uint8Array(book.totalBytes);
  validate(book, new DataView(bytes.buffer));
  return bytes;
}

function text(cell: ExcelJS.Cell) {
  let value = cell.value;
  if (value == null) return '';
  if (typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    if (value.result == null) throw Error(cell.address + ' 公式没有缓存结果，请用 Excel 重新计算并保存');
    value = value.result;
  }
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map(r => r.text).join('').trim();
    if ('text' in value) return value.text.trim();
    throw Error(cell.address + ' 需要普通文本或数字');
  }
  return String(value).trim();
}

function position(cell: ExcelJS.Cell) {
  const value = text(cell);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw Error(cell.address + ' 需要非负整数');
  return Number(value);
}

function optionsFor(source: string) {
  const options: DynamicsRow['options'] = [];
  for (const token of source.split(/[;；]/)) {
    const sep = token.search(/[:：]/);
    if (sep < 1) continue;
    const key = token.slice(0, sep).trim(), label = token.slice(sep + 1).trim();
    if (!key || !label) continue;
    const value = /^0x[\da-f]{1,8}$/i.test(key) ? BigInt.asIntN(32, BigInt(key)).toString() : key;
    options.push({value, label});
  }
  return options;
}

function readRow(row: ExcelJS.Row): DynamicsRow {
  const cell = (column: number) => row.getCell(column);
  const type = text(cell(6)).toUpperCase(), enumText = text(cell(5)), alias = text(cell(10));
  const valueCell = cell(4);
  let value = text(valueCell);
  if (/^(?:U?INT64)$/.test(type) && typeof valueCell.result === 'number' && !Number.isSafeInteger(valueCell.result))
    throw Error(valueCell.address + ' 64 位整数可能已丢失精度，请改用文本单元格');
  if (/^(?:U?INT64)$/.test(type) && typeof valueCell.value === 'number' && !Number.isSafeInteger(valueCell.value))
    throw Error(valueCell.address + ' 64 位整数可能已丢失精度，请改用文本单元格');
  // The controller template also uses column E for raw hexadecimal words.
  // Only accept this exact row-local formula, including translated shared formulas.
  if (type === 'INT32' && valueCell.formula?.toUpperCase() === 'HEX2DEC(E' + row.number + ')') {
    if (!/^[\da-f]{1,8}$/i.test(enumText) || Number.parseInt(enumText, 16) !== Number(value))
      throw Error(valueCell.address + ' 公式缓存与相邻十六进制原码不一致，请重新计算');
    value = BigInt.asIntN(32, BigInt(value)).toString();
  }
  return {index: position(cell(1)), offset: position(cell(2)), name: text(cell(3)), value,
    type, group: text(cell(8)), unit: text(cell(7)), note: text(cell(9)), options: optionsFor(enumText),
    ...(alias && {alias}), ...(enumText && {enumText})};
}

export async function readDynamicsWorkbook(bytes: Uint8Array): Promise<DynamicsWorkbook> {
  const {default: Excel} = await import('exceljs');
  const book = new Excel.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = book.worksheets[0];
  if (!sheet) throw Error('未找到工作表');
  const first = sheet.getRow(1), second = sheet.getRow(2);
  if (text(first.getCell(3)) === '功能ID' || text(second.getCell(9)) === '分组标识')
    throw Error('这是主控菜单配置表，请选择神州动力学初始化底表或该底表导出的分组场景');
  const single = text(first.getCell(1)) === columns[0];
  const header = single ? first : second;
  if (!columns.every((title, i) => text(header.getCell(i + 1)) === title))
    throw Error('工作表列名不匹配，需要神州动力学初始化底表或分组场景');
  const partial = single || text(first.getCell(3)) === '分组场景';
  const rows: DynamicsRow[] = [];
  sheet.eachRow((row, i) => {
    if (i <= header.number || !columns.some((_, offset) => row.getCell(offset + 1).value != null)) return;
    rows.push(readRow(row));
  });
  const totalBytes = single ? rows.reduce((n, r) => Math.max(n, r.offset + width(r.type)), 0) : position(first.getCell(2));
  const data = {totalBytes, rows, ...(partial && {partial: true})};
  validate(data);
  return data;
}

export function mergeDynamicsWorkbook(base: DynamicsWorkbook, scene: DynamicsWorkbook, group?: string): DynamicsWorkbook {
  if (base.partial) throw Error('请先选择完整的神州动力学初始化底表');
  validate(base);
  validate(scene);
  const table = new Map(base.rows.map(row => [identity(row), row]));
  const updates = new Map<string, string>();
  for (const row of scene.rows) {
    if (group && row.group !== group) continue;
    const key = identity(row), previous = table.get(key);
    if (!previous) throw Error('底表未找到 ' + row.group + ' / ' + row.name);
    if (previous.type.toUpperCase() !== row.type.toUpperCase()) throw Error(row.group + ' / ' + row.name + ' 数据类型与底表不一致');
    updates.set(key, row.value);
  }
  if (!updates.size) throw Error('所选场景中没有对应分组');
  return {...base, rows: base.rows.map(row => ({...row, value: updates.get(identity(row)) ?? row.value}))};
}

function exportOptions(row: DynamicsRow) {
  if (!row.enumText) return row.options.map(o => o.value + ':' + o.label).join(';');
  if (row.type.toUpperCase() === 'INT32' && /^[\da-f]{1,8}$/i.test(row.enumText)) {
    const word = BigInt.asUintN(32, BigInt(row.value));
    if (word !== BigInt('0x' + row.enumText)) return word.toString(16).toUpperCase().padStart(row.enumText.length, '0');
  }
  return row.enumText;
}

export async function writeDynamicsWorkbook(data: DynamicsWorkbook, group?: string): Promise<Uint8Array> {
  validate(data);
  const rows = group ? data.rows.filter(r => r.group === group) : data.rows;
  if (!rows.length) throw Error('底表中没有指定分组');
  const {default: Excel} = await import('exceljs');
  const book = new Excel.Workbook();
  const sheet = book.addWorksheet('神州动力学初始化', {views:[{state:'frozen', ySplit:2}]});
  // Retain two header rows even for group extracts. The original controller skips both.
  sheet.addRow(['字节总数', data.totalBytes, ...(group || data.partial ? ['分组场景'] : [])]);
  const aliases = rows.some(row => row.alias);
  const header = sheet.addRow(aliases ? [...columns, '用户自定义名称'] : columns);
  header.font = {bold: true};
  [10,13,50,24,38,13,12,28,36,24].forEach((width, i) => { if (i < header.cellCount) sheet.getColumn(i+1).width = width; });
  for (const row of rows) {
    const bool = row.type.toUpperCase() === 'BOOL';
    const value = bool ? (/^(true|1)$/i.test(row.value.trim()) ? 'TRUE' : 'FALSE') : row.value;
    sheet.addRow([row.index,row.offset,row.name,value,exportOptions(row),row.type,row.unit,row.group,row.note,
      ...(aliases ? [row.alias ?? ''] : [])]);
  }
  return new Uint8Array(await book.xlsx.writeBuffer());
}
