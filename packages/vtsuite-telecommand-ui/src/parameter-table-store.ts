import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { spawn } from 'node:child_process';
import { defaultCatalogPath } from '../../vtsuite-library/src/catalog/catalog.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import lockfile from 'proper-lockfile';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { normalizeType, parameterValue, parseOptions, resolveInitial, type ParameterDefinition, type TableInfo, type TableReview } from './parameter-table.js';
import { ParameterCache, cacheFile, type Table } from '../../vtsuite-telecommand/src/parameter-cache.js';
interface Candidate { modelId: string; file: string; source: string; token: string; filename: string; workbook: ExcelJS.Workbook; sheet: string; rows: ParameterDefinition[]; expires: number }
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
      if (type === 'raw') {
        const length = read('原码长度', '原码字节数', '字节长度', '长度（字节）', '长度(字节)', '长度');
        if (length && length !== '/') {
          if (!/^\d+$/.test(length) || Number(length) < 1 || Number(length) > 65522)
            throw new Error('原码长度应为 1–65522 的整数字节数');
          field.rawLength = Number(length);
        }
      }
      if (field.initial) parameterValue(field, resolveInitial(field));
      for (const option of field.options) parameterValue(field, option.value);
      rows.push(field);
    } catch (error) { throw new Error(sheet.name + ' 第 ' + index + ' 行：' + (error as Error).message); }
  });
  if (!header.size) throw new Error('找不到包含参数名称、参数编码、参数类型的表头');
  if (!rows.length) throw new Error('当前工作表没有可导入的参数');
  return rows;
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

async function validSource(source: string) {
  if (!path.isAbsolute(source) || path.extname(source).toLowerCase() !== '.xlsx' || path.basename(source).startsWith('~$'))
    throw new Error('请选择有效的 XLSX 参数总表');
  const stat = await lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('请选择普通 XLSX 文件');
  return realpath(source);
}

async function openWorkbook(source: string) {
  const executable = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
    : process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, [source], { stdio: 'ignore', windowsHide: true, shell: false });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// Per-gateway state. The picker grants one immutable import snapshot; clients cannot pass an arbitrary file path.
export class ParameterTableStore {
  private candidate?: Candidate;
  private readonly reader = new ParameterCache();

  // Only the local picker may grant access to an original workbook. The grant is
  // machine-local, never part of a model, portable snapshot or client input.
  constructor(
    private readonly sourceDirectory = path.join(path.dirname(defaultCatalogPath()), 'parameter-sources'),
    private readonly launch = openWorkbook,
  ) {}

  private sourceFile(file: string, modelId: string) {
    const key = createHash('sha256').update(JSON.stringify([file, modelId])).digest('hex');
    return path.join(this.sourceDirectory, key + '.json');
  }

  private async rememberSource(file: string, table: Table, source: string) {
    const record = this.sourceFile(file, table.modelId);
    const temp = record + '.' + randomUUID() + '.tmp';
    await mkdir(this.sourceDirectory, { recursive: true });
    try {
      await writeFile(temp, JSON.stringify({ revision: table.revision, source }), { flag: 'wx', mode: 0o600 });
      await rename(temp, record);
    } finally { await rm(temp, { force: true }); }
  }

  private async original(file: string, modelId: string, revision: unknown) {
    const table = await this.reader.load(modelId, file);
    if (!table || table.revision !== revision) throw new Error('参数总表已变化，请重新打开后核对');
    try {
      const saved = JSON.parse(await readFile(this.sourceFile(file, modelId), 'utf8'));
      if (saved.revision !== revision || path.basename(saved.source) !== table.filename ||
          await validSource(saved.source) !== saved.source) throw new Error();
      return { source: saved.source as string, sheet: table.sheet };
    } catch { throw new Error('原文件不可用，请重新选择 XLSX。当前总表仍可使用。'); }
  }

  async request(scope: Scope, args: Record<string, unknown>, signal: AbortSignal, pick: () => Promise<string | null>) {
    signal.throwIfAborted();
    const { modelId } = scope, file = await cacheFile(scope);
    if (this.candidate && this.candidate.expires <= Date.now()) this.candidate = undefined;
    if (args.action === 'search') {
      const table = await this.reader.load(modelId, file);
      if (!table) return { status: 'OK', info: null, rows: [], total: 0 };
      const query = String(args.query ?? '').trim();
      const matchesRow = createSearchMatcher(query);
      const matches = query ? table.rows.filter(row => matchesRow(
        [row.name, row.symbol, row.variable, row.group, row.description, row.unit, '0x' + row.code])) : table.rows;
      const start = Math.max(0, Math.floor(Number(args.offset) || 0));
      return { status: 'OK', info: summarize(table), rows: matches.slice(start, start + 60), total: matches.length };
    }
    if (args.action === 'open_source') {
      const { source } = await this.original(file, modelId, args.revision);
      signal.throwIfAborted();
      try { await this.launch(source); }
      catch { throw new Error('无法打开原文件，请检查 XLSX 默认应用。'); }
      return { status: 'OK', opened: true };
    }
    if (args.action === 'pick' || args.action === 'refresh') {
      const prior = args.action === 'refresh' ? await this.original(file, modelId, args.revision) : null;
      const picked = prior ? prior.source : await pick();
      if (!picked) return { status: 'OK', cancelled: true };
      const source = await validSource(picked);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(source);
      signal.throwIfAborted();
      if (!workbook.worksheets.length) throw new Error('工作簿不含工作表');
      // An explicit refresh is bound to the previously selected sheet. A
      // different workbook may need a new sheet choice, even if only one
      // sheet remains. Never silently switch sheets when a name disappears.
      const current = prior ?? (args.replaceCurrent === true ? await this.reader.load(modelId, file) : undefined);
      signal.throwIfAborted();
      this.candidate = { modelId, file, source, token: randomUUID(), filename: path.basename(source), workbook,
        sheet: '', rows: [], expires: Date.now() + 600_000 };
      const previous = current && workbook.worksheets.find(row => row.name === current.sheet);
      const preview = review(this.candidate, previous || workbook.worksheets[0]);
      if (prior && !previous) {
        this.candidate.rows = [];
        preview.sheet = '';
        preview.issue = '原工作表已更名或删除，请重新选择工作表。';
      }
      const unambiguous = prior ? !!previous : workbook.worksheets.length === 1 && (!current || !!previous);
      if (args.replaceCurrent !== true || !unambiguous || preview.issue || !preview.count)
        return { status: 'OK', review: preview };
      // Use the same guarded atomic commit as a manually confirmed preview.
      args = { action: 'commit', token: preview.token, sheet: preview.sheet, revision: args.revision };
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
      const current = await this.reader.load(modelId, file);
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
      this.reader.invalidate();
      // A failed local source registration must not invalidate the imported data.
      const linked = await this.rememberSource(file, table, candidate.source).then(() => true, () => false);
      return { status: 'OK', info: summarize(table), linked };
    } finally { await release(); }
  }
}
