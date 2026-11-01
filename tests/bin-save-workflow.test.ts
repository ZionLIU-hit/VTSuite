import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { buildBinTree } from '../packages/vtsuite-telecommand-ui/src/resource-tree.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { tcFixture } from './tc-fixtures.js';

const code = (expected: string) => (error: any) => (error.code ?? error.status) === expected;
const signal = () => new AbortController().signal;

test('opening and cancelling Save BIN takes a parameter snapshot without generating or registering anything', async () => {
  const previous = (globalThis as any).window; (globalThis as any).window = { innerWidth: 1280 };
  let calls = 0;
  const controller = new TelecommandController({ subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'm', sources: [{ id: 'dir', modelId: 'm', type: 'directory', exists: true, absolutePath: 'D:/model/BIN', resourceKind: 'command_library' }] }) } as any, async () => { calls++; return { status: 'OK' }; });
  try {
    controller.patch({ protocol: { status: 'OK', resourceId: 'protocol', version: 'v1' }, definition: { name: '普通指令' }, commandId: 'TC-1', values: { Value: '3' } });
    await controller.generate();
    const modal = controller.getSnapshot().modal!;
    assert.equal(modal.kind, 'save-bin'); assert.equal(modal.filename, '普通指令.bin');
    controller.patch({ values: { Value: '9' } });
    assert.equal(modal.args.parameters.Value, '3');
    controller.patch({ modal: null }); assert.equal(calls, 0);
  } finally { await controller.dispose(); (globalThis as any).window = previous; }
});

test('named BIN save writes the real encoded bytes, registers only the final file and supports directory worksets', async () => {
  const f = await tcFixture(), library = createServices({ catalogPath: path.join(f.root, 'catalog.json') });
  try {
    const model = await library.catalog.create({ name: '命名保存' }, signal());
    const folder = await library.catalog.register({ modelId: model.id, path: f.resources, resourceKind: 'command_library', displayName: 'BIN目录' }, signal());
    const protocol = await library.catalog.register({ modelId: model.id, path: f.protocolPath, resourceKind: 'tc_protocol' }, signal());
    const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library)); await service.initialize();
    const call = (method: string, args: Record<string, unknown> = {}) => service.forModel(method, { modelId: model.id, ...args }, signal());
    const protocolResourceId = resourceId(protocol.id, ''), opened = await call('tc.protocol.open', { protocolResourceId });
    const args = { protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 7 } };
    const preview = await call('tc.command.preview', args);
    const destination = { sourceId: folder.id, relativePath: '用户命名.bin', protocolVersion: opened.version };
    const saved = await call('tc.command.generate', { ...args, saveTo: destination });
    const file = (saved.artifacts as any[])[0], bytes = await readFile(path.join(f.resources, '用户命名.bin'));
    assert.equal(file.name, '用户命名.bin'); assert.equal(file.artifact_id, undefined); assert.equal(saved.sent, false);
    assert.equal(bytes.toString('hex').toUpperCase(), String(preview.hex).replaceAll(' ', ''));
    assert.equal((await library.catalog.load(signal())).sources.length, 3, 'only one final, named BIN is registered');
    assert.equal(((await call('tc.artifact.list')).artifacts as any[]).length, 0, 'no hidden hashed artifact was created');
    await assert.rejects(call('tc.command.generate', { ...args, saveTo: destination }), code('RESOURCE_EXISTS'));
    assert.deepEqual(await readFile(file.path), bytes);
    await assert.rejects(call('tc.command.generate', { ...args, saveTo: { ...destination, relativePath: '冲突.bin', protocolVersion: 'old' } }), code('VERSION_CONFLICT'));
    await assert.rejects(call('tc.command.generate', { ...args, saveTo: {} }), code('INVALID_ARGUMENT'));
    await assert.rejects(call('tc.command.generate', { ...args, saveTo: { ...destination, relativePath: '../越界.bin' } }));
    await assert.rejects(call('tc.command.generate', { ...args, saveTo: { ...destination, sourceId: 'another-model-source', relativePath: '别的型号.bin' } }));
    await assert.rejects(call('tc.command.generate', { ...args, parameters: { Mode: 1, Value: 1001 }, saveTo: { ...destination, relativePath: '非法值.bin' } }));
    assert.deepEqual((await readdir(f.resources)).filter(name => name.endsWith('.bin')), ['用户命名.bin']);
    const decoded = await call('tc.bin.decode', { resourceId: file.resourceId, protocolResourceId });
    assert.equal((decoded.decoded as any).protocolName, 'protocol.json');
    const sub = path.join(f.resources, '子目录'); await mkdir(sub); await writeFile(path.join(sub, '外部.bin'), bytes);
    await call('tc.bin.workset.clear');
    const directory = await call('tc.bin.workset.openDirectory', { resourceId: resourceId(folder.id, '') });
    assert.equal(directory.openedCount, 2); assert.equal(directory.payloadsRead, 0);
    const listed = await call('tc.bin.workset.list'); assert.equal(listed.total, 2); assert.equal(listed.payloadsRead, 0);
    const sources = (await library.catalog.load(signal())).sources.map(source => ({ ...source, sourceId: source.id }));
    const tree = buildBinTree(listed.items as any[], [{ ...sources[0], id: 'foreign', sourceId: 'foreign', modelId: 'another-model', displayName: '其他型号' }, ...sources]);
    assert.equal(tree.length, 1); assert.equal(tree[0].name, 'BIN目录'); assert.ok(tree[0].children.has('子目录'));
    await f.manager.restart(); assert.equal((await call('tc.bin.workset.list')).total, 2);
    const queried = await service.events.request('query', { type: 'tc.send.udpWritten' }, await service.access.forModel(model.id, signal()), signal()) as Record<string, unknown>;
    assert.equal((queried.events as unknown[]).length, 0);
  } finally { await f.dispose(); }
});

test('memory BIN saves retain physical order and reject a batch collision before any file is written', async () => {
  const f = await tcFixture();
  try {
    await writeFile(f.protocolPath, JSON.stringify({ commands: [{ command_id: 'MW', name: '修改', generator_type: 'memory_write', target_type: 'standard', format: { packet_id: '16 01', packet_control: 'C0 00', packet_type: '16' }, parameters: [] }, { command_id: 'MD', name: '下卸', generator_type: 'memory_dump', target_type: 'standard', format: { packet_id: '16 01', packet_control: 'C0 00', packet_type: '17' }, parameters: [] }] }));
    await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', path.join(f.resources, 'firmware.elf'));
    const firmwareResourceId = resourceId('source-dir', 'firmware.elf');
    const firmware = await f.call('tc.firmware.select', { firmwareResourceId });
    const names = ['NavSensorCalib.theta0_sum[0]', 'MutableMatrix6x3[0][0]', 'NestedArrayContainer.nested[0][0]'];
    const operations = [];
    for (const query of names) { const found = await f.call('tc.symbol.search', { firmwareResourceId, query }); const symbol = (found.symbols as any[]).find(row => row.qualified_name === query); assert.ok(symbol); operations.push({ symbolId: symbol.id, qualifiedName: query }); }
    const opened = await f.call('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    const args = { protocolResourceId: f.protocolResourceId, commandId: 'MD', firmwareResourceId, firmwareVersion: firmware.version, operations };
    const preview = await f.call('tc.memory.dump.preview', args); assert.ok(Number(preview.total) > 1);
    const saveTo = { sourceId: 'source-dir', relativePath: '下卸.bin', protocolVersion: opened.version };
    const saved = await f.call('tc.memory.dump.generate', { ...args, saveTo });
    assert.equal(saved.sent, false); assert.equal((saved.artifacts as any[]).length, preview.total);
    for (const [i, file] of (saved.artifacts as any[]).entries()) { assert.equal(file.physical_index, i); assert.equal(file.name, `下卸_${String(i + 1).padStart(3, '0')}.bin`); assert.equal((await readFile(file.path)).toString('hex').toUpperCase(), (preview.previews as any[])[i].hex.replaceAll(' ', '')); }
    const writeArgs = { ...args, commandId: 'MW', operations: [{ ...operations[0], value: 18 }] };
    const writePreview = await f.call('tc.memory.write.preview', writeArgs);
    const written = await f.call('tc.memory.write.generate', { ...writeArgs, saveTo: { ...saveTo, relativePath: '修改.bin' } });
    const writeFileResult = (written.artifacts as any[])[0]; assert.equal(writeFileResult.name, '修改.bin');
    assert.equal((await readFile(writeFileResult.path)).toString('hex').toUpperCase(), (writePreview.previews as any[])[0].hex.replaceAll(' ', ''));
    await writeFile(path.join(f.resources, '撞名_002.bin'), 'keep');
    await assert.rejects(f.call('tc.memory.dump.generate', { ...args, saveTo: { ...saveTo, relativePath: '撞名.bin' } }), code('RESOURCE_EXISTS'));
    assert.equal((await readdir(f.resources)).includes('撞名_001.bin'), false);
    assert.equal(await readFile(path.join(f.resources, '撞名_002.bin'), 'utf8'), 'keep');
  } finally { await f.dispose(); }
});
