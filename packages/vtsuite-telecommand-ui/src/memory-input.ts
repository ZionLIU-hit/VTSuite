import { toMemoryOperations, type MemoryOperationDraft, type MemoryOperationKind } from './workspace-actions.js';

export type MemoryRow = MemoryOperationDraft & { manual?: { address: string; encoding: string } };
export const numericFormats = ['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64',
  'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64'];

export function manualBlockSize(row: MemoryRow) {
  const type = row.manual?.encoding.split('|')[0];
  if (!type) return 0;
  if (type === 'raw') {
    const hex = row.value.replace(/[\s:-]/g, '').replace(/^0x/i, '');
    return /^(?:[a-f\d]{2})+$/i.test(hex) ? hex.length / 2 : 0;
  }
  const elements = row.value.split(/[,，]/);
  if (elements.some(value => !value.trim())) return 0;
  return elements.length * Number(type.slice(-2)) / 8;
}

export function memoryInputs(kind: MemoryOperationKind, rows: MemoryRow[]) {
  return rows.map(row => {
    if (!row.manual) return toMemoryOperations(kind, [row])[0];
    const [dataType, byteOrder] = row.manual.encoding.split('|');
    return { manualBlock: { address: row.manual.address.trim(), value: row.value.trim(), dataType, byteOrder } };
  });
}

export function destinationHex(field?: Record<string, any>): string {
  if (!field) return '';
  const initial = field.input_mode === 'fixed' ? field.fixed_value : field.initial_value;
  if (initial == null || initial === '') return '';
  const n = Number(initial);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n.toString(16).toUpperCase().padStart(4, '0') : '';
}

export function parseDestination(text: string): number | undefined {
  return /^(?:0x)?[0-9a-f]{1,4}$/i.test(text.trim()) ? Number.parseInt(text.trim(), 16) : undefined;
}
