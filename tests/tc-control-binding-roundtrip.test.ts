import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { cloneCommand, commandChanges, createProtocolDraft, type CommandDefinition } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { tcFixture } from './tc-fixtures.js';

const original = { node: 'VXWORK', function_id: 221, interface_id: 39, unit_id: 11, split_994: false };
const edited = { ...original, function_id: 4660, interface_id: 43981, unit_id: 254 };
const aliases = [{ name: '历史名称', category: '演示' }];

for (const packet_format of ['sunwise_control', 'custom']) {
  test('Qt preserves independent control IDs for copies with identical payloads: ' + packet_format, async t => {
    const f = await tcFixture();
    t.after(() => f.dispose());
    const base = { protocolResourceId: f.protocolResourceId };
    await writeFile(f.protocolPath, JSON.stringify({ commands: [{
      command_id: 'OLD', name: '原指令', target_type: 'standard', generator_type: 'normal', packet_format,
      format: { packet_id: '0000', packet_control: '0000', include_header: false },
      metadata: { sunwise_control: original, sunwise_aliases: aliases },
      parameters: [{ name: '数据', input_type: 'hex', required: true }],
    }] }));
    const { version } = await f.call('tc.protocol.open', base);
    const describe = async (commandId: string) =>
      (await f.call('tc.command.describe', { ...base, commandId })).definition as CommandDefinition;
    const source = await describe('OLD');
    const draft = createProtocolDraft({ resourceId: f.protocolResourceId, version: String(version), commands: [source] });
    const copy = cloneCommand(draft, 'OLD', 'NEW', '副本', { function_id: '4660', interface_id: '43981', unit_id: '254' });
    assert.deepEqual(commandChanges(copy).map(row => row.commandId), ['NEW']);
    assert.deepEqual(draft.commands[0].metadata.sunwise_control, original);
    await f.call('tc.protocol.update', { ...base, expectedVersion: version, commandChanges: commandChanges(copy) });
    await f.call('tc.protocol.close', base);
    const { version: protocolVersion } = await f.call('tc.protocol.open', base);
    const bindings = { OLD: original, NEW: edited };
    for (const [commandId, binding] of Object.entries(bindings)) {
      const command = await describe(commandId);
      assert.deepEqual(command.metadata.sunwise_control, binding);
      assert.deepEqual(command.metadata.sunwise_aliases, aliases);
      const query = { ...base, commandId, parameters: { 数据: '02018A' } };
      const preview = await f.call('tc.command.preview', query);
      assert.deepEqual(preview.vtcControl, binding);
      assert.equal(preview.hex, '02 01 8A');
      await f.call('tc.command.generate', { ...query, saveTo: {
        sourceId: 'source-dir', relativePath: commandId + '.bin', protocolVersion,
        catalog: { commandName: command.name },
      } });
    }
    await f.call('tc.protocol.close', base);
    // Check both after the second generation. The payload hash alone cannot identify the binding.
    for (const [commandId, binding] of Object.entries(bindings)) {
      const bin = { resourceId: resourceId('source-dir', commandId + '.bin') };
      const { metadata, payloadHash } = await f.call('tc.bin.verify', bin);
      const saved = metadata as Record<string, unknown>;
      assert.equal(saved.sourceCommandId, commandId);
      assert.deepEqual(saved.vtcControl, binding);
      assert.equal(saved.vtcControlOverride, undefined);
      assert.equal((await f.call('tc.bin.read', { ...bin, expectedVersion: payloadHash })).hex, '02 01 8A');
    }
    const savedProtocol = await readFile(f.protocolPath);
    await f.call('tc.protocol.open', base);
    const command = await describe('NEW');
    for (const bad of [{ function_id: 65536 }, { interface_id: -1 }, { unit_id: 256 }, { unit_id: 1.5 }]) {
      const metadata = { ...command.metadata, sunwise_control: { ...edited, ...bad } };
      await assert.rejects(f.call('tc.protocol.update', { ...base, expectedVersion: protocolVersion,
        commandChanges: [{ commandId: 'NEW', definition: { ...command, metadata } }],
      }), { code: 'PROTOCOL_INVALID' });
    }
    assert.deepEqual(await readFile(f.protocolPath), savedProtocol);
  });
}
