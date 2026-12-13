import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import lockfile from 'proper-lockfile';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { normalizeType, parameterValue, parseOptions, resolveInitial, type ParameterDefinition, type TableInfo, type TableReview } from './parameter-table.js';

interface Table extends TableInfo { schemaVersion: 1; modelId: string; rows: ParameterDefinition[] }
interface Candidate { modelId: string; file: string; token: string; filename: string; workbook: ExcelJS.Workbook; sheet: string; rows: ParameterDefinition[]; expires: number }
type Scope = Pick<NativeModelScope, 'modelId' | 'rootPath'>;

function cellText(cell: ExcelJS.Cell) {
  let value = cell.value;
  if (value == null) return '';
  if (typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    if (value.result == null) throw new Error(cell.address + ' 公式无缓存，请用 Excel 计算后保存');
    value = value.result;
  }
  if (typeof value === 'object' && 'error' in value) throw new Error(cell.address + ' 包含 Excel 错误');
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value))
    throw new Error(cell.address + ' 整数精度不可靠，请使用文本单元格');
  if (typeof value === 'object' && 'richText' in value) return value.richText.map(item => item.text).join('').trim();
  if (typeof value === 'object' && 'text' in value) return value.text.trim();
  return String(value).trim();
}

export function readParameterSheet(sheet: ExcelJS.Worksheet) {
  let header = new Map<string, number>();
  const rows: ParameterDefinition[] = [];
  sheet.eachRow((row, index) => {
    if (!header.size) {
      const columns = new Map<string, number>();
      row.eachCell((cell, column) => columns.set(cell.text.trim(), column));
      if (columns.has('参数类型') && (columns.has('参数名称') || columns.has('名称')) && columns.has('参数编码')) header = columns;
      return;
    }
    const read = (...keys: string[]) => {
      for (const key of keys) {
        const col = header.get(key);
        if (col) { const text = cellText(row.getCell(col)); if (text) return text; }
      }
      return '';
    };
    try {
      const name = read('参数名称', '名称');
      if (!name) return;
      const code = read('参数编码').replace(/^0x/i, '').replace(/h$/i, '').toUpperCase();
      if (!/^[\dA-F]{1,4}$/.test(code)) throw new Error(name + ' 需要 2 字节十六进制参数编码');
      const type = normalizeType(read('参数类型'));
      const order = read('字节序', '端序').toLowerCase();
      const little = ['little','le','小端','小端序'].includes(order);
      if (!little && !['','big','be','大端','大端序'].includes(order)) throw new Error('无法识别字节序 ' + order);
      const field: ParameterDefinition = {
        row: index, name, type, little, code: code.padStart(4, '0'), symbol: read('变量符号', '符号'),
        variable: read('应用软件变量名'), group: read('分组信息', '分组'), unit: read('量纲', '单位'),
        description: read('数据说明', '说明'), initial: read('初始化值', '初始值', '值'),
        options: parseOptions(read('取值含义'), type),
      };
      if (field.initial) parameterValue(field, resolveInitial(field));
      for (const option of field.options) parameterValue(field, option.value);
      rows.push(field);
    } catch (error) { throw new Error(sheet.name + ' 第 ' + index + ' 行：' + (error as Error).message); }
  });
  if (!header.size) throw new Error('找不到包含参数名称、参数编码、参数类型的表头');
  if (!rows.length) throw new Error('当前工作表没有可导入的参数');
  return rows;
}

async function statOptional(file: string) {
  try { return await lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
async function cacheFile(scope: Scope) {
  if (!scope.rootPath) throw new Error('请先为当前型号设置主目录');
  const directory = path.join(await realpath(scope.rootPath), '.vtsuite');
  const info = await statOptional(directory);
  if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new Error('型号配置目录必须是普通目录');
  return path.join(directory, 'parameter-table.json');
}
function summarize(table: Table): TableInfo {
  const { filename, sheet, revision, count, importedAt } = table;
  return { filename, sheet, revision, count, importedAt };
}
function review(candidate: Candidate, sheet: ExcelJS.Worksheet): TableReview {
  candidate.sheet = sheet.name;
  candidate.rows = [];
  let issue: string | undefined;
  try { candidate.rows = readParameterSheet(sheet); }
  catch (error) { issue = (error as Error).message; }
  return { token: candidate.token, filename: candidate.filename, sheets: candidate.workbook.worksheets.map(s => s.name),
    sheet: sheet.name, count: candidate.rows.length, sample: candidate.rows.slice(0, 4), ...(issue ? { issue } : {}) };
}

// Per-gateway state. The picker grants one immutable import snapshot; clients cannot pass an arbitrary file path.
export class ParameterTableStore {
  private candidate?: Candidate;
  private cache?: { file: string; stamp: string; table: Table };
  private async load(modelId: string, file: string) {
    const info = await statOptional(file);
    if (!info) return undefined;
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('参数总表缓存必须是普通文件');
    const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/');
    if (this.cache?.file === file && this.cache.stamp === stamp && this.cache.table.modelId === modelId) return this.cache.table;
    const table = JSON.parse(await readFile(file, 'utf8')) as Table;
    if (table.modelId !== modelId) throw new Error('总表属于其他型号，请检查型号主目录');
    if (table.schemaVersion !== 1 || !table.revision || !Array.isArray(table.rows) || table.rows.length !== table.count)
      throw new Error('参数总表缓存无效，原文件已保留');
    this.cache = { file, stamp, table };
    return table;
  }

  async request(scope: Scope, args: Record<string, unknown>, signal: AbortSignal, pick: () => Promise<string | null>) {
    signal.throwIfAborted();
    const { modelId } = scope, file = await cacheFile(scope);
    if (this.candidate && this.candidate.expires <= Date.now()) this.candidate = undefined;
    if (args.action === 'search') {
      const table = await this.load(modelId, file);
      if (!table) return { status: 'OK', info: null, rows: [], total: 0 };
      const terms = String(args.query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      const matches = terms.length ? table.rows.filter(row => {
        const text = [row.name, row.symbol, row.variable, row.group, '0x' + row.code].join(' ').toLowerCase();
        return terms.every(term => text.includes(term));
      }) : table.rows;
      const start = Math.max(0, Math.floor(Number(args.offset) || 0));
      return { status: 'OK', info: summarize(table), rows: matches.slice(start, start + 60), total: matches.length };
    }
    if (args.action === 'pick') {
      const source = await pick();
      if (!source) return { status: 'OK', cancelled: true };
      if (!/\.xlsx$/i.test(source) || path.basename(source).startsWith('~$')) throw new Error('请选择有效的 XLSX 参数总表');
      const stat = await lstat(source);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('请选择普通 XLSX 文件');
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(source);
      signal.throwIfAborted();
      if (!workbook.worksheets.length) throw new Error('工作簿不含工作表');
      this.candidate = { modelId, file, token: randomUUID(), filename: path.basename(source), workbook,
        sheet: '', rows: [], expires: Date.now() + 600_000 };
      return { status: 'OK', review: review(this.candidate, workbook.worksheets[0]) };
    }
    const candidate = this.candidate;
    if (!candidate || candidate.token !== args.token || candidate.modelId !== modelId || candidate.file !== file)
      throw new Error('导入预览已失效，请重新选择参数总表');
    if (args.action === 'cancel') { this.candidate = undefined; return { status: 'OK' }; }
    if (args.action === 'review') {
      const sheet = candidate.workbook.worksheets.find(item => item.name === args.sheet);
      if (!sheet) throw new Error('找不到所选工作表');
      return { status: 'OK', review: review(candidate, sheet) };
    }
    if (args.action !== 'commit' || args.sheet !== candidate.sheet || !candidate.rows.length) throw new Error('请先预览有效的工作表');
    const table: Table = {
      schemaVersion: 1, modelId, filename: candidate.filename, revision: randomUUID(), importedAt: new Date().toISOString(),
      sheet: candidate.sheet, rows: candidate.rows, count: candidate.rows.length,
    };
    await mkdir(path.dirname(file), { recursive: true });
    const release = await lockfile.lock(file, { realpath: false });
    try {
      const current = await this.load(modelId, file);
      if ((current?.revision ?? '') !== args.revision) throw new Error('参数总表已变化，请重新打开后核对');
      const temp = file + '.' + randomUUID() + '.tmp';
      const handle = await open(temp, 'wx');
      try {
        try { await handle.writeFile(JSON.stringify(table), 'utf8'); await handle.sync(); }
        finally { await handle.close(); }
        signal.throwIfAborted();
        if (candidate !== this.candidate || candidate.sheet !== table.sheet) throw new Error('导入预览已变更');
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
      this.candidate = undefined;
      this.cache = undefined;
      return { status: 'OK', info: summarize(table) };
    } finally { await release(); }
  }
}
