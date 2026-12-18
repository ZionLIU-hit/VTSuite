import { headerNumber, isHeaderRole, formatHeaderHex, parseHeaderHex } from './zlq-header.js';
import { validateGenerationValues, toMemoryOperations, type MemoryOperationDraft, type MemoryOperationKind } from './workspace-actions.js';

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
  return formatHeaderHex(headerNumber({ ...field, packet_role: 'destination_address' }, initial), 16);
}

export function parseDestination(text: string): number | undefined {
  return parseHeaderHex(text, 16);
}

export type MemoryHeaderEdits = Record<string, number | ''>;

/** Per-workspace inputs are stored by packet role. Native expects editable
 * values keyed by their actual names, including custom protocol field names. */
export function memoryHeaders(fields: Record<string, any>[], edits: MemoryHeaderEdits = {}) {
  const rows = fields.filter(field => isHeaderRole(field.packet_role)).map(field => {
    const fixed = field.input_mode === 'fixed';
    const role = field.packet_role;
    const initial = fixed ? field.fixed_value : field.initial_value;
    const value = !fixed && Object.hasOwn(edits, role)
      ? edits[role] : headerNumber(field, initial);
    return { field, fixed, value };
  });
  const parameters = Object.fromEntries(rows.filter(row => !row.fixed).map(({ field, value }) => [field.name, value]));
  const error = validateGenerationValues(rows.map(row => row.field), parameters);
  return { rows, parameters, error };
}
