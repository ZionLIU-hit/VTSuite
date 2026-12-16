import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryHeaders } from '../packages/vtsuite-telecommand-ui/src/memory-input.js';
import { parseHeaderHex } from '../packages/vtsuite-telecommand-ui/src/zlq-header.js';
import { validateGenerationValues } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';

const fields = [
  { name: 'service', packet_role: 'service_type', input_type: 'uint08', initial_value: 0x84, input_options: [{ label: '84', value: 0x84 }] },
  { name: 'sub', packet_role: 'service_subtype', input_type: 'uint08', initial_value: 3, input_options: [{ label: '03', value: 3 }] },
  { name: '目的单机', packet_role: 'destination_address', input_type: 'uint16', initial_value: '1028', required: false, input_options: [{ label: '飞控', value: 0x0404 }] },
];

test('ZLQ header suggestions allow custom HEX values without relaxing lookup validation for payload fields', () => {
  const edits = { service_type: parseHeaderHex('84', 8)!, service_subtype: parseHeaderHex('0xA4', 8)!, destination_address: parseHeaderHex('0418', 16)! };
  const { parameters, error } = memoryHeaders(fields, edits);
  assert.equal(error, undefined);
  assert.deepEqual(parameters, { service: 132, sub: 164, 目的单机: 1048 });
  assert.equal(validateGenerationValues(fields, parameters), undefined);
  assert.match(validateGenerationValues([{ ...fields[2], packet_role: undefined }], parameters)!, /必须从协议定义的选项中选择/);
});

test('explicitly cleared fields and malformed or overflowing headers block a preview even when defaults exist', () => {
  for (const destination_address of ['', -1, 65536, 1.25] as const) {
    assert.ok(memoryHeaders(fields, { destination_address }).error);
    assert.ok(validateGenerationValues(fields, { 目的单机: destination_address }));
  }
  assert.ok(validateGenerationValues(fields, { service: 256 }));
  assert.ok(validateGenerationValues(fields, { sub: '0x100' }));
  assert.ok(validateGenerationValues(fields, { sub: '0xGG' }));
  assert.equal(memoryHeaders(fields, { destination_address: 0 }).parameters.目的单机, 0);
});

test('memory generation uses editable protocol names only, respects fixed values and legacy decimal defaults', () => {
  const fixed = { ...fields[1], input_mode: 'fixed', fixed_value: 4 };
  const { rows, parameters, error } = memoryHeaders([...fields.slice(0, 1), fixed, fields[2], { name: '数据', input_mode: 'parameter' }],
    { service_subtype: 99 });
  assert.equal(error, undefined);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].fixed, true);
  assert.equal(rows[1].value, 4);
  assert.deepEqual(parameters, { service: 0x84, 目的单机: 0x0404 });
  assert.equal(fields[2].initial_value, '1028');
});
