import assert from 'node:assert/strict';
import test from 'node:test';
import { compileReplacement } from '../packages/vtsuite-telecommand-ui/src/telemetry-replacement.js';
import { removeReplacementRow, replacementSymbol, retainManualReplacements } from '../packages/vtsuite-telecommand-ui/src/telemetry-replacement-symbols.js';

const symbol = { name: 'value', qualified_name: 'Sensor.value', address: '0x000001af',
  fixed_address: true, readable: true, type_name: 'uint32_t', size: '4' };

test('固件变量保留限定名和类型，按 VTC 的 HEX 地址与十进制长度转换', () => {
  const { row, issue } = replacementSymbol(symbol);
  assert.equal(issue, '');
  assert.deepEqual(row, { variable: 'Sensor.value', address: '000001AF', dataType: 'uint32_t', length: '4', offset: '' });
  const other = replacementSymbol({ ...symbol, qualified_name: '', address: '0x0000ffffffff', size: '10' });
  assert.equal(other.row.variable, 'value');
  assert.equal(other.issue, '');
  const encoded = compileReplacement([{ ...row, offset: '-2' }, other.row]);
  assert.equal(encoded.hex, 'E302000001AF00000004FFFFFFFEFFFFFFFF0000000A00000002');
});

test('无固定地址、不可读、越界地址和异常长度不能加入替换条目', () => {
  for (const patch of [{ fixed_address: false }, { readable: false }, { address: '' }, { address: 'g' },
    { address: '100000000' }, { size: '0' }, { size: '1.5' }, { size: '2147483648' }])
    assert.ok(replacementSymbol({ ...symbol, ...patch }).issue, JSON.stringify(patch));
});

test('首行移除保留首个自动偏移，中间移除按手动断点重新接续', () => {
  const { row } = replacementSymbol(symbol);
  const rules = [{ ...row, offset: '-10' }, row, { ...row, length: '2' }, { ...row, offset: '60' }, row];
  const kept = removeReplacementRow(rules, 0);
  assert.equal(kept[0].offset, '-6');
  assert.deepEqual(compileReplacement(kept).parts.map(p => p.offset), [-6, -2, 60, 64]);
  assert.deepEqual(compileReplacement(removeReplacementRow(rules, 1)).parts.map(p => p.offset), [-10, -6, 60, 64]);
  assert.equal(row.offset, '');
  assert.deepEqual(removeReplacementRow([row], 0), []);
});

test('切换固件清理旧变量，同时保留手工条目的地址和原始有效偏移', () => {
  const { row } = replacementSymbol(symbol);
  const manual = {address:'00FF', length:'6', offset:''};
  const mixed = [{...row, offset:'-10'}, manual, row, manual, manual];
  const retained = retainManualReplacements(mixed);
  assert.deepEqual(retained.map(r => r.address), ['00FF','00FF','00FF']);
  assert.deepEqual(compileReplacement(retained).parts.map(p => p.offset), [-6, 4, 10]);
  assert.deepEqual(retainManualReplacements([row]), []);
});
