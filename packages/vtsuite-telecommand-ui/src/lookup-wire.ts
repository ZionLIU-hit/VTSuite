import { candidateIssue, fieldEndian, numericTypes, resolvedWireType, wireTypeName, type Candidate } from './field-rules.js';

type Field = Record<string, any>;
type Row = Candidate & { sourceIndex?: number };
type Edit = { wire?: string; order?: string; rows?: Row[] };
type Result = { patch: Field; issue?: never } | { issue: string; patch?: never };

// The row identity survives an edit to both the label and the numeric value.
// It is local to the dialog and must never appear in the protocol.
export function lookupRows(field: Field): Row[] {
  return (field.input_options ?? []).map((row: Candidate, sourceIndex: number) => ({ ...row, sourceIndex }));
}

function numberOf(raw: unknown) {
  if (typeof raw === 'number') return raw;
  const text = String(raw ?? '').trim();
  if (/^[+-]?0x[0-9a-f]+$/i.test(text)) return (text.startsWith('-') ? -1 : 1) * Number(text.replace(/^[+-]/, ''));
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
}

function issueFor(value: number, wire: string, field: Field) {
  if (!Number.isFinite(value)) return '请输入有效数字或带 0x 前缀的十六进制值。';
  const encoded = value * (field.scale ?? 1) + (field.offset ?? 0);
  if (wire.startsWith('float')) {
    if (!Number.isFinite(wire === 'float32' ? Math.fround(encoded) : encoded)) return '超出 ' + wire + ' 范围。';
    return;
  }
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return '超出安全整数范围，无法精确保留。';
  const signed = wire.startsWith('sint');
  const limit = 2 ** (Number(wire.slice(-2)) - Number(signed));
  const rounded = Math.round(encoded);
  if (!Number.isFinite(encoded) || rounded < (signed ? -limit : 0) || rounded >= limit) return '超出 ' + wire + ' 范围。';
  if (Math.abs(rounded - encoded) > 1e-9) return '转换为 ' + wire + ' 会丢失小数部分。';
}

// Keep the native wire type, its legacy alias, and the explicit byte order
// coherent in one draft update. Ordinary numeric fields use input_type for
// their width; explicit 对查值 fields use output_type (including the Inv suffix).
export function changeLookup(field: Field, { wire = resolvedWireType(field), order = fieldEndian(field), rows = lookupRows(field) }: Edit): Result {
  if (!numericTypes.includes(wire)) return { issue: '请选择有效的对查值输出类型。' };
  const issue = candidateIssue(rows, false);
  if (issue) return { issue };
  const options = rows.map(({ sourceIndex, ...row }) => ({ ...row, label: row.label!.trim(), value: numberOf(row.value) }));
  for (const [i, option] of options.entries()) {
    const error = issueFor(option.value, wire, field);
    if (error) return { issue: '第 ' + (i + 1) + ' 个选项「' + option.label + '」（' + rows[i].value + '）' + error };
  }
  const numeric = numericTypes.includes(wireTypeName(field.input_type ?? field.inputType));
  const patch: Field = {
    input_type: numeric ? wire : '对查值',
    output_type: wire + (order === 'little' ? 'Inv' : ''),
    type: wire === 'uint08' ? 'uint8' : wire === 'sint08' ? 'int8' : wire,
    byte_order: order,
    input_options: options,
    enum_entries: options,
    enum: Object.fromEntries(options.map(row => [row.label, row.value])),
  };
  const before = lookupRows(field);
  // Do not promote remembered input values into protocol defaults.
  for (const [source, keys] of [[field, ['definition_default', 'default', 'default_value', 'input_value', 'initial_value', 'fixed_value']],
    [field.metadata, ['definition_default', 'xlsx_initial_value']]] as const) {
    if (!source) continue;
    for (const key of keys) {
      const raw = source[key];
      if (raw == null || raw === '') continue;
      let old = before.findIndex(row => row.label === raw);
      if (old < 0) old = before.findIndex(row => numberOf(row.value) === numberOf(raw));
      const index = old < 0 ? options.findIndex(row => row.value === numberOf(raw) || row.label === raw)
        : rows.findIndex(row => row.sourceIndex === old);
      if (index < 0) return { issue: '初值「' + raw + '」没有对应的候选项，请保留或修改原选项。' };
      const value = options[index].value;
      if (source === field) patch[key] = value;
      else patch.metadata = { ...(patch.metadata ?? field.metadata), [key]: key === 'xlsx_initial_value' && typeof raw === 'string' ? String(value) : value };
    }
  }
  return { patch };
}
