import { bitDefinitionsIssue, bitHex, bitInteger, bitLabel, bitRangeWidth, type BitDefinition } from './field-rules.js';

// A row is identified by position, not by its optional (and repeatable) name.
// Old drafts stored an object keyed by name; newer inputs use a packed HEX value.
export function unpackBits(bits: BitDefinition[], value: unknown): string[] {
  const packed = bitInteger(value);
  const legacy = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  return bits.map((bit, index) => {
    const width = bitRangeWidth(bit, 64);
    if (packed !== undefined && width) {
      const n = (packed >> BigInt(bit.low_bit)) & ((1n << BigInt(width)) - 1n);
      return n.toString();
    }
    const key = legacy && Object.hasOwn(legacy, bit.name) ? bit.name : String(index);
    const original = legacy?.[key];
    const raw = bit.candidate_values?.find(c => c.label === original && original !== undefined)?.value ?? original;
    return bitInteger(raw)?.toString() ?? String(raw ?? '');
  });
}

export function packBits(bits: BitDefinition[], width: number, rows: string[], initial?: unknown) {
  const issue = bitDefinitionsIssue(bits, width);
  if (issue) throw Error(issue);
  // Keep bits outside the edited ranges when reopening a packed input.
  let packed = bitInteger(initial) ?? 0n;
  if (packed >= 1n << BigInt(width)) throw Error(`原始取值超出 ${width} 位范围，请先清空输入。`);
  bits.forEach((bit, i) => {
    const size = bitRangeWidth(bit, width);
    const max = (1n << BigInt(size)) - 1n;
    const shift = BigInt(bit.low_bit);
    const value = !rows[i] && bit.candidate_values?.length ? 0n : bitInteger(rows[i]);
    if (value === undefined || value > max) throw Error(`${bitLabel(bit)} 请填写 0 至 ${max} 的整数或十六进制值。`);
    packed = (packed & ~(max << shift)) | (value << shift);
  });
  return bitHex(packed);
}

export function packedBitText(bits: BitDefinition[], width: number, value: unknown) {
  if (value == null || value === '') return '编辑位域…';
  const n = bitInteger(value);
  if (n !== undefined) return bitHex(n);
  try { return packBits(bits, width, unpackBits(bits, value)); }
  catch { return '编辑位域…'; }
}
