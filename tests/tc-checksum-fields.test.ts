import assert from 'node:assert/strict';
import test from 'node:test';
import { automaticFieldText } from '../packages/vtsuite-telecommand-ui/src/command-value-editor.js';
import { fieldSumLabels, splitFieldSum } from '../packages/vtsuite-telecommand-ui/src/field-rules.js';

test('checksum editor preserves each algorithm and independent bit inversion', () => {
  assert.deepEqual(Object.keys(fieldSumLabels), ['sum', 'word_sum_be', 'ck1_ck2']);
  for (const algorithm of Object.keys(fieldSumLabels)) {
    for (const invert of [true, false]) {
      const id = algorithm + (invert ? '_not' : '');
      assert.deepEqual(splitFieldSum(id), { algorithm, invert, supported: true });
    }
  }
  assert.equal(splitFieldSum('sum_not_not').supported, false);
  assert.equal(splitFieldSum('unknown').supported, false);
});

test('automatic field values use current preview across HEX pages, never stale or unconfigured bytes', () => {
  const checksum = { name: '校验', input_type: '校验和', checksum: { result_type: 'uint8' } };
  const length = { name: '长度', input_type: '自动长度' };
  const preview = { byteOffset: 4096, hex: 'FF', fieldMap: [],
    fieldChecksums: [{ fieldIndex: 3, value: 10, valid: true }, { fieldIndex: 8, value: 0, valid: false }],
    fieldLengths: { 0: 0 } };
  assert.equal(automaticFieldText(checksum, undefined, 3), '自动计算');
  assert.equal(automaticFieldText(checksum, preview, 3), '0x0A');
  assert.equal(automaticFieldText(checksum, preview, 4), '自动计算');
  assert.equal(automaticFieldText({ packet_role: 'packet_checksum', output_type: 'uint16' }, preview, 8), '未配置算法');
  assert.equal(automaticFieldText({ packet_role: 'packet_checksum', output_type: 'uint16' }, preview, 3), '0x000A');
  assert.equal(automaticFieldText(length, undefined, 0), '自动计算');
  assert.equal(automaticFieldText(length, preview, 0), '0');
});
