import { formatHeaderHex, headerNumber, parseHeaderHex } from './zlq-header.js';
import type { FieldRow } from './controller.js';

type Option = { label: string; value: number };
export type LookupLine = { hex: string; label: string };

export function validateHeaderLookup(rows: LookupLine[], bits: number) {
  const labels = new Set<string>();
  const options: Option[] = [];
  for (const [index, row] of rows.entries()) {
    const label = row.label.trim();
    const value = parseHeaderHex(row.hex, bits);
    if (value === undefined) return { index, message: '第 ' + (index + 1) + ' 行需要有效的 ' + bits + ' 位 HEX 原码。' };
    if (!label || labels.has(label)) return { index, message: '第 ' + (index + 1) + ' 行名称不能为空或重复。' };
    labels.add(label);
    options.push({ label, value });
  }
  return { options };
}

export function lookupPatch(field: Record<string, any>, options: readonly Option[]) {
  const flag = field.packet_role === 'destination_address' ? 'destination_options_configured' : 'header_options_configured';
  // Old catalogs may refer to a destination by name. Resolve it before a rename or deletion.
  const initial = field.packet_role === 'destination_address' && field.input_mode !== 'fixed' &&
    typeof field.initial_value === 'string' ? headerNumber(field, field.initial_value) : undefined;
  // Native reads the legacy enum mirrors when input_options is empty.
  return {
    ...(initial === undefined ? {} : { initial_value: initial }),
    input_options: [...options],
    enum_entries: [...options],
    enum: Object.fromEntries(options.map(item => [item.label, item.value])),
    metadata: { ...field.metadata, [flag]: true },
  };
}

// Keep the wire-order groups visible in the editor without changing protocol field identities.
const fixedGroups = [
  ['包识别', 'packet_version', 'packet_type', 'secondary_header_flag', 'primary_apid'],
  ['包序列控制', 'sequence_flags', 'sequence_count'],
  ['包数据长度', 'packet_data_length'],
  ['版本及标志', 'pus_version', 'pus_flags'],
  ['保留字段', 'packet_counter', 'spare', 'secondary_apid', 'source_address'],
];

export function fixedHeaderGroups(rows: FieldRow[]) {
  const byRole = new Map(rows.map(row => [row.field.packet_role, row]));
  return fixedGroups.flatMap(([label, ...roles]) => {
    const fields = roles.map(role => byRole.get(role)).filter((r): r is FieldRow => !!r);
    if (!fields.length) return [];
    const bits = fields.reduce((count, row) => count + Number(row.field.packet_bit_width), 0);
    const automatic = fields.some(row => row.field.packet_field_automatic);
    const hexParts = fields.map(({ field }) => field.packet_fixed_value_configured
      ? formatHeaderHex(field.fixed_value, field.packet_bit_width) : '');
    // Arithmetic rather than JS bitwise operators keeps all 40 bits of the reserved group.
    const value = hexParts.every(Boolean) ? fields.reduce((acc, { field }, index) =>
      acc * 2 ** field.packet_bit_width + Number.parseInt(hexParts[index], 16), 0) : undefined;
    return [{ label, fields, bits, automatic, hex: value === undefined ? '' : formatHeaderHex(value, bits) }];
  });
}

export function splitFixedHeader(fields: FieldRow[], value: number | undefined) {
  let rest = value ?? 0;
  return fields.slice().reverse().map(({ index, field }) => {
    const radix = 2 ** field.packet_bit_width;
    const fixed = rest % radix;
    rest = Math.floor(rest / radix);
    return { index, fixed: value === undefined ? undefined : fixed };
  }).reverse();
}
