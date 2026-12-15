import type ExcelJS from 'exceljs';
import type { DynamicsRow, DynamicsWorkbook } from './dynamics-workbook.js';
import { maxObdPayloadBytes } from './dynamics-frames.js';

export interface SimulatorWorkbook extends DynamicsWorkbook {
  connection?: { host: string; port: string };
}

// In the original OBD workbook C2:C3 belong to a separate connection operation.
// They survive a workbook round trip but are never part of the scene payload.
const groupName = '模拟源';
const header = [0xeb, 0x90, 0x14, 0x6f];
const widths = new Map([['时间', 1], ['int16', 2], ['int', 4], ['double', 8], ['flaot', 4]]);
function fieldType(text: string) {
  const type = text.trim().toLowerCase();
  // GetobdbytesMeth only recognizes this legacy spelling on re-import.
  return type === 'float' ? 'flaot' : type;
}

function readCell(cell: ExcelJS.Cell): string {
  let value = cell.value;
  if (value && typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    if (value.result == null) throw Error(cell.address + ' 公式缺少缓存，请在 Excel 中计算并保存。');
    value = value.result;
  }
  if (value == null) return '';
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map(p => p.text).join('').trim();
    if ('text' in value) return value.text.trim();
    throw Error(cell.address + ' 需要文本或数值。');
  }
  return String(value).trim();
}

function numericValue(row: DynamicsRow) {
  const type = fieldType(row.type);
  if (!widths.has(type)) throw Error('不支持的模拟源类型 ' + row.type);
  const text = String(row.value ?? '').trim() || '0';
  const value = Number(text);
  if (type === 'double' || type === 'flaot') {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)
      || !Number.isFinite(type === 'double' ? value : Math.fround(value))) throw Error('需要有效的有限浮点数');
  } else {
    const [lo, hi] = type === '时间' ? [0, 255] : type === 'int16' ? [-32768, 32767] : [-2147483648, 2147483647];
    if (!/^[+-]?\d+$/.test(text) || value < lo || value > hi) throw Error('需要 ' + lo + ' 至 ' + hi + ' 的整数');
  }
  return value;
}

export function validateSimulatorValue(row: DynamicsRow): string {
  try { numericValue(row); return ''; }
  catch (error) { return (error as Error).message; }
}

export async function readSimulatorWorkbook(bytes: Uint8Array): Promise<SimulatorWorkbook> {
  const { default: Excel } = await import('exceljs');
  const workbook = new Excel.Workbook();
  await workbook.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = workbook.worksheets.find(item => item.name.toLowerCase() === 'sheet1');
  if (!sheet) throw Error('模拟源场景文件需要 Sheet1 工作表。');
  const connection = { host: readCell(sheet.getCell('C2')), port: readCell(sheet.getCell('C3')) };
  if (!/^\d+$/.test(connection.port) || Number(connection.port) > 65535)
    throw Error('模拟源工作表 C3 的端口号无效。');
  const rows: DynamicsRow[] = [];
  let offset = header.length;
  sheet.eachRow((line, i) => {
    if (i < 4) return;
    const name = readCell(line.getCell(1));
    const type = fieldType(readCell(line.getCell(2)));
    const value = readCell(line.getCell(3));
    if (!name && !type && !value) return;
    const size = widths.get(type);
    if (!size) throw Error('模拟源第 ' + i + ' 行的参数类型无效 ' + type);
    const row: DynamicsRow = { index: rows.length + 1, name: name || '字段 ' + (rows.length + 1), type, value, offset,
      group: groupName, note: '', unit: '', options: [] };
    const error = validateSimulatorValue(row);
    if (error) throw Error('模拟源第 ' + i + ' 行 ' + row.name + ' ' + error);
    rows.push(row);
    offset += size;
    if (offset + 2 > maxObdPayloadBytes) throw Error('模拟源场景超过单个报文的长度上限。');
  });
  if (!rows.length) throw Error('模拟源工作表第 4 行起没有场景参数。');
  return { totalBytes: offset + 2, rows, connection };
}

export function encodeSimulatorPayload(book: SimulatorWorkbook): Uint8Array {
  if (!book.rows.length || !Number.isSafeInteger(book.totalBytes) || book.totalBytes <= 6
      || book.totalBytes > maxObdPayloadBytes || book.partial) throw Error('模拟源场景长度无效或缺少参数。');
  const payload = new Uint8Array(book.totalBytes);
  const view = new DataView(payload.buffer);
  payload.set(header);
  let pos = header.length;
  for (const row of book.rows) {
    const type = fieldType(row.type);
    const size = widths.get(type);
    if (!size || pos !== row.offset || pos + size > payload.length - 2)
      throw Error('模拟源参数 ' + row.name + ' 类型、位置或长度不匹配。');
    const error = validateSimulatorValue(row);
    if (error) throw Error(row.name + ' ' + error);
    const value = numericValue(row);
    switch (type) {
      case '时间': view.setUint8(pos, value); break;
      case 'int16': view.setInt16(pos, value, true); break;
      case 'int': view.setInt32(pos, value, true); break;
      case 'flaot': view.setFloat32(pos, value, true); break;
      case 'double': view.setFloat64(pos, value, true); break;
    }
    pos += size;
  }
  if (pos + 2 !== payload.length) throw Error('模拟源场景字段总长度与报文长度不一致。');
  let sum = 0;
  for (const byte of payload.subarray(0, pos)) sum += byte;
  view.setUint16(pos, sum & 0xffff, true);
  return payload;
}

// The real sheet contains several identically named reserved fields. Match on
// occurrence and byte position, never on name alone, and keep the base endpoint.
export function mergeSimulatorWorkbook(base: SimulatorWorkbook, scene: SimulatorWorkbook, group?: string): SimulatorWorkbook {
  if (group && group !== groupName) throw Error('模拟源场景没有该分组。');
  if (base.totalBytes !== scene.totalBytes || base.rows.length !== scene.rows.length || scene.partial)
    throw Error('模拟源场景与底表的字段数量或总长度不匹配。');
  const rows = base.rows.map((row, index) => {
    const source = scene.rows[index];
    if (row.name !== source.name || fieldType(row.type) !== fieldType(source.type) || row.offset !== source.offset)
      throw Error('模拟源场景第 ' + (index + 4) + ' 行与底表布局不匹配。');
    return { ...row, value: source.value };
  });
  const merged = { ...base, rows };
  encodeSimulatorPayload(merged);
  return merged;
}

export async function writeSimulatorWorkbook(book: SimulatorWorkbook, group?: string): Promise<Uint8Array> {
  if (group && group !== groupName) throw Error('模拟源场景没有该分组。');
  encodeSimulatorPayload(book);
  const { default: Excel } = await import('exceljs');
  const workbook = new Excel.Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(['参数名称', '参数类型', '参数值']);
  sheet.addRow(['ip地址', 'string', book.connection?.host ?? '']);
  sheet.addRow(['端口号', 'int', book.connection?.port ?? '0']);
  for (const row of book.rows) sheet.addRow([row.name, fieldType(row.type), row.value]);
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.getRow(1).font = { bold: true };
  [36, 16, 28].forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}
