import test from 'node:test';
import assert from 'node:assert/strict';
import { generatorPayload, newZlqCommand, packetPosition, reusePacketLayout, vtcPacketDefaults } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

const template = [
  'packet_version', 'packet_type', 'secondary_header_flag', 'primary_apid', 'sequence_flags', 'sequence_count',
  'packet_data_length', 'pus_version', 'pus_flags', 'service_type', 'service_subtype', 'packet_counter', 'spare',
  'secondary_apid', 'source_address', 'destination_address', 'packet_checksum',
].map(name => ({ packet_role: name, name }));
const prefix = { name: 'prefix', input_mode: 'fixed', fixed_value: 11, metadata: { shared_packet_field: true, packet_position: 'prefix' } };
const suffix = { name: 'suffix', input_mode: 'fixed', fixed_value: 12, metadata: { shared_packet_field: true, packet_position: 'suffix' } };
const source = {
  name: 'source', command_id: 'source', packet_format: 'zlq', format: { fill_byte: '00' },
  command_packet_template: { compiled_format: { packet_format: 'zlq', fill_byte: 'AA' } },
  parameters: [...vtcPacketDefaults(template, 'normal'), prefix, { name: 'source_payload' }, suffix],
  metadata: { pad_payload_to_even: true, parameter_injection: true }, target_type: 'standard',
};

test('ZLQ defaults use the 1B18 C000 30 header with generator-specific subtype, checksum and no sample payload', () => {
  for (const generator of ['normal', 'memory_dump', 'memory_write']) {
    const headers = vtcPacketDefaults([...template, { name: 'sample' }], generator);
    assert.equal(headers.length, 17);
    const byRole = Object.fromEntries(headers.map(field => [field.packet_role, field]));
    const fixed = (key: string) => byRole[key].fixed_value;
    assert.equal(fixed('packet_version') << 13 | fixed('packet_type') << 12 | fixed('secondary_header_flag') << 11 | fixed('primary_apid'), 0x1b18);
    assert.equal(fixed('sequence_flags') << 14 | fixed('sequence_count'), 0xc000);
    assert.equal(fixed('pus_version') << 4 | fixed('pus_flags'), 0x30);
    assert.equal(byRole.service_type.initial_value, 0x84);
    assert.equal(byRole.service_subtype.initial_value, generator === 'memory_write' ? 4 : 3);
    assert.equal(byRole.destination_address.initial_value, 0x0404);
    assert.equal(byRole.packet_checksum.checksum.algorithm, 'ck1_ck2');
  }
  assert.throws(() => vtcPacketDefaults(template.slice(1), 'normal'), /缺失/);
  assert.ok(template.every(field => !('fixed_value' in field)));
});

test('layout reuse replaces shared constants, retains target values and cannot import interface or injection state', () => {
  const target = { metadata: { keep: 27 }, parameters: [{ ...prefix, fixed_value: 111 }, { name: 'mine', metadata: { x: 7 } }, { name: 'private', input_mode: 'fixed' }] };
  const patch = reusePacketLayout(target, source);
  assert.deepEqual(patch.parameters.slice(17), [prefix, ...target.parameters.slice(1), suffix]);
  assert.equal(patch.format.fill_byte, 'AA');
  assert.deepEqual(patch.metadata, { keep: 27, pad_payload_to_even: true });
  assert.ok(!('target_type' in patch));
  assert.equal(packetPosition(patch.parameters.at(-1)!), 'suffix');
  patch.parameters[17].fixed_value = 99;
  assert.equal(prefix.fixed_value, 11);
  assert.throws(() => reusePacketLayout({ ...target, parameters: [{ name: 'suffix' }] }, source), /重名/);
  assert.throws(() => reusePacketLayout({ ...target, generator_type: 'memory_write' }, source), /专用生成器/);
  assert.throws(() => reusePacketLayout({ ...target, metadata: { parameter_injection: true } }, { parameters: [] }), /仅支持/);
});

test('draft search, pagination and export use replacement fields and synchronize compiled_format', async () => {
  const original = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'test' }) };
  const controller = new TelecommandController(library as any, async () => ({ status: 'OK' }));
  try {
    const draft = createProtocolDraft({ resourceId: 'r', version: '1', commands: [source] });
    const parameters = [...template, ...Array.from({ length: 220 }, (_, index) => ({ name: 'item' + index }))];
    const format = { packet_format: 'zlq', fill_byte: 'BB' };
    controller.patch({ protocolDraft: draft, protocol: { status: 'OK', resourceId: 'r' }, commandId: 'source', definition: source, commandPatch: { parameters, format } });
    await controller.searchFields();
    assert.equal(controller.getSnapshot().nextFieldOffset, 200);
    await controller.loadFields();
    assert.equal(controller.getSnapshot().fields.at(-1)?.field.name, 'item219');
    controller.patch({ fieldQuery: 'item219' });
    await controller.searchFields();
    controller.editField(0, { fixed_value: 1 });
    const result = controller.snapshotForExport().commands[0];
    assert.equal(result.parameters[0].packet_role, 'packet_version');
    assert.equal(result.parameters[0].fixed_value, 1);
    assert.deepEqual(result.command_packet_template.compiled_format, format);
  } finally {
    await controller.dispose();
    if (original === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = original;
  }
});

test('new parameter injection uses a normal ZLQ protocol with one raw payload and coherent mirrors', () => {
  const command = newZlqCommand({ parameters: [...template, { name: 'old' }], format: { checksum_bytes: 1 } }, 'parameter_injection');
  assert.equal(command.generator_type, 'normal');
  assert.deepEqual(command.command_packet_template.compiled_format, command.format);
  assert.equal(command.format.checksum_bytes, 1);
  assert.equal(command.metadata.parameter_injection, true);
  assert.equal(command.metadata.pad_payload_to_even, true);
  assert.equal(command.parameters.length, 18);
  assert.equal(command.parameters.at(-1)?.input_mode, 'raw');
});

test('telemetry replacement, parameter injection and standard payloads are mutually exclusive', () => {
  const old = { parameter_injection: true, zlq_memory_layout: true, keep: 'metadata' };
  const command = newZlqCommand({ parameters: [...template, { name: 'unrelated' }], metadata: old }, 'telemetry_replacement');
  assert.equal(command.generator_type, 'normal');
  assert.equal(command.packet_format, 'zlq');
  assert.deepEqual(command.metadata, { keep: 'metadata', telemetry_replacement: true, pad_payload_to_even: true });
  assert.equal(command.parameters.length, 18);
  assert.equal(command.parameters.at(-1)?.input_mode, 'raw');
  assert.equal(command.parameters.find(field => field.packet_role === 'service_subtype')?.initial_value, 3);
  assert.throws(() => reusePacketLayout(command, source), /专用生成器/);
  assert.throws(() => reusePacketLayout(command, { packet_format: 'tw2' }), /仅支持/);
  const switched = generatorPayload(template, 'parameter_injection', command.metadata);
  assert.equal(switched.metadata.parameter_injection, true);
  assert.ok(!('telemetry_replacement' in switched.metadata));
  assert.notEqual(command.parameters.at(-1)?.name, switched.payload[0].name);
  assert.deepEqual(generatorPayload(template, 'normal', switched.metadata).metadata, { keep: 'metadata', pad_payload_to_even: true });
});

test('新建 ZLQ 内存指令区分数据单元、变长块与 E1 下卸', () => {
  const base = { parameters: template, format: { checksum_bytes: 1 } };
  const cells = newZlqCommand(base, 'memory_write');
  const blocks = newZlqCommand(base, 'memory_write', true);
  const dump = newZlqCommand(base, 'memory_dump');
  assert.ok(!cells.metadata.zlq_memory_layout);
  assert.equal(blocks.metadata.zlq_memory_layout, true);
  assert.equal(dump.metadata.zlq_memory_layout, true);
  assert.equal(blocks.parameters.find(f => f.packet_role === 'service_subtype')?.initial_value, 4);
  assert.equal(dump.parameters.find(f => f.packet_role === 'service_subtype')?.initial_value, 3);
});
