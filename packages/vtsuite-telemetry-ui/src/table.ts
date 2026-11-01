import { identity, refKey, type Definition } from './controller.js';
export interface DisplayColumn { key: string; label: string; width: number }
export const displayColumns: DisplayColumn[] = [
  { key: 'index', label: '序号', width: 52 }, { key: 'id', label: '遥测 ID', width: 120 }, { key: 'name', label: '名称', width: 160 }, { key: 'variable', label: '变量名', width: 100 }, { key: 'rawValue', label: '原始值', width: 130 }, { key: 'engineeringValue', label: '工程值', width: 130 }, { key: 'displayValue', label: '状态 / 对查', width: 130 }, { key: 'unit', label: '单位', width: 65 }, { key: 'time', label: '更新时间', width: 130 }, { key: 'quality', label: '有效性', width: 95 },
  { key: 'formula', label: '计算方法', width: 180 }, { key: 'dataDescription', label: '数据说明', width: 220 }, { key: 'rawHex', label: '报文字节', width: 150 }, { key: 'sourceRawHex', label: '来源原始字节', width: 170 },
];
export const defaultHiddenColumns = ['formula','dataDescription','rawHex','sourceRawHex'];
export function displayCell(definition: Definition, value: Definition | undefined, column: string, index: number): string {
  const text = (v: unknown) => v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (column === 'index') return String(index + 1);
  if (column === 'id') return identity(definition).telemetryId;
  if (column === 'name') return text(definition.name);
  if (column === 'variable') return text(definition.variableName ?? definition.sourceSymbol ?? definition.variable);
  if (column === 'unit') return text(value?.unit ?? definition.unit);
  if (column === 'formula') { const formula=definition.conversion?.formula??definition.formula,conversion=definition.conversion??{};if(formula?.expression)return String(formula.expression);if(formula?.type==='Linear')return `raw × ${formula.parameters?.k??1} + ${formula.parameters?.b??0}`;if(formula&&formula.type!=='Direct')return formula.type+': '+JSON.stringify(formula.parameters??{});if(conversion.scale===null)return '未配置工程换算';const scale=conversion.scale??definition.scale??1,bias=conversion.bias??definition.bias??0;return scale===1&&bias===0?'raw':`raw × ${scale} ${bias<0?'-':'+'} ${Math.abs(bias)}`; }
  if (column === 'dataDescription') return [definition.description,definition.notes,definition.enumMapping&&Object.keys(definition.enumMapping).length?'对查值：'+Object.entries(definition.enumMapping).map(([key,label])=>`${key}=${label}`).join('；'):''].filter(Boolean).join('；');
  if (!value?.hasData) return column === 'quality' ? '无数据' : '';
  if (column === 'engineeringValue' && typeof value.engineeringValue === 'number') { const magnitude = Math.abs(value.engineeringValue); return magnitude > 0 && (magnitude < 1e-6 || magnitude >= 1e12) ? value.engineeringValue.toPrecision(17) : value.engineeringValue.toFixed(6); }
  if (column === 'time') { const ns = value.receiveTimeNs; if (ns == null || !/^\d+$/.test(String(ns))) return text(ns); const ms = Number(BigInt(String(ns)) / 1000000n); return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }); }
  return text(value[column]);
}
/** Logical rows are passed after filtering/sorting; paired display never enters this format. */
export function tableClipboard(rows: Definition[], selected: string[], columns: DisplayColumn[], values: Record<string, Definition>, includeHeaders: boolean, cell?: { key: string; column: string }): string {
  const keys = new Set(selected), chosen = rows.filter(row => keys.has(refKey(identity(row))));
  if (cell && selected.length === 1 && !includeHeaders) { const row = chosen.find(d => refKey(identity(d)) === cell.key); if (row) return displayCell(row, values[cell.key], cell.column, rows.indexOf(row)); }
  return [...(includeHeaders ? [columns.map(c => c.label).join('\t')] : []), ...chosen.map(row => columns.map(column => displayCell(row, values[refKey(identity(row))], column.key, rows.indexOf(row)).replaceAll('\t', ' ').replaceAll('\r', '').replaceAll('\n', ' ')).join('\t'))].join('\r\n');
}
export function definitionClipboard(rows: Definition[], kind: 'id' | 'variable' | 'formula' | 'id-name' | 'full'): string {
  const field=(value:unknown)=>String(value??'').replace(/[\t\r\n]/g,' '),lines=rows.map(d=>{const id=field(identity(d).telemetryId),name=field(d.name),formula=field(d.conversion?.formula?.expression??d.formula?.expression??'');if(kind==='id')return id;if(kind==='variable')return name;if(kind==='formula')return formula;if(kind==='id-name')return id+'\t'+name;return [id,name,formula,field(d.unit),field(d.dataType??'Unknown')].join('\t');});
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
export function cellSelectionClipboard(rows: Definition[], columns: DisplayColumn[], values: Record<string, Definition>, selection: CellSelection, paired: boolean, includeHeaders = false): string {
  const cells = selectedCellMap(rows.length, columns.length, selection, paired), visibleColumns = [...new Set([...cells.values()].flatMap(cols => [...cols]))].sort((a,b) => a-b);
  const lines = [...cells.entries()].sort(([a],[b]) => a-b).map(([index, selected]) => visibleColumns.map(column => selected.has(column) ? displayCell(rows[index], values[refKey(identity(rows[index]))], columns[column].key, index).replaceAll('\t', ' ').replaceAll('\r', '').replaceAll('\n', ' ') : '').join('\t'));
  return [...(includeHeaders ? [visibleColumns.map(i => columns[i].label).join('\t')] : []), ...lines].join('\r\n');
}
