import assert from 'node:assert/strict';
import test from 'node:test';
import { compileReplacement, isTelemetryReplacement, replacementField } from '../packages/vtsuite-telecommand-ui/src/telemetry-replacement.js';

const base = { address: '0x11223344', length: '6', offset: '-2' };
test('遥测替换每条占 12 字节，负偏移以大端有符号字表示，后续接续前条长度', () => {
  const result = compileReplacement([base, { address: '7', length: '+0x10', offset: '' }]);
  assert.equal(result.hex, 'E3021122334400000006FFFFFFFE000000070000001000000004');
  assert.equal(result.parts[1].automatic, true);
  assert.equal(isTelemetryReplacement({ metadata: { telemetry_replacement: true } }), true);
  assert.equal(replacementField().input_type, '原码');
});
test('遥测替换自动偏移遇到手动覆盖时从新位置继续，溢出须明确处理', () => {
  const auto = { ...base, offset: '' };
  const first = { ...base, offset: '2147483647' };
  assert.equal(compileReplacement([first, auto]).hex, '');
  assert.deepEqual(compileReplacement([first, { ...auto, offset: '8' }, auto]).parts.map(p => p.offset), [2147483647, 8, 14]);
  assert.deepEqual(compileReplacement([base, auto, auto]).parts.map(p => p.offset), [-2, 4, 10]);
  assert.equal(compileReplacement([{ ...base, offset: '-0x80000000', length: '0' }]).hex, 'E301112233440000000080000000');
});
test('遥测替换拒绝错误地址、超界长度和偏移、空表及超过 255 条的规则', () => {
  for (const patch of [{ address: '012345678' }, { address: 'ZZ' }, { length: '1.5' }, { length: '-1' }, { length: '2147483648' },
    { offset: '' }, { offset: '2147483648' }, { offset: '-2147483649' }]) {
    const result = compileReplacement([{ ...base, ...patch }]);
    assert.equal(result.hex, ''); assert.ok(result.error);
  }
  assert.equal(compileReplacement([]).hex, '');
  assert.equal(compileReplacement(Array(256).fill(base)).hex, '');
  const full = compileReplacement(Array(255).fill(base));
  assert.equal(full.hex.slice(0, 4), 'E3FF');
  assert.equal(full.hex.length, (2 + 255 * 12) * 2);
});
