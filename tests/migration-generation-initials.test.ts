import test from 'node:test';
import assert from 'node:assert/strict';
import { generationValuesWithExplicitPacketInitials, validateGenerationValues } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';

const commonHeaderFields = [
  { name: '业务类型字段', packet_role: 'service_type', input_type: 'uint08', required: true, initial_value: 165 },
  { name: '业务子类型字段', packet_role: 'service_subtype', input_type: 'uint08', required: true, initial_value: 90 },
  { name: '目的地址字段', packet_role: 'destination_address', input_type: 'uint16', required: true, initial_value: 35243 },
];

test('explicit zlq common packet initial values are usable for display and generation validation only', () => {
  const values: Record<string, any> = {};
  const effective = generationValuesWithExplicitPacketInitials(commonHeaderFields, values);
  assert.deepEqual(effective, {
    '业务类型字段': 165,
    '业务子类型字段': 90,
    '目的地址字段': 35243,
  });
  assert.equal(validateGenerationValues(commonHeaderFields, values), undefined);
  assert.deepEqual(values, {}, 'derived values must not be written into recent-input state');
});

test('ordinary legacy definition_default and input_value are not restored as generation input', () => {
  const ordinary = { name: '普通参数', input_type: 'uint08', required: true, definition_default: 7, input_value: 8 };
  const nonCommonHeader = { name: '包版本', packet_role: 'packet_version', input_type: 'uint08', required: true, initial_value: 1 };
  assert.deepEqual(generationValuesWithExplicitPacketInitials([ordinary, nonCommonHeader], {}), {});
  assert.match(validateGenerationValues([ordinary, nonCommonHeader], {}) ?? '', /普通参数为必填/);
});

test('explicit user values and explicit empty values both override packet initial values', () => {
  const fields = [commonHeaderFields[0]];
  assert.deepEqual(generationValuesWithExplicitPacketInitials(fields, { '业务类型字段': 21 }), { '业务类型字段': 21 });
  assert.equal(validateGenerationValues(fields, { '业务类型字段': 21 }), undefined);

  const emptyOverride = { '业务类型字段': '' };
  assert.deepEqual(generationValuesWithExplicitPacketInitials(fields, emptyOverride), emptyOverride);
  assert.match(validateGenerationValues(fields, emptyOverride) ?? '', /业务类型字段为必填/);
});
