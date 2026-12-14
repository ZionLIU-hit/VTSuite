export const injectionName = '参数注入数据';
export function injectionField() {
  return { name: injectionName, type: 'raw', input_type: '原码', output_type: '值', input_mode: 'raw', required: true, byte_order: 'big' };
}
export function isParameterInjection(definition?: Record<string, any>) {
  return definition?.metadata?.parameter_injection === true;
}

export interface ParameterDefinition {
  row: number; code: string; name: string; type: string; little: boolean; rawLength?: number;
  symbol: string; variable: string; group: string; description: string; unit: string; initial: string;
  options: { value: string; label: string }[];
}
export interface ParameterItem { field: ParameterDefinition; value: string }
export interface TableInfo { filename: string; sheet: string; revision: string; count: number; importedAt: string }
export interface TableReview { token: string; filename: string; sheets: string[]; sheet: string; count: number; sample: ParameterDefinition[]; issue?: string }

export function normalizeType(value: string) {
  const aliases: Record<string, string> = {
    byte: 'uint8', uint08: 'uint8', 单字节整型: 'uint8', 四字节整型: 'int32',
    int: 'int32', sint08: 'int8', sint8: 'int8', sint16: 'int16', sint32: 'int32', sint64: 'int64',
    单精度浮点型: 'float32', float: 'float32', 双精度浮点型: 'float64', double: 'float64', 原码: 'raw',
  };
  const key = value.trim().toLowerCase();
  const type = Object.hasOwn(aliases, key) ? aliases[key] : key;
  if (!/^(?:u?int(?:8|16|32|64)|float(?:32|64)|raw)$/.test(type)) throw new Error('未知参数类型 ' + (value || '（空）'));
  return type;
}

const hexInteger = /^[+-]?0x[0-9a-f]+$/i;
const real = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
function rawBytes(value: string) {
  const hex = value.trim().split(/\s+/).map(word => word.replace(/^0x/i, '')).join('');
  if (!/^(?:[a-f0-9]{2})+$/i.test(hex)) throw new Error('请输入完整的 HEX 字节');
  return hex.toUpperCase();
}
export function parseOptions(text: string, type: string) {
  const options: ParameterDefinition['options'] = [];
  for (const entry of text.split(/[;；\n]/)) {
    const match = /^([^:：]+)[:：](.+)$/.exec(entry.trim());
    if (!match) continue;
    const value = match[1].trim(), label = match[2].trim();
    if (!label) continue;
    if (type === 'raw') { try { rawBytes(value); } catch { continue; } }
    else if (!real.test(value) && !hexInteger.test(value)) continue;
    options.push({ value, label });
  }
  return options;
}
export function resolveInitial(field: ParameterDefinition) {
  if (!field.initial || !field.options.length || field.options.some(o => o.value === field.initial)) return field.initial;
  const byLabel = field.options.filter(o => o.label === field.initial);
  if (byLabel.length === 1) return byLabel[0].value;
  return field.initial;
}
function integer(text: string) {
  if (!hexInteger.test(text) && !/^[+-]?\d+$/.test(text)) throw new Error('请输入整数');
  return (text.startsWith('-') ? -1n : 1n) * BigInt(text.replace(/^[+-]/, ''));
}
export function parameterValue(field: ParameterDefinition, input: string) {
  const text = input.trim();
  if (!text) throw new Error('请输入本次值');
  const type = normalizeType(field.type);
  if (type === 'raw') {
    const encoded = rawBytes(text);
    if (field.rawLength != null && encoded.length !== 2 * field.rawLength)
      throw new Error('原码长度必须为 ' + field.rawLength + ' 字节');
    return encoded;
  }
  const bits = Number(type.match(/\d+$/)![0]);
  const bytes = new Uint8Array(bits / 8);
  const raw = /^(int32|float32|float64)$/.test(type) && /^0x/i.test(text);
  if (!raw && type.startsWith('float')) {
    if (!real.test(text) && !hexInteger.test(text)) throw new Error('请输入有限浮点数');
    const n = hexInteger.test(text) ? Number(integer(text)) : Number(text);
    if (!Number.isFinite(bits === 32 ? Math.fround(n) : n)) throw new Error('超出 ' + type + ' 范围');
    const view = new DataView(bytes.buffer);
    if (bits === 32) view.setFloat32(0, n, field.little);
    else view.setFloat64(0, n, field.little);
  } else {
    const signed = !raw && type.startsWith('int');
    const value = integer(text), limit = 1n << BigInt(signed ? bits - 1 : bits);
    if (value < (signed ? -limit : 0n) || value >= limit || (!signed && text.startsWith('-'))) throw new Error('超出 ' + type + ' 范围');
    for (let i = 0; i < bytes.length; i++) bytes[field.little ? i : bytes.length - i - 1] = Number((value >> BigInt(8 * i)) & 255n);
  }
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}

// Only encode the business fields. The existing native encoder owns length, fill and both headers/trailers.
export function compileInjection(items: ParameterItem[]) {
  let valid = items.length > 0, size = 0;
  const parts = items.map(({ field, value }) => {
    try {
      if (!/^[\dA-F]{4}$/.test(field.code)) throw new Error('参数编码无效');
      if (field.options.length && !field.options.some(o => o.value === value)) throw new Error('请选择有效对查值');
      const hex = field.code + parameterValue(field, value);
      size += hex.length / 2;
      if (size > 65524) throw new Error('数据超出 ZLQ 包长范围');
      return { hex, error: '' };
    } catch (error) {
      valid = false;
      return { hex: '', error: (error as Error).message };
    }
  });
  return { hex: valid ? parts.map(part => part.hex).join('') : '', parts };
}
