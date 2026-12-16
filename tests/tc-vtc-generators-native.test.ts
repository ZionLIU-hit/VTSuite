import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { newZlqCommand } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';
import { injectionName, isParameterInjection } from '../packages/vtsuite-telecommand-ui/src/parameter-table.js';
import { replacementName, isTelemetryReplacement } from '../packages/vtsuite-telecommand-ui/src/telemetry-replacement.js';
import { tcFixture } from './tc-fixtures.js';

type Definition = Record<string, any>;
async function vtcCommands(f: Awaited<ReturnType<typeof tcFixture>>) {
  const { definition } = await f.call('tc.protocol.template', { generatorType: 'normal', packetFormat: 'zlq' });
  const base = newZlqCommand(definition as Definition, 'normal');
  // VTC 1.8 stores generated payloads outside the protocol's header fields.
  const headers = base.parameters.filter((field: Definition) => field.packet_role);
  const command = (id: string, generator_type: string, metadata: Definition = {}, payload: Definition[] = []) => ({
    ...base, command_id: id, name: id === 'N' ? '参数注入 遥测替换' : id,
    generator_type, metadata: { ...base.metadata, ...metadata },
    parameters: [...headers.map((field: Definition) => generator_type === 'memory_write' && field.packet_role === 'service_subtype'
      ? { ...field, initial_value: 4 } : field), ...payload],
  });
  const dump = await f.call('tc.protocol.template', { generatorType: 'memory_dump' });
  return [
    command('A', 'parameter_injection'),
    command('B', 'telemetry_replacement'),
    command('C', 'memory_write', { memory_layout: 'address_length_data', memory_block_field: '内存块数据' },
      [{ name: '内存块数据', input_mode: 'raw', input_type: '原码', type: 'raw', output_type: '值' }]),
    command('D', 'memory_dump', {}, (dump.definition as Definition).parameters),
    command('N', 'normal', {}, base.parameters.filter((field: Definition) => !field.packet_role)),
  ];
}

test('VTC 专用生成器导入、另存与重开保持类型、编号、包头与载荷，普通指令不按名称识别', async t => {
  const f = await tcFixture();
  t.after(() => f.dispose());
  f.scope.sources.find(s => s.id === 'source-dir')!.resourceKind = 'tc_protocol';
  const commands = await vtcCommands(f);
  const source = JSON.stringify({ schema_version: '2.1', logical_commands: commands, resources: [], commands });
  await writeFile(f.protocolPath, source);
  const imported = await f.call('tc.protocol.import', { protocolResourceId: f.protocolResourceId });
  assert.equal(imported.commandCount, 5);
  const saved = await f.call('tc.protocol.saveAs', { protocolResourceId: f.protocolResourceId, expectedVersion: imported.version,
    sourceId: 'source-dir', relativePath: 'copy.json' });
  assert.equal(await readFile(f.protocolPath, 'utf8'), source);
  const inspect = async (protocolResourceId: unknown) => {
    await f.call('tc.protocol.open', { protocolResourceId });
    const describe = async (commandId: string) =>
      (await f.call('tc.command.describe', { protocolResourceId, commandId })).definition as Definition;
    const preview = async (commandId: string, parameters: Definition) => {
      const response = await f.call('tc.command.preview', { protocolResourceId, commandId, parameters });
      assert.equal(response.checksumValid, true);
      return String(response.hex).replaceAll(' ', '');
    };
    const a = await describe('A'), b = await describe('B'), c = await describe('C'), d = await describe('D'), n = await describe('N');
    assert.ok(isParameterInjection(a));
    assert.ok(isTelemetryReplacement(b));
    assert.equal(c.generator_type, 'memory_write');
    assert.equal(d.generator_type, 'memory_dump');
    assert.equal(c.metadata.zlq_memory_layout, true);
    assert.equal(d.metadata.zlq_memory_layout, true);
    assert.ok(!isParameterInjection(n) && !isTelemetryReplacement(n));
    assert.deepEqual(a.parameters.filter((field: Definition) => !field.packet_role).map((field: Definition) => field.name), [injectionName]);
    assert.deepEqual(b.parameters.filter((field: Definition) => !field.packet_role).map((field: Definition) => field.name), [replacementName]);
    const result = [
      await preview('A', { [injectionName]: '00120100120000C03F1234EB90146F' }),
      await preview('B', { [replacementName]: 'E3011122334400000006FFFFFFFE' }),
      await preview('C', { __vtc_memory_blocks: [{ address: '1000', data: 'AABBCC' }] }),
      await preview('D', { 起始地址: 0x1000, 下卸长度: 8 }),
    ];
    // Full frames from VTC ZlqCodec with synthetic inputs, including the
    // packet length, optional fill, E1 dump prefix and CK1/CK2 trailer.
    assert.deepEqual(result, [
      '1B18C000001B3084030000000000040400120100120000C03F1234EB90146FAA9D7D',
      '1B18C000001930840300000000000404E3011122334400000006FFFFFFFEB7E6',
      '1B18C000001730840400000000000404010000100000000003AABBCC18D4',
      '1B18C000001330840300000000000404E1000010000008AA1E76',
    ]);
    return result;
  };
  assert.deepEqual(await inspect(saved.resourceId), await inspect(f.protocolResourceId));
});

test('VTC 专用生成器不允许混入其他载荷或矛盾配置，保留独立协议显式下卸选项', async t => {
  const f = await tcFixture();
  t.after(() => f.dispose());
  const [a, b, c, d] = await vtcCommands(f);
  for (const command of [
    { ...a, parameters: [...a.parameters, { name: 'extra', input_type: 'uint8' }] },
    { ...b, metadata: { parameter_injection: true } },
    { ...c, parameters: a.parameters },
    { ...c, metadata: { ...c.metadata, zlq_memory_layout: false } },
  ]) await assert.rejects(f.call('tc.protocol.validate', { commands: [command] }), { code: 'PROTOCOL_INVALID' });
  const custom = { ...d, metadata: { ...d.metadata, zlq_memory_layout: false } };
  await writeFile(f.protocolPath, JSON.stringify({ schema_version: '2.1', logical_commands: [custom], resources: [], commands: [custom] }));
  const q = { protocolResourceId: f.protocolResourceId, commandId: 'D' };
  await f.call('tc.protocol.open', q);
  assert.equal(((await f.call('tc.command.describe', q)).definition as Definition).metadata.zlq_memory_layout, false);
});
