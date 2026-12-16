export const replacementName = '遥测替换数据';
export function replacementField() {
  return { name: replacementName, type: 'raw', input_type: '原码', output_type: '值', input_mode: 'raw', required: true, byte_order: 'big' };
}
export function isTelemetryReplacement(definition?: Record<string, any>) {
  return definition?.metadata?.telemetry_replacement === true;
}

export interface ReplacementRow { address: string; length: string; offset: string; variable?: string; dataType?: string }
interface CheckedRow { hex: string; error: string; offset?: number; automatic: boolean }
function int32(input: string, signed: boolean) {
  const text = input.trim();
  if (!/^[+-]?(?:0x[0-9a-f]+|\d+)$/i.test(text) || (!signed && text.startsWith('-'))) return undefined;
  const value = Number(text.replace(/^[+-]/, '')) * (text.startsWith('-') ? -1 : 1);
  return value >= -2147483648 && value <= 2147483647 ? value : undefined;
}
const word = (value: number) => (value >>> 0).toString(16).padStart(8, '0').toUpperCase();

// Matches VT-Testing 4285cc12 ZlqCodec: E3 + count + 3 BE32 words per row.
// Keep manual offsets separate from computed values, so earlier changes propagate up to the next override.
export function compileReplacement(rows: ReplacementRow[]) {
  let next: number | undefined;
  const parts: CheckedRow[] = [];
  for (const [index, row] of rows.entries()) {
    const address = row.address.trim().replace(/^0x/i, '');
    const length = int32(row.length, false);
    const automatic = index > 0 && !row.offset.trim();
    const offset: number | undefined = automatic ? next : int32(row.offset, true);
    next = offset !== undefined && length !== undefined && offset + length <= 2147483647 ? offset + length : undefined;
    const part: CheckedRow = { offset, automatic, hex: '', error: '' };
    if (!/^[\da-f]{1,8}$/i.test(address)) part.error = '地址需为 1–8 位 HEX';
    else if (length === undefined) part.error = '长度需为 0–2147483647 的整数';
    else if (offset === undefined) part.error = automatic ? '无法接续上一条，请核对偏移及长度' : '包 4 偏移需为有符号 32 位整数';
    else part.hex = address.toUpperCase().padStart(8, '0') + word(length) + word(offset);
    parts.push(part);
  }
  const error = !rows.length || rows.length > 255 ? '遥测替换需要 1–255 条规则' : parts.find(p => p.error)?.error;
  return { parts, error, hex: error ? '' : 'E3' + word(rows.length).slice(-2) + parts.map(p => p.hex).join('') };
}
