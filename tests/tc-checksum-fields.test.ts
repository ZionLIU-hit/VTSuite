import { wireFieldOptions } from '../packages/vtsuite-telecommand-ui/src/wire-range.js';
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

test('range picker orders header bytes, excludes trailers and respects the checksum position', () => {
  const rows = [{name:'service_type',packet_role:'service_type',packet_bit_offset:56},
    {name:'packet_checksum',packet_role:'packet_checksum'}, {name:'A'}, {name:'sum'}, {name:'B'}]
    .map((field,index) => ({field,index}));
  const tw2 = wireFieldOptions('tw2', true, rows, 3);
  assert.deepEqual(tw2.fieldNames, ['@tw2:0-1','@tw2:2-3','@tw2:4-5','@tw2:6-6','@tw2:7-7','A']);
  assert.deepEqual(wireFieldOptions('tw2', false, rows, 3).fieldNames, ['A']);
  assert.deepEqual(wireFieldOptions('sunwise_control', true, rows, 3).fieldNames, ['A']);
  const zlq = wireFieldOptions('zlq', true, rows, 3, {start_field:'service_type'});
  assert.equal(zlq.fieldNames[0], '@zlq:0-1');
  assert.ok(zlq.fieldNames.includes('service_type'));
  assert.ok(!zlq.fieldNames.includes('packet_checksum'));
  assert.deepEqual(zlq.fieldNames.slice(-2), ['@zlq:14-15','A']);
});
