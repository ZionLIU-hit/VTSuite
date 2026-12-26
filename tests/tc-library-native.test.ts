import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFile, writeFile, copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { tcFixture } from './tc-fixtures.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { presentEvent } from '../packages/vtsuite-events/src/presentation.js';
const code = (expected: string) => (error: any) => error.code === expected;

// A new model has no implicit send destination. Supply the same explicit
// interface/envelope snapshot the Host would attach to a prepare-only request.
function simulatedRoute(f: Awaited<ReturnType<typeof tcFixture>>) {
  const interfaceId = randomUUID(), interfaceRevision = randomUUID();
  Object.assign(f.scope, { interfaceConfigurations: { revision: interfaceRevision, routes: [{
    interfaceId, interfaceName: '合成接口 · 直发', targetType: 'standard', host: '127.0.0.1',
    port: 50321, mode: 'simulation', enabled: true, wrapStandard: false,
  }] } });
  return { interfaceId, interfaceRevision };
}

test('a native library can be empty; three definitions share one file, categories and full metadata survive atomic save/as/export', async () => {
  const f = await tcFixture();
  f.scope.sources.find(source => source.id === 'source-dir')!.resourceKind = 'tc_protocol';
  try {
    const created = await f.call('tc.protocol.create', { sourceId: 'source-dir', relativePath: 'empty.json', commands: [], categories: ['姿态', '待编写'] });
    const rid = created.resourceId;
    const q = { protocolResourceId: rid };
    let opened = await f.call('tc.protocol.open', q); assert.equal(opened.commandCount, 0);
    assert.deepEqual(opened.categories, ['姿态', '待编写']);
    const template = (await f.call('tc.protocol.template')).definition as any;
    const changes = ['A', 'B', 'C'].map((id, i) => ({ commandId: id, definition: { ...template, command_id: id, name: `指令${i}`, category: '姿态', metadata: { untouched: { nested: 7 } } } }));
    opened = await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, commandChanges: changes, categories: ['姿态', '待编写'] });
    const disk = JSON.parse(await readFile(path.join(f.resources, 'empty.json'), 'utf8')); assert.equal(disk.commands.length, 3);
    const one = await f.call('tc.protocol.snapshot', { ...q, limit: 1 }); assert.equal((one.commands as any[]).length, 1); assert.equal(one.nextOffset, 1);
    assert.equal(((one.commands as any[])[0].metadata.untouched as any).nested, 7);
    const savedAs = await f.call('tc.protocol.saveAs', { ...q, expectedVersion: opened.version, sourceId: 'source-dir', relativePath: 'copy.json' });
    assert.equal((await f.call('tc.protocol.open', { protocolResourceId: savedAs.resourceId })).commandCount, 3);
    for (const format of ['json', 'xml', 'docx']) {
      await f.call('tc.protocol.export', { ...q, sourceId: 'source-dir', relativePath: `whole.${format}`, format });
      if (format !== 'docx') assert.equal((await f.call('tc.protocol.open', { protocolResourceId: resourceId('source-dir', `whole.${format}`) })).commandCount, 3);
      else assert.equal((await readFile(path.join(f.resources, 'whole.docx'))).subarray(0, 2).toString(), 'PK');
    }
    await assert.rejects(f.call('tc.protocol.saveAs', { ...q, expectedVersion: opened.version, sourceId: 'source-dir', relativePath: 'copy.json', overwrite: true, expectedTargetVersion: 'old' }), code('VERSION_CONFLICT'));
    opened = await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, commandChanges: changes.map(c => ({ commandId: c.commandId, remove: true })) });
    assert.equal(opened.commandCount, 0); await f.manager.restart(); assert.equal((await f.call('tc.protocol.open', q)).commandCount, 0);
    await assert.rejects(f.call('tc.protocol.create', { sourceId: 'source-dir', relativePath: 'invalid.json', commands: [{}] }), code('PROTOCOL_INVALID'));
  } finally { await f.dispose(); }
});

test('1500-field paginated library edits retain unseen metadata and detect external save conflicts', async () => {
  const f = await tcFixture();
  try {
    const definition = (await f.call('tc.protocol.template')).definition as any;
    definition.parameters = Array.from({ length: 1500 }, (_, i) => ({ name: `字段${i + 1}`, input_type: 'uint08', output_type: 'uint08', definition_default: '0', metadata: { custom: i, scale: 0.5, offset: -1 } }));
    await writeFile(f.protocolPath, JSON.stringify({ schema_version: '1.1', libraryNote: '保留库信息', categories: ['空分类'], commands: [definition] }));
    const q = { protocolResourceId: f.protocolResourceId, commandId: definition.command_id };
    const opened = await f.call('tc.protocol.open', q);
    const tail = await f.call('tc.command.describe', { ...q, fieldQuery: '字段1500' }); assert.equal(tail.fieldCount, 1500); assert.equal((tail.fieldIndices as any[])[0], 1499);
    const updated = await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, fieldEdits: [{ index: 1499, patch: { remark: '尾部已编辑' } }] });
    const disk = JSON.parse(await readFile(f.protocolPath, 'utf8')); assert.equal(disk.commands[0].parameters.length, 1500); assert.equal(disk.commands[0].parameters[1499].remark, '尾部已编辑'); assert.equal(disk.commands[0].parameters[0].metadata.custom, 0); assert.equal(disk.libraryNote, '保留库信息'); assert.ok(disk.categories.includes('空分类'));
    await writeFile(f.protocolPath, JSON.stringify({ ...disk, libraryNote: '外部保存' }));
    await assert.rejects(f.call('tc.protocol.update', { ...q, expectedVersion: updated.version, categories: [] }), code('PROTOCOL_CHANGED'));
  } finally { await f.dispose(); }
});

test('firmware selection survives restart and changed bytes never silently rebind old symbols', async () => {
  const f = await tcFixture();
  try {
    assert.equal((await f.call('tc.firmware.status')).selected, false);
    const file = path.join(f.resources, 'fixture.elf'), rid = resourceId('source-dir', 'fixture.elf');
    await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', file);
    const selected = await f.call('tc.firmware.select', { firmwareResourceId: rid }); assert.ok(Number(selected.symbolCount) > 0);
    await f.manager.restart(); const status = await f.call('tc.firmware.status'); assert.equal(status.resourceId, rid); assert.equal(status.parseState, 'NOT_LOADED');
    const symbols = await f.call('tc.symbol.search', { firmwareResourceId: rid, query: 'Nav', limit: 1 }); assert.ok(Number(symbols.total) > 1); assert.equal(symbols.nextOffset, 1);
    await writeFile(file, Buffer.from('changed firmware'));
    assert.equal((await f.call('tc.firmware.status')).parseState, 'STALE'); await f.manager.restart();
    await assert.rejects(f.call('tc.symbol.search', { firmwareResourceId: rid, query: 'Nav' }), code('FIRMWARE_CHANGED'));
  } finally { await f.dispose(); }
});

test('business events hide protocol diagnostics and preserve request-time command/parameters/bytes', async () => {
  const f = await tcFixture();
  try {
    const q = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 513 }, requestId: 'event-snapshot' };
    await f.call('tc.protocol.open', q); const prepared = await f.call('tc.send.prepare', { ...q, ...simulatedRoute(f) });
    const page = await f.call('event.query', { category: 'business' }); assert.equal((page.events as any[]).length, 1);
    const row = (page.events as any[])[0]; assert.equal(row.type, 'tc.send.requested'); assert.equal(row.detailsDeferred, true);
    const full = (await f.call('event.describe', { eventId: row.eventId })).event as any;
    assert.equal(full.details.commandName, '测试指令'); assert.deepEqual(full.details.parameters, q.parameters); assert.equal(full.details.hex, (prepared.request as any).hex);
    const view = presentEvent(full); assert.match(view.status, /等待人工/); assert.doesNotMatch(view.status, /设备执行成功/); assert.equal(view.commandHex, full.details.commandHex);
    assert.ok(((await f.call('event.query', { category: 'diagnostic' })).events as any[]).some(e => e.type === 'tc.protocol.loaded'));
  } finally { await f.dispose(); }
});

test('directory BIN import is a reviewed atomic copy plan; source changes invalidate approval and originals stay intact', async () => {
  const f = await tcFixture();
  try {
    f.scope.actor.kind = 'ui';
    await writeFile(path.join(f.resources, 'a.bin'), Buffer.from([1, 2, 3]));
    await writeFile(path.join(f.resources, 'b.bin'), Buffer.from([4, 5, 6]));
    await mkdir(path.join(f.resources, 'nested'));
    await writeFile(path.join(f.resources, 'nested/a.bin'), Buffer.from([10, 11, 12]));
    const rid = resourceId('source-dir', '');
    const plan = await f.call('tc.bin.import', { resourceId: rid });
    assert.equal(plan.status, 'IMPORT_REVIEW_REQUIRED'); assert.equal((plan.entries as any[]).length, 3);
    assert.equal(new Set((plan.entries as any[]).map(row => row.sourceKey)).size, 3, 'same file names in different folders need separate import decisions');
    assert.equal(new Set((plan.entries as any[]).map(row => row.relativePath)).size, 3, 'directory-relative destinations must stay distinct');
    await writeFile(path.join(f.resources, 'b.bin'), Buffer.from([7, 8, 9]));
    await assert.rejects(f.call('tc.bin.import', { resourceId: rid, confirmCopy: true, expectedVersion: plan.sourceVersion }), code('IMPORT_CONFIRMATION_REQUIRED'));
    const fresh = await f.call('tc.bin.import', { resourceId: rid });
    const result = await f.call('tc.bin.import', { resourceId: rid, confirmCopy: true, expectedVersion: fresh.sourceVersion, decisions: Object.fromEntries((fresh.entries as any[]).map(e => [e.sourceKey, 'copy'])) });
    assert.equal(result.status, 'OK'); assert.equal((result.files as any[]).length, 3);
    const sourceBin = resourceId('source-dir', 'a.bin');
    await f.call('tc.bin.metadata.update', { resourceId: sourceBin, metadata: { targetType: 'standard', payloadSemantics: 'unknown' } });
    const unknownPlan = await f.call('tc.bin.import', { resourceId: sourceBin });
    assert.equal((unknownPlan.entries as any[])[0].payloadSemantics, 'unknown', 'an explicit unconfirmed value must survive the import review plan');
    const unknownCopy = await f.call('tc.bin.import', { resourceId: sourceBin, confirmCopy: true, expectedVersion: unknownPlan.sourceVersion });
    const copied = (unknownCopy.files as any[])[0]; assert.equal(copied.payloadSemantics, 'unknown');
    f.scope.sources.push({ id: 'source-imported-bin', modelId: f.scope.modelId, absolutePath: copied.path, type: 'file', displayName: 'Copied BIN reference', category: 'protocol', resourceKind: 'command_library' });
    const importedResourceId = resourceId('source-imported-bin', '');
    await f.call('tc.bin.metadata.update', { resourceId: importedResourceId, metadata: { targetType: copied.targetType, payloadSemantics: copied.payloadSemantics } });
    const route = simulatedRoute(f);
    await assert.rejects(f.call('tc.send.prepare', { ...route, requestId: 'unknown-import', resourceId: importedResourceId }), code('PAYLOAD_SEMANTICS_REQUIRED'));
    await f.manager.restart();
    await assert.rejects(f.call('tc.send.prepare', { ...route, requestId: 'unknown-import-after-restart', resourceId: importedResourceId }), code('PAYLOAD_SEMANTICS_REQUIRED'));
    assert.deepEqual(await readFile(path.join(f.resources, 'a.bin')), Buffer.from([1, 2, 3]));
    assert.deepEqual(await readFile(path.join(f.resources, 'b.bin')), Buffer.from([7, 8, 9]));
    assert.deepEqual(await readFile(path.join(f.resources, 'nested/a.bin')), Buffer.from([10, 11, 12]));
    for (const file of result.files as any[]) assert.equal((await readFile(file.path)).length, 3);
  } finally { await f.dispose(); }
});

test('large whole-library changes upload in bounded segments and commit once; cancel never writes a partial library', async () => {
  const f = await tcFixture();
  try {
    const q = { protocolResourceId: f.protocolResourceId };
    const opened = await f.call('tc.protocol.open', q), before = await readFile(f.protocolPath);
    const template = (await f.call('tc.protocol.template')).definition as any;
    const changes = Array.from({ length: 8 }, (_, c) => ({ commandId: `LARGE_${c}`, definition: { ...template, command_id: `LARGE_${c}`, name: `长指令${c}`, parameters: Array.from({ length: 1500 }, (_, i) => ({ name: `字段_${i}`, input_type: 'uint08', output_type: 'uint08', remark: '需要保留的原始参数说明和专业元数据', definition_default: '0', metadata: { scale: 2, offset: -1 } })) } }));
    assert.ok(Buffer.byteLength(JSON.stringify(changes)) > 1024 * 1024);
    const begin = await f.call('tc.protocol.patch.begin', { ...q, expectedVersion: opened.version });
    for (const change of changes) await f.call('tc.protocol.patch.append', { ...q, uploadId: begin.uploadId, commandChanges: [change] });
    assert.deepEqual(await readFile(f.protocolPath), before, 'staging must not write a partial document');
    const saved = await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, uploadId: begin.uploadId, categories: ['大协议'] });
    assert.equal(saved.commandCount, 9);
    const disk = JSON.parse(await readFile(f.protocolPath, 'utf8')); assert.equal(disk.commands.length, 9); assert.equal(disk.commands[8].parameters.length, 1500);
    const second = await f.call('tc.protocol.patch.begin', { ...q, expectedVersion: saved.version });
    await f.call('tc.protocol.patch.append', { ...q, uploadId: second.uploadId, commandChanges: [{ commandId: 'TC-DEMO', remove: true }] });
    await f.call('tc.protocol.patch.cancel', { ...q, uploadId: second.uploadId });
    await assert.rejects(f.call('tc.protocol.update', { ...q, expectedVersion: saved.version, uploadId: second.uploadId }), code('UPLOAD_NOT_FOUND'));
    assert.equal(JSON.parse(await readFile(f.protocolPath, 'utf8')).commands.length, 9);
  } finally { await f.dispose(); }
});

test('fixed protocol constants edit the actual encoded field after save/reopen, and events keep the effective value', async () => {
  const f = await tcFixture();
  try {
    const q = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    const opened = await f.call('tc.protocol.open', q);
    const before = await f.call('tc.command.preview', { ...q, parameters: { Mode: 1, Value: 513 } });
    await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, fieldEdits: [{ index: 0, patch: { input_mode: 'fixed', fixed_value: 42, remark: '模式常量说明' } }] });
    await f.call('tc.protocol.open', q);
    const definition = (await f.call('tc.command.describe', q)).definition as any; assert.equal(definition.parameters[0].fixed_value, 42);
    const after = await f.call('tc.command.preview', { ...q, parameters: { Mode: 99, Value: 513 } });
    assert.notEqual(after.hex, before.hex);
    const decoded = (await f.call('tc.command.decode', { ...q, hex: after.hex })).decoded as any;
    assert.equal(decoded.matches[0].fields.find((field: any) => field.field_index === 0).remark, '模式常量说明');
    assert.equal((await f.call('tc.command.preview', { ...q, parameters: { Mode: 1, Value: 513 } })).hex, after.hex, 'instance values cannot override protocol constants');
    await f.call('tc.send.prepare', { ...q, ...simulatedRoute(f), requestId: 'constant-snapshot', parameters: { Mode: 99, Value: 513 } });
    const event = ((await f.call('event.query', { type: 'tc.send.requested' })).events as any[])[0];
    const full = (await f.call('event.describe', { eventId: event.eventId })).event as any; assert.equal(full.details.parameters.Mode, 42);
  } finally { await f.dispose(); }
});
