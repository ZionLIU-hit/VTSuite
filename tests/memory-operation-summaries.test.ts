import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tcFixture } from './tc-fixtures.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';

test('Native memory write and dump return per-symbol operation summaries for adjacent symbols', async () => {
  const fixture = await tcFixture();
  try {
    const format = { packet_id: '16 01', packet_control: 'C0 00' };
    await writeFile(fixture.protocolPath, JSON.stringify({ commands: [
      { command_id: 'MEM-WRITE', name: '内存修改', generator_type: 'memory_write', target_type: 'standard', format: { ...format, packet_type: '16' }, parameters: [] },
      { command_id: 'MEM-DUMP', name: '内存下卸', generator_type: 'memory_dump', target_type: 'standard', format: { ...format, packet_type: '17' }, parameters: [] },
    ] }));
    const firmwarePath = path.join(fixture.resources, 'fixture.elf');
    await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', firmwarePath);
    const firmwareResourceId = resourceId('source-dir', 'fixture.elf');
    await fixture.call('tc.firmware.select', { firmwareResourceId });
    const search = await fixture.call('tc.symbol.search', { firmwareResourceId, query: 'NavSensorCalib.theta0_sum[' });
    const symbols = (search.symbols as any[]).filter(symbol => /^NavSensorCalib\.theta0_sum\[\d+\]$/.test(symbol.qualified_name)).sort((a, b) => a.address - b.address);
    assert.equal(symbols.length, 2);
    assert.equal(symbols[1].address - symbols[0].address, 4, 'fixture symbols are adjacent four-byte variables');
    const operations = symbols.map((symbol, index) => ({ symbolId: symbol.id, qualifiedName: symbol.qualified_name, value: String(index + 18) }));
    const write = await fixture.call('tc.memory.write.preview', { protocolResourceId: fixture.protocolResourceId, firmwareResourceId, commandId: 'MEM-WRITE', operations });
    const writeRows = write.operationSummaries as any[];
    assert.equal(writeRows.length, 2);
    assert.deepEqual(writeRows.map(row => row.symbolId), symbols.map(symbol => symbol.id));
    assert.deepEqual(writeRows.map(row => row.qualifiedName), symbols.map(symbol => symbol.qualified_name));
    assert.deepEqual(writeRows.map(row => row.address), symbols.map(symbol => `0x${BigInt(symbol.address).toString(16).padStart(8, '0')}`.toUpperCase()));
    assert.deepEqual(writeRows.map(row => row.lengthBytes), [4, 4]);
    assert.deepEqual(writeRows.map(row => row.dataUnits), [1, 1]);
    assert.deepEqual(writeRows.map(row => row.status), ['正常', '正常']);

    const dump = await fixture.call('tc.memory.dump.preview', { protocolResourceId: fixture.protocolResourceId, firmwareResourceId, commandId: 'MEM-DUMP', operations: symbols.map(symbol => ({ symbolId: symbol.id, qualifiedName: symbol.qualified_name })) });
    const dumpRows = dump.operationSummaries as any[];
    assert.equal(dumpRows.length, 2);
    assert.deepEqual(dumpRows.map(row => row.lengthBytes), [4, 4]);
    assert.deepEqual(dumpRows.map(row => row.dataUnits), [1, 1]);

    const arraySearch = await fixture.call('tc.symbol.search', { firmwareResourceId, query: 'NavSensorCalib.theta0_sum' });
    const array = (arraySearch.symbols as any[]).find(symbol => symbol.qualified_name === 'NavSensorCalib.theta0_sum'); assert.ok(array);
    const batch = await fixture.call('tc.memory.write.preview', { protocolResourceId: fixture.protocolResourceId, firmwareResourceId, commandId: 'MEM-WRITE', operations: [{ symbolId: array.id, qualifiedName: array.qualified_name, values: [18, 19], elementCount: 2 }] });
    assert.equal((batch.operationSummaries as any[]).length, 1);
    assert.equal((batch.operationSummaries as any[])[0].elementCount, 2);
    assert.equal((batch.operationSummaries as any[])[0].lengthBytes, 8);
    assert.equal((batch.operationSummaries as any[])[0].dataUnits, 2);
  } finally { await fixture.dispose(); }
});
