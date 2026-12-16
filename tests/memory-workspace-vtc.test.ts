import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tcFixture } from './tc-fixtures.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { newZlqCommand } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';
import { destinationHex, manualBlockSize, memoryInputs, parseDestination, type MemoryRow } from '../packages/vtsuite-telecommand-ui/src/memory-input.js';

const hexRow: MemoryRow = { symbol: { id: -1 }, value: '11 22 FF', length: '', manual: { address: '00001000', encoding: 'raw' } };
const numericRow: MemoryRow = { symbol: { id: -2 }, value: '258，772', length: '', manual: { address: '0x2000', encoding: 'uint16|little' } };

test('VTC memory input shows HEX destination, block byte count and symbol dump lengths', () => {
  assert.equal(destinationHex({ initial_value: 1028 }), '0404');
  assert.equal(parseDestination('0404'), 1028);
  assert.equal(parseDestination('0xabcd'), 43981);
  assert.equal(parseDestination('10000'), undefined);
  assert.equal(manualBlockSize(hexRow), 3);
  assert.equal(manualBlockSize(numericRow), 4);
  assert.equal(manualBlockSize({ ...numericRow, value: '1,,2' }), 0);
  assert.deepEqual(memoryInputs('dump', [{ symbol: { id: 1, name: 'value' }, length: '4', value: '' }]), [{ symbolId: 1, qualifiedName: 'value', length: '4' }]);
});

test('ZLQ manual blocks need no firmware, preserve mixed insertion order and round-trip preview to BIN', async () => {
  const f = await tcFixture();
  try {
    const template = await f.call('tc.protocol.template', { generatorType: 'memory_write', packetFormat: 'zlq' });
    const command = newZlqCommand(template.definition as Record<string, any>, 'memory_write', true);
    const definition = { ...command, name: '内存块', command_id: 'BLOCKS' };
    await writeFile(f.protocolPath, JSON.stringify({ commands: [definition] }));
    const query = { protocolResourceId: f.protocolResourceId, commandId: 'BLOCKS', headerParameters: { destination_address: 0x2701 } };
    const preview = async (rows: MemoryRow[]) => f.call('tc.memory.write.preview', { ...query, operations: memoryInputs('write', rows) });
    const raw = await preview([hexRow, numericRow]);
    const bytes = String((raw.previews as any[])[0].hex).replace(/\s+/g, '').toUpperCase();
    assert.match(bytes, /2701/);
    assert.match(bytes, /0200001000000000031122FF000020000000000402010403/);
    await assert.rejects(preview([{ ...hexRow, value: 'F' }]), { code: 'INVALID_VALUE' });
    await assert.rejects(preview([{ ...hexRow, manual: { address: 'FFFFFFFF', encoding: 'raw' } }]), { code: 'INVALID_ADDRESS' });
    await assert.rejects(preview([{ ...numericRow, value: '1,,2' }]), { code: 'INVALID_VALUE' });
    await assert.rejects(preview(Array(256).fill(hexRow)), { code: 'MEMORY_PACKET_LIMIT' });
    const firmwareResourceId = resourceId('source-dir', 'fixture.elf');
    await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', path.join(f.resources, 'fixture.elf'));
    const firmware = await f.call('tc.firmware.select', { firmwareResourceId });
    const queryName = 'NavSensorCalib.theta0_sum[0]';
    const symbols = await f.call('tc.symbol.search', { firmwareResourceId, query: queryName });
    const symbol = (symbols.symbols as any[]).find(s => s.qualified_name === queryName);
    assert.ok(symbol);
    const rows = [hexRow, { symbol, length: '', value: '18' }, numericRow];
    const args = { ...query, firmwareResourceId, firmwareVersion: firmware.version, operations: memoryInputs('write', rows) };
    const result = await f.call('tc.memory.write.preview', args);
    const p = (result.previews as any[])[0];
    assert.match(p.hex.replace(/\s+/g, '').toUpperCase(), /0300001000000000031122FF200000000000000412000000000020000000000402010403/);
    const saveTo = { sourceId: 'source-dir', relativePath: 'mixed.bin', protocolVersion: p.protocolVersion };
    const saved = await f.call('tc.memory.write.generate', { ...args, saveTo });
    assert.equal(saved.sent, false);
    const artifact = (saved.artifacts as any[])[0];
    const bin = (await readFile(artifact.path)).toString('hex').toUpperCase();
    assert.equal(bin, p.hex.replace(/\s/g, ''));
    await assert.rejects(f.call('tc.memory.write.preview', { ...args, firmwareVersion: 'stale' }), { code: 'FIRMWARE_CHANGED' });
  } finally { await f.dispose(); }
});
