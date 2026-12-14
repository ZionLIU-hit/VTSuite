import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileInjection, injectionName, type ParameterDefinition } from '../packages/vtsuite-telecommand-ui/src/parameter-table.js';
import { compileReplacement, replacementName } from '../packages/vtsuite-telecommand-ui/src/telemetry-replacement.js';
import { decodeInjection, decodeReplacement, refineSpecialDecode } from '../packages/vtsuite-telecommand-ui/src/special-decode.js';

function field(code: string, type: string, extra: Partial<ParameterDefinition> = {}): ParameterDefinition {
  return { code, type, row: 1, name: code, little: false, options: [], symbol: '', unit: '', description: '',
    variable: '', initial: '', group: '', ...extra };
}
function packet(hex: string) {
  const matches = [
    { specialKind: 'parameter_injection', command_id: 'IN', parameters: { [injectionName]: hex, service_type: 132 } },
    { specialKind: 'telemetry_replacement', command_id: 'TM', parameters: { [replacementName]: hex, service_type: 132 } },
  ].map(m => ({ ...m, specialPadByte: 0xaa, reencoded_exact: true, checksum_known: true, checksum_valid: true }));
  return { status: 'AMBIGUOUS', matches, error_message: '多个候选', error_code: 'BIN_PROTOCOL_AMBIGUOUS', candidate_count: 2 };
}

const base = [field('0012', 'uint8'), field('0013', 'float32', { little: true })];
test('ZLQ shared templates distinguish a verified injection and remove only encoder-owned fill', () => {
  const source = packet('00 12 01 00 13 00 00 C0 3F AA');
  const decoded = refineSpecialDecode(source, { rows: base, revision: 'v1' });
  assert.equal(decoded.status, 'UNIQUE_MATCH');
  assert.equal(decoded.match.command_id, 'IN');
  assert.equal(decoded.candidate_count, 1);
  assert.equal(decoded.error_message, undefined);
  assert.equal(decoded.match.special.tableRevision, 'v1');
  assert.deepEqual(decoded.match.special.items.map((x: any) => x.value), ['1', '1.5']);
  const body = compileInjection(decoded.match.special.items).hex;
  assert.equal(body, '00120100130000C03F');
  assert.equal(decoded.match.parameters[injectionName], body);
  assert.equal(decoded.match.parameters.service_type, 132);
  assert.equal(source.matches[0].parameters[injectionName], '00 12 01 00 13 00 00 C0 3F AA');
  assert.equal(refineSpecialDecode(packet('0012AAAA'), { rows: base }).match.special.items[0].value, '170');
  const ending = refineSpecialDecode(packet('001400AA'), { rows: [field('0014','uint16')] });
  assert.equal(ending.match.special.payloadHex, '001400AA');
  assert.equal(refineSpecialDecode(packet('001201BB'), { rows: base }).status, 'DECODE_ERROR');
});

test('injection preserves signed types, 64-bit precision, byte order, float bit patterns, enum keys and fixed raw fields', () => {
  const fields = [field('0001', 'int8'), field('0002', 'uint64', { little: true }), field('0003', 'int64'),
    field('0004', 'float32'), field('0005', 'float64', { little: true }), field('0006', 'raw', { rawLength: 3 }),
    field('0007', 'uint16', { options: [{ value: '0x0012', label: '正常' }] })];
  const values = ['-128', '18446744073709551615', '-9223372036854775808', '-0', '0x7FF8000000001234', '0012AA', '0x0012'];
  const hex = compileInjection(fields.map((f, i) => ({ field: f, value: values[i] }))).hex;
  const items = decodeInjection(hex, fields)!;
  assert.deepEqual(items.map(i => i.value), values);
  assert.equal(compileInjection(items).hex, hex);
  assert.equal(decodeInjection('000900', fields), undefined);
  assert.equal(decodeInjection('000700FF', fields), undefined);
  assert.equal(decodeInjection('000100', [...fields, fields[0]]), undefined);
  assert.equal(decodeInjection('0006FF', fields), undefined);
  assert.equal(decodeInjection('0006AABB', [field('0006','raw')]), undefined);
});

test('replacement length, count and signed offsets must round-trip, including negative limits', () => {
  const hex = 'E3021122334400000006FFFFFFFE000000070000001000000004';
  const rows = decodeReplacement(hex)!;
  assert.deepEqual(rows, [{address:'11223344', length:'6', offset:'-2'}, {address:'00000007', length:'16', offset:'4'}]);
  assert.equal(compileReplacement(rows).hex, hex);
  assert.equal(decodeReplacement('E301000000010000000080000000')![0].offset, '-2147483648');
  for (const invalid of ['E300', 'E301', hex + 'AA', hex.slice(0,-2), 'E30100000001FFFFFFFF00000000'])
    assert.equal(decodeReplacement(invalid), undefined);
  const result = refineSpecialDecode(packet(hex), {rows: base});
  assert.equal(result.status, 'UNIQUE_MATCH');
  assert.equal(result.match.command_id, 'TM');
  assert.deepEqual(result.match.special.rows, rows);
  const snapshot = { commandId: 'TM', revision: '', rows: [rows[0], { ...rows[1], offset: '' }] };
  assert.equal(refineSpecialDecode(packet(hex), {snapshot}).match.special.rows[1].offset, '');
});

test('shared BIN with two valid interpretations, missing table or damaged snapshots is never auto-confirmed', () => {
  const hex = 'E301000000010000000600000004';
  const source = packet(hex);
  const rows = [field('E301','raw',{rawLength:12})];
  assert.equal(refineSpecialDecode(source, {rows}).status, 'AMBIGUOUS');
  assert.equal(refineSpecialDecode(source).status, 'AMBIGUOUS');
  assert.equal(refineSpecialDecode(source, {rows:[field('E301','raw')]}).status, 'AMBIGUOUS');
  const items = [{field:field('E301','raw'), value:hex.slice(4)}];
  const snapshot = { commandId:'IN', items, revision:'old' };
  const chosen = refineSpecialDecode(source,{rows:base, snapshot});
  assert.equal(chosen.match.command_id,'IN');
  assert.equal(chosen.match.special.source,'snapshot');
  assert.equal(chosen.match.special.tableRevision,'old');
  assert.equal(refineSpecialDecode(source,{rows, snapshotConflict:true}).status,'AMBIGUOUS');
  const stale = { ...snapshot, items:[{field:items[0].field, value:'00'}] };
  assert.equal(refineSpecialDecode(source,{rows, snapshot:stale}).match,undefined);
  assert.equal(refineSpecialDecode(source,{rows, snapshot:{...snapshot,commandId:'OTHER'}}).match,undefined);
});

test('unverified checksum, missing field and unknown-length raw cannot become a unique decoded match', () => {
  const sample = packet('001201AA').matches[0];
  for (const candidate of [{ ...sample, checksum_valid:false }, { ...sample, reencoded_exact:false },
    { ...sample, parameters:{} }, { ...sample, specialLayoutUnsupported:true }]) {
    const decoded = refineSpecialDecode({status:'UNIQUE_MATCH',match:candidate,matches:[candidate]},{rows:base});
    assert.equal(decoded.status,'DECODE_ERROR');
    assert.equal(decoded.match,undefined);
    assert.ok(decoded.matches[0].special.issue);
  }
  const generic = { status:'UNIQUE_MATCH', matches:[{command_id:'plain'}] };
  assert.equal(refineSpecialDecode(generic), generic);
});

test('excluding invalid special candidates cannot promote a failed ordinary candidate', () => {
  const source = packet('FFFF0000');
  const plain = { command_id: 'ordinary', reencoded_exact: true, checksum_known: false, sendable: false };
  const decoded = refineSpecialDecode({ ...source, matches: [...source.matches, plain] }, { rows: base });
  assert.equal(decoded.status, 'DECODE_ERROR');
  assert.equal(decoded.match, undefined);
  const valid = { ...plain, checksum_known: true, checksum_valid: true, sendable: true };
  const shared = packet('001201AA');
  const ambiguous = refineSpecialDecode({ ...shared, matches: [...shared.matches, valid] }, { rows: base });
  assert.equal(ambiguous.status, 'AMBIGUOUS');
  assert.equal(ambiguous.match, undefined);
});
