import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { bitDefinitionsIssue, bitInteger, bitLabel, firstFreeBit } from '../packages/vtsuite-telecommand-ui/src/field-rules.js';
import { packBits, packedBitText, unpackBits } from '../packages/vtsuite-telecommand-ui/src/bit-values.js';
import { ValueEditor } from '../packages/vtsuite-telecommand-ui/src/command-value-editor.js';

const mode = { name: '模式', high_bit: 7, low_bit: 4, candidate_values: [{ label: '测试', value: 10 }] };
const bypass = { name: '直通', high_bit: 3, low_bit: 0 };
const rows = [mode, bypass];

test('bit definitions start with the first free D position, including holes and full-width fields', () => {
  assert.equal(firstFreeBit([], 8), 0);
  assert.equal(firstFreeBit([{...bypass, high_bit: 2},mode], 8), 3);
  assert.equal(firstFreeBit(rows, 8), -1);
  assert.equal(firstFreeBit([{...bypass, high_bit: 62}], 64), 63);
  assert.equal(bitLabel(mode), '模式（D7~D4）');
  assert.equal(bitLabel({name: '', high_bit: 0, low_bit: 0}), 'D0');
  assert.match(bitDefinitionsIssue([], 8), /至少/);
  assert.match(bitDefinitionsIssue([mode, {...bypass, high_bit: 4}], 8), /重叠/);
});

test('candidate values accept VTC decimal and hex tokens and reject invalid or unsafe inputs', () => {
  for (const token of ['10', '+10', 'A', '0xa', '0XA', ' 0x0A ']) assert.equal(bitInteger(token), 10n);
  for (const token of ['-1', '0x', '1.2', '', '1A+', '0x10000000000000000', 2 ** 53]) assert.equal(bitInteger(token), undefined);
  assert.equal(bitDefinitionsIssue([{...mode, candidate_values: [{value: 'F'}]}], 8), '');
  assert.match(bitDefinitionsIssue([{...mode, candidate_values: [{value: '10A'}]}], 8), /超出/);
});

test('generation unpacks the latest packed value and supports old named drafts', () => {
  assert.deepEqual(unpackBits(rows, '0xA5'), ['10','5']);
  assert.deepEqual(unpackBits(rows, 0), ['0','0']);
  assert.deepEqual(unpackBits(rows, {模式:'测试', 1: '0xB'}), ['10','11']);
  assert.equal(packBits(rows, 8, ['10','0xB']), '0xAB');
  assert.equal(packBits(rows, 8, ['','1']), '0x1');
  assert.equal(packBits([bypass], 8, ['2'], '0xA0'), '0xA2');
  assert.throws(() => packBits(rows, 8, ['10','16']), /15/);
  assert.throws(() => packBits(rows, 8, ['10','']), /15/);
  assert.throws(() => packBits(rows, 8, ['10','1'], '0x100'), /超出/);
});

test('same-name bit ranges remain independent and 64-bit values round-trip exactly', () => {
  const bits = [{...bypass, high_bit: 63, low_bit: 60}, bypass];
  assert.equal(packBits(bits, 64, ['F','5']), '0xF000000000000005');
  assert.deepEqual(unpackBits(bits, '0xF000000000000005'), ['15','5']);
  const wide = [{...bypass, high_bit: 63}];
  assert.equal(packBits(wide, 64, ['18446744073709551615']), '0xFFFFFFFFFFFFFFFF');
  assert.equal(packedBitText(rows, 8, {模式:'测试',直通:5}), '0xA5');
  assert.equal(packedBitText(rows, 8, 0), '0x0');
  const html = renderToStaticMarkup(React.createElement(ValueEditor, {
    field: { name:'状态字', input_type:'按位编辑', output_type:'uint08', bit_items: rows },
    value:{模式:'测试',直通:5}, onChange() {}, onBits() {},
  }));
  assert.match(html, /0xA5/);
  assert.match(html, /D7~D4/);
});
