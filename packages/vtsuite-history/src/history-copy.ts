export type ClipboardCell = { row: number; column: number };

export type ClipboardMatrix = {
  rows: readonly (readonly unknown[])[];
  selection: readonly ClipboardCell[];
  headers?: readonly unknown[];
  headerRows?: readonly (readonly unknown[])[];
  includeHeaders?: boolean;
  entireRows?: boolean;
  rowSelection?: 'bounds' | 'selected';
  columnSelection?: 'bounds' | 'selected';
  fieldFormat?: 'replace' | 'quote';
  lineEnding?: '\n' | '\r\n';
};

export type ClipboardModifiers = { toggle?: boolean; extend?: boolean };

const keyOf = ({ row, column }: ClipboardCell) => `${row}:${column}`;

export function rectangleSelection(anchor: ClipboardCell, target: ClipboardCell): ClipboardCell[] {
  const firstRow = Math.min(anchor.row, target.row);
  const lastRow = Math.max(anchor.row, target.row);
  const firstColumn = Math.min(anchor.column, target.column);
  const lastColumn = Math.max(anchor.column, target.column);
  const cells: ClipboardCell[] = [];
  for (let row = firstRow; row <= lastRow; row++)
    for (let column = firstColumn; column <= lastColumn; column++) cells.push({ row, column });
  return cells;
}

export function updateClipboardSelection(
  current: readonly ClipboardCell[], anchor: ClipboardCell | undefined, target: ClipboardCell,
  modifiers: ClipboardModifiers = {},
): { selection: ClipboardCell[]; anchor: ClipboardCell } {
  if (modifiers.extend && anchor) {
    const extended = rectangleSelection(anchor, target);
    const combined = modifiers.toggle ? [...current, ...extended] : extended;
    return { selection: [...new Map(combined.map(cell => [keyOf(cell), cell])).values()], anchor };
  }
  if (modifiers.toggle) {
    const selected = new Set(current.map(keyOf));
    const key = keyOf(target);
    if (selected.has(key)) return { selection: current.filter(cell => keyOf(cell) !== key), anchor: target };
    return { selection: [...current, target], anchor: target };
  }
  return { selection: [target], anchor: target };
}

function fieldText(value: unknown, format: ClipboardMatrix['fieldFormat']): string {
  let text = value == null ? '' : String(value);
  if (format === 'quote' && /[\t\r\n"]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  if (format === 'replace') text = text.replace(/[\t\r\n]/g, ' ');
  return text;
}

export function selectionToTsv(options: ClipboardMatrix): string | undefined {
  const width = Math.max(options.headers?.length ?? 0, ...(options.headerRows ?? []).map(row => row.length),
    ...options.rows.map(row => row.length));
  const selected = options.selection.filter(cell => Number.isInteger(cell.row) && Number.isInteger(cell.column)
    && cell.row >= 0 && cell.row < options.rows.length && cell.column >= 0 && cell.column < width);
  if (!selected.length) return undefined;

  const selectedKeys = new Set(selected.map(keyOf));
  const uniqueRows = [...new Set(selected.map(cell => cell.row))].sort((a, b) => a - b);
  const uniqueColumns = [...new Set(selected.map(cell => cell.column))].sort((a, b) => a - b);
  const rows = options.rowSelection === 'selected' || options.entireRows
    ? uniqueRows
    : Array.from({ length: uniqueRows.at(-1)! - uniqueRows[0]! + 1 }, (_, index) => uniqueRows[0]! + index);
  const columns = options.entireRows
    ? Array.from({ length: width }, (_, index) => index)
    : options.columnSelection === 'selected'
      ? uniqueColumns
      : Array.from({ length: uniqueColumns.at(-1)! - uniqueColumns[0]! + 1 }, (_, index) => uniqueColumns[0]! + index);
  const lines: string[] = [];
  if (options.includeHeaders) {
    const headerRows = options.headerRows ?? (options.headers ? [options.headers] : []);
    for (const header of headerRows)
      lines.push(columns.map(column => fieldText(header[column], options.fieldFormat)).join('\t'));
  }
  for (const row of rows) {
    lines.push(columns.map(column => options.entireRows || selectedKeys.has(keyOf({ row, column }))
      ? fieldText(options.rows[row]?.[column], options.fieldFormat) : '').join('\t'));
  }
  return lines.join(options.lineEnding ?? '\n');
}
