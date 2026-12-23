import { widthTransfer } from '../../vtsuite-library-ui/src/column-width.js';
import { identity, refKey, type Definition } from './controller.js';
import { displayFormula } from './protocol-exchange.js';
// Two-column display fills the left half first, then the right half.
export function packetRowScrollTop(index: number, logicalCount: number, rowHeight: number, viewportHeight: number) {
  if (index < 0 || logicalCount < 1) return 0;
  const center = (index % logicalCount + 1.5) * rowHeight; // include the sticky header
  return Math.max(0, Math.round(center - viewportHeight / 2));
}
export interface DisplayColumn { key: string; label: string; width: number; minimumWidth?: number }
export function liveRowStripe(index: number) { return Math.max(0, Math.trunc(index)) % 2 === 1 ? 'vtm-row-alt' : 'vtm-row-even'; }
export const displayColumns: DisplayColumn[] = [
  { key: 'index', label: '序号', width: 52, minimumWidth: 40 },
  { key: 'id', label: '遥测 ID', width: 120, minimumWidth: 72 },
  { key: 'name', label: '名称', width: 160, minimumWidth: 80 },
  { key: 'variable', label: '变量名', width: 100, minimumWidth: 70 },
  { key: 'rawValue', label: '原始值', width: 130, minimumWidth: 78 },
  { key: 'engineeringValue', label: '工程值', width: 130, minimumWidth: 78 },
  { key: 'displayValue', label: '状态 / 对查', width: 130, minimumWidth: 90 },
  { key: 'unit', label: '单位', width: 65, minimumWidth: 48 },
  { key: 'time', label: '更新时间', width: 130, minimumWidth: 84 },
  { key: 'quality', label: '有效性', width: 95, minimumWidth: 58 },
  { key: 'formula', label: '计算方法', width: 180, minimumWidth: 100 },
  { key: 'dataDescription', label: '数据说明', width: 220, minimumWidth: 112 },
  { key: 'rawHex', label: '逻辑原码', width: 150, minimumWidth: 80 },
  { key: 'sourceRawHex', label: '物理字节', width: 170, minimumWidth: 90 },
];
export const defaultHiddenColumns = ['unit', 'time', 'formula', 'dataDescription', 'rawHex', 'sourceRawHex'];
const readings = ['rawValue','engineeringValue','displayValue'];
const codes = ['rawHex','sourceRawHex'];
const readingColumn = {key:'reading',label:'读数 / 对查',width:210,minimumWidth:122};
const codeColumn = {key:'codes',label:'原码 / 字节',width:218,minimumWidth:122};

export function columnFields(key: string): string[] {
  return key === 'reading' ? readings : key === 'codes' ? codes : [key];
}
// A legacy preference may hide only one member. Keep the combined column
// visible if any member was visible, without restoring separate columns.
const choices = displayColumns.flatMap(column => {
  if (readings.includes(column.key)) return column.key === readings[0] ? [readingColumn] : [];
  if (codes.includes(column.key)) return column.key === codes[0] ? [codeColumn] : [];
  return ['time','quality'].includes(column.key) ? [] : [column];
});
export function liveTableColumns(hidden: string[], order: unknown = []) {
  const available = new Map(choices.map(c => [c.key,c]));
  const ordered: DisplayColumn[] = [];
  if (Array.isArray(order)) for (const key of order) {
    const column = available.get(key);
    if (column) { ordered.push(column); available.delete(key); }
  }
  ordered.push(...available.values());
  return { choices: ordered, visible: ordered.filter(c => columnFields(c.key).some(k => !hidden.includes(k))) };
}

// Move only the selected key. Keep hidden columns in the persisted order so
// showing them later or switching between one and two panes is predictable.
export function moveLiveColumn(all: DisplayColumn[], source: string, target: string, after: boolean) {
  const order = all.map(c => c.key);
  if (source === target || !order.includes(source) || !order.includes(target)) return;
  const next = order.filter(key => key !== source);
  next.splice(next.indexOf(target) + Number(after), 0, source);
  if (next.some((key, i) => key !== order[i])) return next;
}

function readingText(definition: Definition, value: Definition | undefined) {
  if (!value?.hasData || value.quality === 'NO_DATA') return '无数据';
  if (value.quality === 'INVALID' || value.quality === 'PARSE_ERROR') return qualityLabels[value.quality];
  const raw = value.rawValue;
  const engineering = displayText(value.engineeringValue);
  const number = engineering || (definition.conversion?.formula ? '' : displayText(raw));
  // displayValue can also be a rounded engineering value or the first array
  // element. Resolve numeric enum labels by exact raw key, including int64.
  const status = displayText(value.displayValue).trim();
  const mapped = raw != null && !Array.isArray(raw) && Object.hasOwn(definition.enumMapping ?? {}, String(raw))
    ? displayText(definition.enumMapping[String(raw)]).trim() : '';
  const label = mapped || (status && status !== number && !Array.isArray(raw) &&
    !Array.isArray(value.engineeringValue) && Number.isNaN(Number(status)) ? status : '');
  const suffix = '（' + number + '）';
  const text = !label ? number : !number || label.endsWith(suffix) || label.endsWith('(' + number + ')')
    ? label : label + suffix;
  return value.quality === 'STALE' ? (text ? '过期 · ' + text : '过期') : text;
}

function codeText(value: Definition | undefined) {
  if (!value?.hasData) return '';
  return displayText(value.rawHex) || (value.sourceRawHex ? '字节 ' + displayText(value.sourceRawHex) : '');
}

export function combinedCell(definition: Definition, value: Definition | undefined, column: string, index: number) {
  const text = displayCell(definition, value, column, index);
  const fields = column === 'codes' ? codes : ['time','quality'];
  const detail = fields.map(key => (displayColumns.find(c => c.key === key)?.label ?? key) + '  ' +
    (displayCell(definition, value, key, index) || '—')).join('\n');
  return { text, title: column === 'codes' ? detail : [text, detail].filter(Boolean).join('\n') };
}
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour:'2-digit', minute:'2-digit', second:'2-digit' });
const qualityLabels: Record<string, string> = {
  VALID: '有效',
  INVALID: '无效',
  PARSE_ERROR: '解析错误',
  NO_DATA: '无数据',
  STALE: '过期',
};
function displayText(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(displayText).join(', ');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
function descriptionIncludesMapping(description: string, value: string, label: string): boolean {
  if (!label.trim()) return false;
  const compact = (text: string) => text.replace(/\s+/g, '');
  const expression = new RegExp(
    `(?:^|[;；,，、:：(（])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[:=：]`
      + `${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[;；,，、。:：)）])`,
  );
  return expression.test(compact(description));
}
export function displayCell(definition: Definition, value: Definition | undefined, column: string, index: number): string {
  if (column === 'reading') return readingText(definition, value);
  if (column === 'codes') return codeText(value);
  const text = displayText;
  if (column === 'index') return String(index + 1);
  if (column === 'id') return identity(definition).telemetryId;
  if (column === 'name') return text(definition.name);
  if (column === 'variable') return text(definition.variableName ?? definition.sourceSymbol ?? definition.variable);
  if (column === 'unit') return text(value?.unit ?? definition.unit);
  if (column === 'formula') return displayFormula(definition);
  if (column === 'dataDescription') {
    const description = text(definition.description);
    const mappings = Object.entries(definition.enumMapping ?? {})
      .filter(([key, label]) => !descriptionIncludesMapping(description, key, String(label)))
      .map(([key, label]) => `${key}=${label}`);
    return [description, text(definition.notes), mappings.length ? '对查值：' + mappings.join('；') : '']
      .filter(Boolean).join('；');
  }
  if (!value?.hasData) return column === 'quality' ? '无数据' : '';
  if (column === 'quality') return qualityLabels[String(value.quality ?? 'NO_DATA')] ?? text(value.quality);
  if (value.quality === 'INVALID' || value.quality === 'PARSE_ERROR') {
    if (column === 'engineeringValue' || column === 'displayValue' || column === 'rawValue') return '';
  }
  if (column === 'engineeringValue' && typeof value.engineeringValue === 'number')
    return Number.isFinite(value.engineeringValue) ? String(value.engineeringValue) : text(value.engineeringValue);
  if (column === 'time') { const ns = value.receiveTimeNs; if (ns == null || !/^\d+$/.test(String(ns))) return text(ns); const ms = Number(BigInt(String(ns)) / 1000000n); return ms <= 8640000000000000 ? timeFormat.format(ms) : text(ns); }
  return text(value[column]);
}
/** Logical rows are passed after filtering/sorting; paired display never enters this format. */
export function tableClipboard(rows: Definition[], selected: string[], columns: DisplayColumn[], values: Record<string, Definition>, includeHeaders: boolean, cell?: { key: string; column: string }): string {
  const keys = new Set(selected), chosen = rows.filter(row => keys.has(refKey(identity(row))));
  if (cell && selected.length === 1 && !includeHeaders) { const row = chosen.find(d => refKey(identity(d)) === cell.key); if (row) return displayCell(row, values[cell.key], cell.column, rows.indexOf(row)); }
  return [...(includeHeaders ? [columns.map(c => c.label).join('\t')] : []), ...chosen.map(row => columns.map(column => displayCell(row, values[refKey(identity(row))], column.key, rows.indexOf(row)).replaceAll('\t', ' ').replaceAll('\r', '').replaceAll('\n', ' ')).join('\t'))].join('\r\n');
}
export function definitionClipboard(rows: Definition[], kind: 'id' | 'variable' | 'formula' | 'id-name' | 'full'): string {
  const field=(value:unknown)=>String(value??'').replace(/[\t\r\n]/g,' '),lines=rows.map(d=>{const id=field(identity(d).telemetryId),name=field(d.name),formula=field(displayFormula(d));if(kind==='id')return id;if(kind==='variable')return name;if(kind==='formula')return formula;if(kind==='id-name')return id+'\t'+name;return [id,name,formula,field(d.unit),field(d.dataType??'Unknown')].join('\t');});
  return [...(kind==='full'?['遥测ID\t变量名称\t公式\t单位\t数据类型']:[]),...lines].join('\n');
}
export interface CellCoordinate { row: number; column: number }
export interface CellSelection { anchor: CellCoordinate; focus: CellCoordinate }
export function selectedCellMap(rowCount: number, columnCount: number, selection: CellSelection, paired: boolean): Map<number, Set<number>> {
  const result = new Map<number, Set<number>>(), visualRows = paired ? Math.ceil(rowCount / 2) : rowCount;
  for (let row = Math.max(0, Math.min(selection.anchor.row, selection.focus.row)); row <= Math.min(visualRows - 1, Math.max(selection.anchor.row, selection.focus.row)); row++) {
    for (let column = Math.max(0, Math.min(selection.anchor.column, selection.focus.column)); column <= Math.min(columnCount * (paired ? 2 : 1) - 1, Math.max(selection.anchor.column, selection.focus.column)); column++) {
      const logicalRow = row + Math.floor(column / columnCount) * visualRows; if (logicalRow >= rowCount) continue;
      if (!result.has(logicalRow)) result.set(logicalRow, new Set()); result.get(logicalRow)!.add(column % columnCount);
    }
  }
  return result;
}
export function resizeColumn(widths: Record<string, number>, column: DisplayColumn, delta: number, neighbor?: DisplayColumn) {
  const current = widths[column.key] ?? column.width;
  if (!neighbor || column.key === neighbor.key) return widths;
  const adjacent = widths[neighbor.key] ?? neighbor.width;
  const transfer = widthTransfer(current, adjacent, delta,
    column.minimumWidth ?? Math.min(48, column.width), neighbor.minimumWidth ?? Math.min(48, neighbor.width));
  return { ...widths, [column.key]: current + transfer, [neighbor.key]: adjacent - transfer };
}

// The paired table has a fixed spacer, not a resizable column. The final
// outer edge has no neighbor to borrow width from and gets no handle.
export function resizeNeighbor(columns: DisplayColumn[], index: number) {
  return columns[index + (columns[index + 1]?.key === 'gutter' ? 2 : 1)];
}

export function livePhysicalColumns(columns: DisplayColumn[], viewportWidth: number, paired: boolean) {
  const fitted = fitColumnWidths(columns, {}, viewportWidth, paired);
  const pane = (prefix: string) => columns.map(c => ({ ...c, key: prefix + c.key, width: fitted[c.key] }));
  if (!paired) return pane('single:');
  return [...pane(''), { key: 'gutter', label: '', width: 16 }, ...pane('right:')];
}

export function fitTableWidths(columns: DisplayColumn[], saved: Record<string, number>, viewportWidth: number) {
  const preferred: Record<string, number> = {};
  const gutter = columns.find(c => c.key === 'gutter');
  const fields = columns.filter(c => c !== gutter);
  for (const { key } of fields) {
    // Older profiles share the left pane's widths with the right and single views.
    const width = saved[key] ?? saved[key.split(':').pop()!];
    if (Number.isFinite(width) && width > 0) preferred[key] = Math.round(width);
  }
  const fitted = fitColumnWidths(fields, preferred, viewportWidth - (gutter?.width ?? 0), false);
  return columns.map(c => c === gutter ? c.width : fitted[c.key]);
}

export function fitColumnWidths(
  columns: DisplayColumn[],
  preferred: Record<string, number>,
  viewportWidth: number,
  paired: boolean,
  minimum = 48,
): Record<string, number> {
  if (!columns.length) return {};
  const groupCount = paired ? 2 : 1;
  const gutter = paired ? 16 : 0;
  const minimumFor = (column: DisplayColumn) => column.minimumWidth ?? minimum;
  const minimumTotal = columns.reduce((sum, column) => sum + minimumFor(column), 0);
  const target = Math.max(minimumTotal,
    Math.floor(Math.max(0, viewportWidth - gutter) / groupCount));
  const sizes = columns.map(column => Math.max(minimumFor(column), preferred[column.key] ?? column.width));
  let excess = sizes.reduce((sum, size) => sum + size, 0) - target;
  while (excess > 0) {
    const flexible = sizes.map((size, index) => size > minimumFor(columns[index]) ? index : -1).filter(index => index >= 0);
    if (!flexible.length) break;
    const weight = flexible.reduce((sum, index) => sum + sizes[index] - minimumFor(columns[index]), 0);
    let removed = 0;
    for (const index of flexible) {
      const columnMinimum = minimumFor(columns[index]);
      const share = Math.max(1, Math.ceil(excess * (sizes[index] - columnMinimum) / weight));
      const reduction = Math.min(share, sizes[index] - columnMinimum, excess - removed);
      sizes[index] -= reduction;
      removed += reduction;
      if (removed >= excess) break;
    }
    if (!removed) break;
    excess -= removed;
  }
  const spare = Math.max(0, target - sizes.reduce((sum, size) => sum + size, 0));
  const flexible = columns.map((column, index) =>
    ['name', 'variable', 'engineeringValue', 'displayValue','reading','codes'].includes(column.key.split(':').pop()!) ? index : -1
  ).filter(index => index >= 0);
  if (!flexible.length) flexible.push(...columns.map((_, index) => index));
  if (spare > 0) {
    const share = Math.floor(spare / flexible.length), remainder = spare % flexible.length;
    flexible.forEach((index, order) => { sizes[index] += share + (order < remainder ? 1 : 0); });
  }
  return Object.fromEntries(columns.map((column, index) => [column.key, sizes[index]]));
}
export function pairedDisplayEnabled(preference: boolean, viewportWidth: number, columns: DisplayColumn[], singleColumn = false): boolean {
  const minimumGroupWidth = columns.reduce((sum, column) => sum + (column.minimumWidth ?? 48), 0);
  return !singleColumn && preference && viewportWidth >= Math.max(860, minimumGroupWidth * 2 + 16);
}
export function cellSelectionClipboard(rows: Definition[], columns: DisplayColumn[], values: Record<string, Definition>, selection: CellSelection, paired: boolean, includeHeaders = false): string {
  const cells = selectedCellMap(rows.length, columns.length, selection, paired), visibleColumns = [...new Set([...cells.values()].flatMap(cols => [...cols]))].sort((a,b) => a-b);
  const lines = [...cells.entries()].sort(([a],[b]) => a-b).map(([index, selected]) => visibleColumns.map(column => selected.has(column) ? displayCell(rows[index], values[refKey(identity(rows[index]))], columns[column].key, index).replaceAll('\t', ' ').replaceAll('\r', '').replaceAll('\n', ' ') : '').join('\t'));
  return [...(includeHeaders ? [visibleColumns.map(i => columns[i].label).join('\t')] : []), ...lines].join('\r\n');
}
export function liveTelemetryClipboard(rows: Definition[], selected: string[], values: Record<string, Definition>): string {
  const columns = [
    { key: 'id', label: '遥测 ID' },
    { key: 'rawValue', label: '原始值' },
    { key: 'engineeringValue', label: '工程值' },
    { key: 'displayValue', label: '状态 / 对查' },
    { key: 'rawHex', label: '逻辑原码' },
    { key: 'sourceRawHex', label: '物理字节' },
    { key: 'quality', label: '有效性' },
  ];
  const keys = new Set(selected);
  const chosen = rows.filter(row => keys.has(refKey(identity(row))));
  return [columns.map(column => column.label).join('\t'),
    ...chosen.map(row => columns.map(column =>
      displayCell(row, values[refKey(identity(row))], column.key, rows.indexOf(row))
        .replaceAll('\t', ' ').replaceAll('\r', '').replaceAll('\n', '')
    ).join('\t'))].join('\r\n');
}
