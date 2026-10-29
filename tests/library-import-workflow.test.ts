import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildProtocolImportChanges, chunkProtocolImportChanges, protocolImportConflicts, type ProtocolDefinition } from '../packages/vtsuite-library-ui/src/protocol-import.js';

test('protocol merge detects case-insensitive ID conflicts and exposes both sides without changing either snapshot', () => {
  const source: ProtocolDefinition[] = [
    { command_id: 'SET_MODE', name: '源模式', metadata: { unknown: { retained: true } } },
    { command_id: 'NEW', name: '新指令', parameters: [{ name: 'Keep' }] },
  ];
  const target: ProtocolDefinition[] = [{ command_id: 'set_mode', name: '目标模式', parameters: [{ name: 'TargetValue' }] }];
  assert.deepEqual(protocolImportConflicts(source, target), [{ sourceCommandId: 'SET_MODE', sourceName: '源模式', targetCommandId: 'set_mode', targetName: '目标模式' }]);
  assert.equal(source[0].command_id, 'SET_MODE'); assert.equal(target[0].name, '目标模式');
});

test('protocol merge requires one conflict choice and never overwrites; copies get unique IDs and preserve definitions', () => {
  const source: ProtocolDefinition[] = [{ command_id: 'A', name: '源A', metadata: { keep: 3 } }, { command_id: 'B', name: '新B' }];
  const target: ProtocolDefinition[] = [{ command_id: 'a', name: '目标A' }, { command_id: 'A_IMPORT', name: '既有副本ID' }];
  assert.throws(() => buildProtocolImportChanges(source, target, {}), /选择跳过或作为副本/);
  const result = buildProtocolImportChanges(source, target, { A: 'copy' });
  assert.deepEqual(result.imported, ['A_IMPORT1', 'B']); assert.deepEqual(result.skipped, []);
  assert.equal((result.changes[0].definition.metadata as { keep: number }).keep, 3);
  assert.equal(result.changes[0].definition.name, '源A（导入）');
  assert.equal(target[0].name, '目标A');
  assert.equal(buildProtocolImportChanges(source, target, { A: 'skip' }).skipped[0], 'A');
});

test('large protocol merge changes use bounded chunks and reject one oversized definition', () => {
  const changes = Array.from({ length: 5 }, (_, index) => ({ commandId: `C${index}`, definition: { command_id: `C${index}`, metadata: { note: '参数'.repeat(30000) } } }));
  const chunks = chunkProtocolImportChanges(changes, 250 * 1024);
  assert.ok(chunks.length > 1); assert.deepEqual(chunks.flat().map(change => change.commandId), changes.map(change => change.commandId));
  assert.ok(chunks.every(chunk => new TextEncoder().encode(JSON.stringify(chunk)).byteLength <= 250 * 1024));
  assert.throws(() => chunkProtocolImportChanges([{ commandId: 'Huge', definition: { command_id: 'Huge', text: 'x'.repeat(600 * 1024) } }]), /不能通过有界导入/);
});
