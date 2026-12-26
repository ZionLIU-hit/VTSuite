import { compileInjection, injectionName, normalizeType, parameterValue, type ParameterDefinition, type ParameterItem } from './parameter-table.js';
import { compileReplacement, replacementName, type ReplacementRow } from './telemetry-replacement.js';

export interface SpecialDecodeSnapshot {
  commandId: string;
  revision: string;
  items?: ParameterItem[];
  rows?: ReplacementRow[];
}
export interface SpecialDecodeContext {
  rows?: ParameterDefinition[];
  revision?: string;
  snapshot?: SpecialDecodeSnapshot;
  snapshotConflict?: boolean;
}
export interface SpecialDecode {
  kind: 'parameter_injection' | 'telemetry_replacement';
  verified: boolean;
  payloadHex: string;
  issue?: string;
  tableRevision?: string;
  source: 'snapshot' | 'table' | 'payload';
  items?: ParameterItem[];
  rows?: ReplacementRow[];
}
type Native = Record<string, any>;
const clean = (hex: string) => hex.replace(/\s/g, '').toUpperCase();
const valid = (hex: string) => /^(?:[0-9A-F]{2})+$/.test(hex);

// Unknown boundaries are different from an impossible layout. An indeterminate
// candidate must survive alongside a seemingly valid alternative.
class DecodeIssue extends Error {
  constructor(message: string, readonly impossible = false) { super(message); }
}

function valueFor(field: ParameterDefinition, type: string, bytes: string): string {
  if (field.options.length) {
    const options = field.options.filter(o => parameterValue(field, o.value) === bytes);
    if (options.length !== 1) throw new DecodeIssue(field.code + ' 的对查值不存在或不唯一');
    return options[0].value;
  }
  if (type === 'raw') return bytes;
  const ordered = field.little ? bytes.match(/../g)!.reverse().join('') : bytes;
  if (type.startsWith('float')) {
    const buf = Uint8Array.from(ordered.match(/../g)!, b => parseInt(b, 16));
    const view = new DataView(buf.buffer);
    const value = type === 'float32' ? view.getFloat32(0) : view.getFloat64(0);
    // Keep the exact NaN payload and sign bit, including negative zero.
    if (!Number.isFinite(value)) return '0x' + ordered;
    return Object.is(value, -0) ? '-0' : String(value);
  }
  const n = BigInt('0x' + ordered);
  return String(type.startsWith('int') ? BigInt.asIntN(ordered.length * 4, n) : n);
}

function injectionItems(hex: string, rows: ParameterDefinition[], padByte?: string) {
  const fields = new Map<string, ParameterDefinition | null>();
  for (const field of rows) fields.set(field.code, fields.has(field.code) ? null : field);
  const items: ParameterItem[] = [];
  let at = 0;
  while (at < hex.length) {
    // Only a complete item sequence may be followed by an odd byte of fill.
    if (items.length && at % 4 === 2 && at + 2 === hex.length && hex.slice(at) === padByte) break;
    const code = hex.slice(at, at + 4);
    if (code.length < 4) throw new DecodeIssue('参数编码不完整或尾部填充不符', true);
    const field = fields.get(code);
    if (field === undefined) throw new DecodeIssue('当前总表未找到参数 ' + code, true);
    if (field === null) throw new DecodeIssue('参数 ' + code + ' 在总表中重复，无法确定定义');
    const type = normalizeType(field.type);
    const width = type === 'raw' ? field.rawLength : Number(type.match(/\d+$/)![0]) / 8;
    if (!width || !Number.isSafeInteger(width) || width <= 0)
      throw new DecodeIssue(code + ' 未定义原码长度，请补充字节数或使用生成快照');
    at += 4;
    const bytes = hex.slice(at, at + 2 * width);
    if (bytes.length !== 2 * width) throw new DecodeIssue(code + ' 数据长度不足', true);
    items.push({ field, value: valueFor(field, type, bytes) });
    at += 2 * width;
  }
  if (!items.length || compileInjection(items).hex !== hex.slice(0, at))
    throw new DecodeIssue('参数注入重新编码与原码不一致');
  return items;
}

export function decodeInjection(hex: string, rows: ParameterDefinition[]): ParameterItem[] | undefined {
  const bytes = clean(hex);
  if (!valid(bytes)) return;
  try { return injectionItems(bytes, rows); } catch { return; }
}

export function decodeReplacement(hex: string): ReplacementRow[] | undefined {
  const bytes = clean(hex);
  const count = parseInt(bytes.slice(2, 4), 16);
  if (!valid(bytes) || !bytes.startsWith('E3') || !count || bytes.length !== 4 + count * 24) return;
  const rules: ReplacementRow[] = [];
  for (let at = 4; at < bytes.length; at += 24) {
    rules.push({
      address: bytes.slice(at, at + 8),
      length: String(parseInt(bytes.slice(at + 8, at + 16), 16)),
      offset: String(parseInt(bytes.slice(at + 16, at + 24), 16) | 0),
    });
  }
  return compileReplacement(rules).hex === bytes ? rules : undefined;
}

function nativeVerified(match: Native) {
  return match.reencoded_exact === true && match.checksum_known !== false && match.checksum_valid !== false
    && match.sendable !== false;
}

function refineCandidate(match: Native, context: SpecialDecodeContext): { match: Native; impossible: boolean } {
  const kind = match.specialKind;
  if (kind !== 'parameter_injection' && kind !== 'telemetry_replacement') return { match, impossible: false };
  const injection = kind === 'parameter_injection';
  const name = injection ? injectionName : replacementName;
  const snapshot = context.snapshot;
  const hex = clean(String(match.parameters?.[name] ?? ''));
  const source = snapshot ? 'snapshot' : injection ? 'table' : 'payload';
  const base: SpecialDecode = { kind, source, verified: false, payloadHex: hex };
  const fail = (issue: string, impossible = false) => ({ match: { ...match, special: { ...base, issue } }, impossible });
  if (context.snapshotConflict) return fail('生成快照冲突或损坏，无法确定唯一解释');
  if (!nativeVerified(match))
    return fail('原始包校验或完整重编码未通过');
  if (match.specialLayoutUnsupported || !valid(hex)) return fail('不支持的专用指令布局或原码字段缺失');
  if (snapshot && snapshot.commandId !== match.command_id) return fail('指令与生成快照不符', true);
  const pad = match.specialPadByte == null ? undefined : Number(match.specialPadByte).toString(16).padStart(2, '0').toUpperCase();
  let items: ParameterItem[] | undefined;
  let rows: ReplacementRow[] | undefined;
  let payloadHex: string;
  try {
    if (injection) {
      if (snapshot) {
        if (!snapshot.items?.length || snapshot.rows) return fail('生成快照缺少注入参数');
        items = snapshot.items;
      } else {
        if (!context.rows?.length) return fail('缺少参数总表，无法确定各参数的类型和边界');
        items = injectionItems(hex, context.rows, pad);
      }
      payloadHex = compileInjection(items).hex;
    } else {
      const rules = decodeReplacement(hex);
      if (!rules) return fail('遥测替换标识、条数、长度或数据范围不符', true);
      if (snapshot && (!snapshot.rows?.length || snapshot.items)) return fail('生成快照缺少替换规则');
      rows = snapshot?.rows ?? rules;
      payloadHex = compileReplacement(rows).hex;
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : '专用数据反解失败', error instanceof DecodeIssue && error.impossible);
  }
  // Native already compared the complete packet. The only permitted change
  // to its raw field is to remove the encoder's deterministic even-byte fill.
  const encoded = pad && payloadHex.length % 4 === 2 ? payloadHex + pad : payloadHex;
  if (!payloadHex || encoded !== hex) return fail('快照或解析结果重新编码与原始数据不一致');
  const special: SpecialDecode = { ...base, verified: true, payloadHex, items, rows,
    tableRevision: injection ? (snapshot ? snapshot.revision : context.revision) : undefined };
  return { match: { ...match, special, parameters: { ...match.parameters, [name]: payloadHex } }, impossible: false };
}

export function refineSpecialDecode(decoded: Native, context: SpecialDecodeContext = {}): Native {
  if (!Array.isArray(decoded?.matches) || !decoded.matches.some((m: Native) => m.specialKind)) return decoded;
  const candidates = (decoded.matches as Native[]).map((m: Native) => refineCandidate(m, context));
  const possible = candidates.filter(c => !c.impossible).map(c => c.match);
  // A content-bound snapshot is conclusive only when its command and bytes
  // both match. Do not fall back to a different protocol for stale snapshots.
  const confirmed = context.snapshot ? possible.filter(m => m.special?.verified) : possible;
  const unique = confirmed.length === 1 && nativeVerified(confirmed[0])
    && (!confirmed[0].special || confirmed[0].special.verified);
  const matches = unique ? confirmed : candidates.map(c => c.match);
  const result: Native = { ...decoded, matches, candidate_count: matches.length };
  if (unique) {
    result.status = 'UNIQUE_MATCH';
    result.match = matches[0];
    delete result.error_message;
    delete result.error_code;
  } else {
    delete result.match;
    const ambiguity = context.snapshotConflict || possible.length > 1;
    result.status = ambiguity ? 'AMBIGUOUS' : 'DECODE_ERROR';
    result.error_code = ambiguity ? 'BIN_PROTOCOL_AMBIGUOUS' : 'BIN_SPECIAL_UNVERIFIED';
    result.error_message = ambiguity ? '多个候选或生成记录冲突，不能自动确认指令。'
      : possible[0]?.special?.issue ?? matches[0]?.special?.issue ?? '无法确认专用指令。';
  }
  return result;
}
