import test from 'node:test';
import assert from 'node:assert/strict';
import { headerOptions } from '../packages/vtsuite-telecommand-ui/src/zlq-header.js';
import { fixedHeaderGroups, lookupPatch, splitFixedHeader, validateHeaderLookup } from '../packages/vtsuite-telecommand-ui/src/zlq-header-editor-model.js';

test('Header editor reads unprefixed HEX, trims names, and flags the first bad row before applying', () => {
  const a = { label: '  测试  ', hex: '84' };
  assert.deepEqual(validateHeaderLookup([a], 8).options, [{ label: '测试', value: 0x84 }]);
  assert.deepEqual(validateHeaderLookup([{ label: '设备', hex: '04 18' }], 16).options, [{ label: '设备', value: 0x0418 }]);
  assert.equal(validateHeaderLookup([a, { label: '测试', hex: '03' }], 8).index, 1);
  assert.equal(validateHeaderLookup([{ label: ' ', hex: '00' }], 8).index, 0);
  for (const hex of ['', 'xz', '100', '-1']) assert.equal(validateHeaderLookup([{ ...a, hex }], 8).index, 0);
  assert.equal(validateHeaderLookup([{ ...a, hex: '10000' }], 16).index, 0);
  assert.deepEqual(validateHeaderLookup([], 16).options, []);
});

test('Explicitly clearing a header lookup survives a JSON round trip without bringing back defaults', () => {
  for (const packet_role of ['destination_address', 'service_type', 'service_subtype']) {
    const field = { packet_role, metadata: { custom: 1 }, initial_value: 35 };
    assert.ok(headerOptions(field).length);
    const options = [{ label: '新增值', value: 35 }];
    const configured = { ...field, ...lookupPatch(field, options) };
    assert.deepEqual(headerOptions(configured), options);
    const cleared = JSON.parse(JSON.stringify({ ...configured, ...lookupPatch(configured, []) }));
    assert.deepEqual(headerOptions(cleared), []);
    assert.deepEqual(cleared.enum_entries, []);
    assert.deepEqual(cleared.enum, {});
    assert.equal(cleared.metadata.custom, 1);
    assert.equal(cleared.initial_value, 35);
    assert.equal(cleared.metadata[packet_role === 'destination_address' ? 'destination_options_configured' : 'header_options_configured'], true);
  }
});

test('Renaming or deleting a legacy named destination preserves the original address', () => {
  const field = {
    packet_role: 'destination_address', initial_value: '原设备',
    input_options: [{ label: '原设备', value: 0x0400 }],
  };
  const update = lookupPatch(field, [{ label: '原设备', value: 0x0418 }]);
  assert.equal(update.initial_value, 0x0400);
  assert.equal(lookupPatch(field, []).initial_value, 0x0400);
  assert.equal(lookupPatch({ ...field, initial_value: '1024' }, []).initial_value, 0x0400);
  assert.equal(lookupPatch({ ...field, input_mode: 'fixed' }, []).initial_value, undefined);
});

test('Grouped HEX controls retain bit boundaries and the upper byte of the 40-bit reserved field', () => {
  const roles: [string, number, string | number | undefined][] = [
    ['packet_version', 3, 0], ['packet_type', 1, 1], ['secondary_header_flag', 1, 1], ['primary_apid', 11, '792'],
    ['sequence_flags', 2, 3], ['sequence_count', 14, 0], ['packet_data_length', 16, undefined],
    ['pus_version', 4, 3], ['pus_flags', 4, 0],
    ['packet_counter', 8, 'AB'], ['spare', 5, 0], ['secondary_apid', 11, 0], ['source_address', 16, '0x00FF'],
  ];
  const rows = roles.map(([packet_role, packet_bit_width, fixed_value], index) => ({
    index, fieldId: packet_role, field: { packet_role, packet_bit_width, fixed_value,
      packet_field_automatic: fixed_value === undefined, packet_fixed_value_configured: fixed_value !== undefined },
  }));
  const groups = fixedHeaderGroups(rows);
  assert.deepEqual(groups.map(g => g.hex), ['1B18', 'C000', '', '30', 'AB000000FF']);
  assert.equal(groups[2].automatic, true);
  for (const value of [0, 0xabcdef1234, 0xffffffffff]) {
    const changes = splitFixedHeader(groups[4].fields, value);
    for (const { index, fixed } of changes) {
      assert.ok(fixed !== undefined && fixed < 2 ** rows[index].field.packet_bit_width);
      rows[index].field.fixed_value = fixed;
    }
    assert.equal(fixedHeaderGroups(rows)[4].hex, value.toString(16).toUpperCase().padStart(10, '0'));
  }
  assert.ok(splitFixedHeader(groups[4].fields, undefined).every(item => item.fixed === undefined));
});
