import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeNativePacketHeaders } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';
import { packetRoleLabel } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';

test('field name labels use name for regular fields and localized roles only for Native packet_role fields', () => {
  assert.equal(packetRoleLabel({ name: '参数08', description: '工程量', remark: '验收参数8' }), '参数08');
  assert.equal(packetRoleLabel({ name: 'service_type', packet_role: 'service_type', description: 'native alternate label' }), '业务类型');
  assert.equal(packetRoleLabel({ name: 'CustomField', packet_role: 'custom_role', description: 'engineering comment' }), 'CustomField');
});

function nativeTemplate(): Record<string, any>[] {
  return [
    { name: 'template_sample', input_type: 'uint08', metadata: { belongs: 'template-example-only' } },
    ...Array.from({ length: 17 }, (_, index) => ({
      name: `role_${index}`, packet_role: index === 2 ? 'destination_address' : `role_${index}`,
      packet_bit_offset: index * 8, packet_bit_width: 8, packet_fixed_value_configured: true,
    })),
  ];
}

test('Native packet_format conversion extracts only canonical packet_role headers and preserves every payload field', () => {
  const payload = Array.from({ length: 13 }, (_, index) => ({ name: `payload_${index}`, input_type: 'uint08', metadata: { index, userField: `keep-${index}` } }));
  const oldHeader = { name: 'old_destination_name', packet_role: 'destination_address', initial_value: 31, metadata: { userHeader: true } };
  const existing = [oldHeader, ...payload];

  const zlq = mergeNativePacketHeaders(existing, nativeTemplate());
  assert.equal(zlq.length, 30, '17 canonical header roles plus the 13 original payload parameters');
  assert.equal(zlq.some(field => field.metadata?.belongs === 'template-example-only'), false);
  assert.deepEqual(zlq[2], oldHeader, 'the configured destination header including metadata is preserved');
  assert.deepEqual(zlq.slice(-13), payload, 'payload parameters and all unknown metadata stay in order');

  // A tw2 editor round trip keeps the fields; switching back to zlq only
  // merges Native roles again, never inserting the template example field.
  const tw2 = [...zlq];
  const backToZlq = mergeNativePacketHeaders(tw2, nativeTemplate());
  assert.equal(backToZlq.length, 30);
  assert.deepEqual(backToZlq.slice(-13), payload);
  assert.equal(backToZlq.filter(field => field.packet_role === 'destination_address').length, 1);
  assert.deepEqual(backToZlq[2], oldHeader);
});

test('an incomplete or duplicate Native role schema is rejected before changing the command', () => {
  const existing = [{ name: 'payload_0', metadata: { retain: true } }];
  const invalid = nativeTemplate().filter(field => field.packet_role !== 'destination_address');
  assert.throws(() => mergeNativePacketHeaders(existing, invalid), /未返回完整 zlq 默认包头字段/);
  const duplicate = nativeTemplate(); duplicate.push({ name: 'duplicate_role', packet_role: 'destination_address' });
  assert.throws(() => mergeNativePacketHeaders(existing, duplicate), /重复 packet_role/);
  assert.deepEqual(existing, [{ name: 'payload_0', metadata: { retain: true } }]);
});
