export const numericTypes = ['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64'];
export const fieldSumLabels = {
  sum: '字节累加',
  word_sum_be: '16 位字累加（大端）',
  ck1_ck2: 'CK1 / CK2 双累加',
} as const;

// Preserve the single algorithm identifier used by both protocol codecs.
export function splitFieldSum(id: string) {
  const invert = id.endsWith('_not');
  const algorithm = invert ? id.slice(0, -4) : id;
  return { algorithm, invert, supported: Object.hasOwn(fieldSumLabels, algorithm) };
}
export const specialFieldKinds = {
  '对查值': 'lookup',
  '指令组合': 'combination',
  '按位编辑': 'bits',
  '校验和': 'checksum',
  '自动长度': 'length',
} as const;
export type SpecialFieldKind = typeof specialFieldKinds[keyof typeof specialFieldKinds];
export const inputTypes = ['原码', ...Object.keys(specialFieldKinds), ...numericTypes];
type Field = Record<string, any>;
export type Candidate = { value: string | number; label?: string };
export type BitDefinition = { name: string; high_bit: number | string; low_bit: number | string; candidate_values?: Candidate[] };

export function wireTypeName(value: unknown) {
  return String(value ?? '').replace(/Inv$/i, '').toLowerCase()
    .replace(/^uint8$/, 'uint08').replace(/^int(8|08|16|24|32|48|64)$/, (_, bits) => 'sint' + bits.padStart(2, '0'));
}
function declaredEditorType(field: Field) {
  const type = String(field.input_type ?? field.inputType ?? '');
  if (!type || type === '值') {
    const wire = wireTypeName(field.output_type ?? field.outputType ?? field.type);
    return numericTypes.includes(wire) ? wire : '原码';
  }
  const aliases: Record<string, string> = { raw: '原码', hex: '原码', bytes: '原码', enum: '对查值', list: '对查值', 枚举: '对查值', 列表: '对查值', bitfield: '按位编辑', bit_edit: '按位编辑', checksum: '校验和', sum: '校验和', computed_length: '自动长度' };
  const normalized = wireTypeName(type);
  return aliases[normalized] ?? (numericTypes.includes(normalized) ? normalized : type);
}
// Old libraries can attach a lookup table directly to a numeric input.
// Offer the same editor without changing which declaration controls the wire.
export function resolvedEditorType(field: Field) {
  const type = declaredEditorType(field);
  if (numericTypes.includes(type) && field.input_options?.length && !field.packet_role
      && field.input_mode !== 'fixed' && !field.bit_items?.length) return '对查值';
  return type;
}
export const specialKind = (type: string) => specialFieldKinds[type as keyof typeof specialFieldKinds];
export const fixedValue = (field: Field) => field.fixed_value ?? field.fixedValue ?? '';
export const fieldEndian = (field: Field) => field.checksum?.byte_order && resolvedEditorType(field) === '校验和' ? field.checksum.byte_order
  : resolvedEditorType(field) === '自动长度' && field.computed_length?.byte_order ? field.computed_length.byte_order
  : field.byte_order ?? field.byteOrder ?? (/Inv$/i.test(String(field.output_type ?? field.outputType ?? field.type)) ? 'little' : 'big');

export function resolvedWireType(field: Field) {
  const type = declaredEditorType(field), kind = specialKind(type);
  if (kind === 'checksum' || kind === 'length') {
    return wireTypeName(field[kind === 'checksum' ? 'checksum' : 'computed_length']?.result_type ?? field.output_type ?? (kind === 'checksum' ? 'uint08' : 'uint16'));
  }
  if (kind === 'combination' || type === '原码') return '原码';
  if (numericTypes.includes(type)) return type;
  const wire = wireTypeName(field.output_type ?? field.outputType ?? field.type);
  return numericTypes.includes(wire) ? wire : 'uint08';
}

const optionKeys = ['input_options', 'enum', 'enum_entries'];
const ruleKeys = ['checksum', 'computed_length', 'bit_items', 'bitItems', ...optionKeys];
const valueKeys = ['fixed_value', 'fixedValue', 'default', 'default_value', 'definition_default', 'input_value', 'inputValue', 'output_value', 'outputValue'];
const hasContent = (value: unknown) => value != null && value !== '' && (typeof value !== 'object' || Object.keys(value).length > 0);

export function changeFieldType(field: Field, next: string) {
  const current = resolvedEditorType(field);
  const changesInput = !numericTypes.includes(current) || !numericTypes.includes(next);
  const remove = [...ruleKeys, ...(changesInput ? valueKeys : [])];
  const oldWire = resolvedWireType(field);
  const kind = specialKind(next);
  const currentMode = field.input_mode ?? field.inputMode;
  const outputType = kind === 'checksum' ? 'uint08' : kind === 'length' ? 'uint16'
    : kind === 'combination' || next === '原码' ? '值'
    : kind === 'bits' ? (oldWire.startsWith('uint') ? oldWire : 'uint08')
    : kind === 'lookup' ? (numericTypes.includes(oldWire) ? oldWire : 'uint08') : next;
  const patch = { input_type: next, output_type: outputType, byte_order: fieldEndian(field),
    input_mode: next === '原码' ? 'raw' : !changesInput && currentMode === 'fixed' ? 'fixed' : 'parameter' };
  return { patch, remove, needsConfirmation: remove.some(key => hasContent(field[key])) || (changesInput && hasContent(field.metadata?.definition_default)) };
}

export function rangeIssue(names: string[], start: string, end: string) {
  if (!names.includes(start) || !names.includes(end) || !start || !end) return '请选择有效的起始字段和结束字段。';
  if (names.indexOf(start) > names.indexOf(end)) return '起始字段必须位于结束字段之前或与其相同。';
  return '';
}

const bitIndex = (value: BitDefinition['high_bit']) => /^\d+$/.test(String(value).trim()) ? Number(value) : -1;
export function bitRangeWidth(bit: BitDefinition, width: number) {
  const high = bitIndex(bit.high_bit), low = bitIndex(bit.low_bit);
  return low >= 0 && low <= high && high < width ? high - low + 1 : 0;
}
// VTC accepts decimal digits, 0x-prefixed hex and bare hex containing A–F.
// Always return a BigInt so a high bit cannot be rounded through a JS number.
export function bitInteger(value: unknown): bigint | undefined {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return undefined;
  const text = String(value ?? '').trim().replace(/^\+/, '');
  if (!/^(?:0x)?[0-9a-f]+$/i.test(text)) return undefined;
  const token = text.replace(/^0x/i, '').replace(/^0+/, '') || '0';
  const hex = /^0x/i.test(text) || /[a-f]/i.test(text);
  if (token.length > (hex ? 16 : 20)) return undefined;
  const integer = BigInt(hex ? '0x' + token : token);
  return integer < 1n << 64n ? integer : undefined;
}

export function bitHex(value: bigint) {
  return '0x' + value.toString(16).toUpperCase();
}

export function firstFreeBit(bits: BitDefinition[], width: number) {
  const used = new Set<number>();
  for (const bit of bits) {
    if (!bitRangeWidth(bit, width)) continue;
    for (let i = Number(bit.low_bit); i <= Number(bit.high_bit); i++) used.add(i);
  }
  for (let i = 0; i < width; i++) if (!used.has(i)) return i;
  return -1;
}

export function bitLabel(bit: BitDefinition) {
  const range = String(bit.high_bit) === String(bit.low_bit) ? 'D' + bit.low_bit : 'D' + bit.high_bit + '~D' + bit.low_bit;
  return bit.name ? bit.name + '（' + range + '）' : range;
}

export function candidateRangeIssue(candidates: Candidate[], width: number) {
  for (const [index, candidate] of candidates.entries()) {
    const value = bitInteger(candidate.value);
    if (value === undefined || value >= 1n << BigInt(width))
      return `第 ${index + 1} 个选项超出 ${width} 位范围，请填写非负整数或十六进制值。`;
  }
  return '';
}
export function bitDefinitionsIssue(bits: BitDefinition[], width: number) {
  if (!Number.isInteger(width) || width < 1 || width > 64) return '请选择有效的位域输出类型。';
  if (!bits.length) return '请至少添加一个位域。';
  const used = new Set<number>();
  for (const [index, bit] of bits.entries()) {
    const row = `第 ${index + 1} 个位域`;
    if (!bitRangeWidth(bit, width)) return `${row}的位范围无效，允许 D0 至 D${width - 1}。`;
    for (let position = Number(bit.low_bit); position <= Number(bit.high_bit); position++) {
      if (used.has(position)) return `${row}在 D${position} 与其他位域重叠。`;
      used.add(position);
    }
    const issue = candidateRangeIssue(bit.candidate_values ?? [], bitRangeWidth(bit, width));
    if (issue) return row + '：' + issue;
  }
  return '';
}

export function candidateIssue(candidates: Candidate[], combination: boolean) {
  if (combination && !candidates.length) return '请至少添加一个指令组合。';
  const names = new Set<string>();
  for (const [index, { value, label }] of candidates.entries()) {
    if (!String(value).trim() || !label?.trim()) return `请填写第 ${index + 1} 行的编码和名称。`;
    if (names.has(label.trim())) return `第 ${index + 1} 行的名称重复。`;
    names.add(label.trim());
    if (combination && !/^(?:[0-9a-f]{2})+$/i.test(String(value).replace(/[\s:-]/g, '').replace(/^0x/i, ''))) return `第 ${index + 1} 行需要完整的十六进制字节。`;
  }
  return '';
}
