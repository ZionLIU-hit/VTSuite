import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, copyFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { categoryPaths, COMMAND_CATEGORY, resourceCategory, sourceResourceKind } from '../packages/vtsuite-library/src/resource-kinds.js';
import { buildBinTree } from '../packages/vtsuite-telecommand-ui/src/resource-tree.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { tcFixture } from './tc-fixtures.js';

const signal = () => new AbortController().signal;
const code = (expected: string) => (error: any) => (error.code ?? error.status) === expected;

test('registered resource categories retain their ancestors and legacy generated BINs are grouped without changing their reference', () => {
  const source = { id: 'source', modelId: 'model', type: 'file', category: '协议与配置',
    displayName: '新指令', absolutePath: 'D:/runtime/generated/artifact_0123456789abcdef01234567_standard.bin',
    tags: ['遥控', 'BIN', 'Runtime 产物'] };
  assert.equal(resourceCategory(source), COMMAND_CATEGORY);
  assert.equal(resourceCategory({ ...source, category: '试验数据/姿态' }), '试验数据/姿态');
  assert.equal(resourceCategory({ ...source, tags: [] }), '协议与配置');
  assert.deepEqual(categoryPaths(['指令/姿态/主机']), ['指令', '指令/姿态', '指令/姿态/主机']);
  const id = resourceId(source.id, '');
  const [folder] = buildBinTree([{ resourceId: id, file: { path: source.absolutePath, name: path.basename(source.absolutePath) } }], [source]);
  assert.equal(folder.name, '指令');
  assert.deepEqual([...folder.children.values()].map(node => [node.name, node.resourceId, node.path]), [
    ['新指令_0123456789.bin', id, source.absolutePath],
  ]);
});

test('legacy sources remain unclassified and byte-unchanged until their existing identity is explicitly updated', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-kind-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '资料用途' }, signal());
  const file = path.join(root, 'data.json'); await writeFile(file, '{"ordinary":true}');
  const source = await library.catalog.register({ modelId: model.id, path: file, category: '协议与配置' }, signal());
  await library.catalog.change(signal(), data => { delete data.sources[0].resourceKind; });
  const beforeCatalog = await readFile(library.catalog.filename), beforeFile = await readFile(file);
  const loaded = await library.catalog.load(signal());
  assert.equal(loaded.schemaVersion, 1); assert.equal(sourceResourceKind(loaded.sources[0]), 'unspecified');
  assert.deepEqual(await readFile(library.catalog.filename), beforeCatalog, 'reading a legacy source never rewrites it');
  await assert.rejects(library.catalog.register({ modelId: model.id, path: file, resourceKind: 'tc_protocol' }, signal()), code('SOURCE_KIND_CONFLICT'));
  const updated = await library.catalog.updateSource({ sourceId: source.id, resourceKind: 'tc_protocol' }, signal());
  assert.equal(updated.id, source.id); assert.equal(updated.absolutePath, file); assert.equal(updated.resourceKind, 'tc_protocol');
  assert.deepEqual(await readFile(file), beforeFile, 'classification edits metadata, never the protocol or data file');
  await assert.rejects(library.catalog.updateSource({ sourceId: source.id, resourceKind: 'json' }, signal()), code('INVALID_ARGUMENT'));
  assert.equal(sourceResourceKind({ tags: ['遥控', 'BIN', 'Runtime 产物'] }), 'command_library');
  assert.equal(sourceResourceKind({ tags: ['遥控', 'JSON'] }), 'unspecified');
  await assert.rejects(library.catalog.register({ modelId: model.id, path: file, resourceKind: null }, signal()), code('INVALID_ARGUMENT'));
  await assert.rejects(library.catalog.updateSource({ sourceId: source.id, resourceKind: 'command_library' }, signal()), code('INVALID_ARGUMENT'));
});

test('native protocol/BIN lists use declared purposes, deduplicate directory/file overlap and read no payloads', async () => {
  const f = await tcFixture();
  try {
    const tc = path.join(f.resources, 'TC'), bins = path.join(f.resources, 'BIN'); await mkdir(tc); await mkdir(bins);
    const valid = path.join(tc, 'valid.json'), invalid = path.join(tc, 'bad.json');
    const tm = path.join(tc, 'tm.json'), ordinary = path.join(tc, 'data.json');
    await copyFile(f.protocolPath, valid); await writeFile(invalid, 'not valid JSON');
    await writeFile(tm, '{"telemetry":true}'); await writeFile(ordinary, '{"ordinary":true}'); await writeFile(path.join(bins, 'one.bin'), Buffer.from([1, 2, 3]));
    f.scope.sources.push(
      { id: 'tc-directory', modelId: f.scope.modelId, absolutePath: tc, type: 'directory', displayName: '遥控目录', category: '协议与配置', resourceKind: 'tc_protocol' },
      { id: 'tc-file', modelId: f.scope.modelId, absolutePath: valid, type: 'file', displayName: '遥控文件', category: '工程资料', resourceKind: 'tc_protocol' },
      { id: 'tm-file', modelId: f.scope.modelId, absolutePath: tm, type: 'file', displayName: '遥测文件', category: '协议与配置', resourceKind: 'tm_protocol' },
      { id: 'ordinary-file', modelId: f.scope.modelId, absolutePath: ordinary, type: 'file', displayName: '配置', category: '协议与配置' },
      { id: 'bins-directory', modelId: f.scope.modelId, absolutePath: bins, type: 'directory', displayName: '指令库', category: '协议与配置', resourceKind: 'command_library' },
    );
    const listed = await f.call('tc.protocol.list', { limit: 2 });
    assert.equal(listed.total, 3); assert.equal(listed.payloadsRead, 0); assert.equal(listed.nextOffset, 2);
    const next = await f.call('tc.protocol.list', { offset: 2, limit: 2 });
    const rows = [...listed.protocols as any[], ...next.protocols as any[]];
    assert.deepEqual(rows.map(row => row.name).sort(), ['bad.json', 'protocol.json', 'valid.json']);
    assert.equal(rows.filter(row => row.name === 'valid.json').length, 1);
    assert.equal(rows.find(row => row.name === 'valid.json').resourceId, resourceId('tc-file', ''));
    assert.ok(rows.every(row => row.state === 'REGISTERED'), 'listing does not parse even a declared-but-malformed protocol');
    await assert.rejects(f.call('tc.protocol.open', { protocolResourceId: resourceId('tm-file', '') }), code('RESOURCE_KIND_MISMATCH'));
    await assert.rejects(f.call('tc.protocol.open', { protocolResourceId: resourceId('ordinary-file', '') }), code('RESOURCE_KIND_REQUIRED'));
    await assert.rejects(f.call('tc.protocol.open', { protocolResourceId: resourceId('tc-directory', 'tm.json') }), code('RESOURCE_KIND_MISMATCH'));
    await assert.rejects(f.call('tc.protocol.open', { protocolResourceId: resourceId('tc-directory', 'bad.json') }), code('PROTOCOL_PARSE_FAILED'));
    const binList = await f.call('tc.bin.list'); assert.equal(binList.total, 1); assert.equal(binList.payloadsRead, 0);
    assert.equal((binList.items as any[])[0].resourceId, resourceId('bins-directory', 'one.bin'));
    await assert.rejects(f.call('tc.protocol.open', { protocolResourceId: resourceId('bins-directory', 'one.bin') }), code('RESOURCE_KIND_MISMATCH'));
    const originalFile = f.scope.sources.find(source => source.id === 'source-protocol')!;
    f.scope.sources.push({ ...originalFile, id: 'duplicate-alias' });
    assert.equal((await f.call('tc.protocol.list')).total, 3, 'another reference to the same physical file is not another protocol');
    await assert.rejects(f.call('tc.protocol.open', { protocolResourceId: resourceId('foreign-model-source', '') }), code('MODEL_SCOPE_DENIED'));
  } finally { await f.dispose(); }
});

test('reclassifying a parsed protocol invalidates cached commands and an already prepared send request', async () => {
  const f = await tcFixture();
  try {
    f.scope.actor.kind = 'ui';
    const args = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 7 } };
    await f.call('tc.protocol.open', args);
    const pending = (await f.call('tc.send.prepare', { ...args, requestId: 'classification-change' })).request as any;
    f.scope.sources.find(source => source.id === 'source-protocol')!.resourceKind = 'tm_protocol';
    await assert.rejects(f.call('tc.command.preview', args), code('RESOURCE_KIND_MISMATCH'));
    await assert.rejects(f.operator({ requestId: pending.requestId, decision: 'approve', bindingMessage: pending.bindingMessage }), code('RESOURCE_KIND_MISMATCH'));
    assert.equal(((await f.call('event.query', { type: 'tc.send.udpWritten' })).events as any[]).length, 0);
  } finally { await f.dispose(); }
});

test('Host-created protocols and generated BINs receive authoritative kinds in the existing Catalog', async () => {
  const f = await tcFixture();
  const library = createServices({ catalogPath: path.join(f.root, 'typed-host/catalog.json') });
  const model = await library.catalog.create({ name: '自动登记' }, signal());
  const folder = await library.catalog.register({ modelId: model.id, path: f.resources, category: '协议与配置' }, signal());
  const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library)); await service.initialize();
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel(method, { modelId: model.id, ...args }, signal());
  try {
    assert.equal((await call('tc.protocol.list')).total, 0, 'the registered generic folder is not a protocol catalog');
    const definition = JSON.parse(await readFile(f.protocolPath, 'utf8')).commands[0];
    const created = await call('tc.protocol.create', { sourceId: folder.id, relativePath: 'created.json', definition });
    const catalog = await library.catalog.load(signal());
    const protocol = catalog.sources.find(source => source.id === created.sourceId)!;
    assert.equal(protocol.resourceKind, 'tc_protocol'); assert.equal(created.resourceId, resourceId(protocol.id, ''));
    assert.equal((await call('tc.protocol.list')).total, 1);
    const opened = await call('tc.protocol.open', { protocolResourceId: created.resourceId }); assert.equal(opened.commandCount, 1);
    const legacy = (await call('tc.command.generate', { protocolResourceId: created.resourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 9 } })).artifacts as any[];
    await library.catalog.change(signal(), data => { data.models.find(item => item.id === model.id)!.rootPath = f.resources; });
    const generated = await call('tc.command.generate', { protocolResourceId: created.resourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 7 } });
    const artifact = (generated.artifacts as any[])[0];
    const generatedSource = (await library.catalog.load(signal())).sources.find(source => source.id === artifact.sourceId);
    assert.equal(generatedSource?.resourceKind, 'command_library');
    assert.equal(generatedSource?.category, COMMAND_CATEGORY);
    assert.match(path.relative(f.resources, path.dirname(artifact.path)).split(path.sep).join('/'), /^指令\/独立指令\/\d{4}-\d{2}-\d{2}$/);
    assert.equal(path.basename(artifact.path), `测试指令_${artifact.sha256.slice(0, 10)}.bin`);
    const original = await readFile(artifact.path);
    const repeat = await call('tc.command.generate', { protocolResourceId: created.resourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 7 } });
    assert.equal((repeat.artifacts as any[])[0].resourceId, artifact.resourceId);
    await writeFile(artifact.path, Buffer.alloc(original.length, 0));
    const recovered = await call('tc.command.generate', { protocolResourceId: created.resourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 7 } });
    const alternative = (recovered.artifacts as any[])[0];
    assert.equal(path.basename(alternative.path), `测试指令_${artifact.sha256.slice(0, 16)}.bin`);
    assert.deepEqual(await readFile(alternative.path), original);
    assert.deepEqual(await readFile(artifact.path), Buffer.alloc(original.length, 0));
    await f.manager.restart();
    for (const entry of [legacy[0], alternative]) {
      const read = await call('tc.artifact.read', { artifactId: entry.artifact_id });
      assert.equal(read.status, 'OK');
      assert.equal((read.artifact as any).path, entry.path.replaceAll('\\', '/'));
    }
    assert.ok((await call('tc.bin.list')).items);
    await library.catalog.change(signal(), data => { delete data.sources.find(source => source.id === artifact.sourceId)!.resourceKind; });
    assert.ok(((await call('tc.bin.list')).items as any[]).some(row => row.resourceId === artifact.resourceId), 'older Runtime BIN producer metadata remains recognized without changing the catalog');
    const config = path.join(f.resources, 'config.json'); await writeFile(config, '{"ordinary":true}');
    await library.catalog.register({ modelId: model.id, path: config }, signal());
    await assert.rejects(call('tc.protocol.saveAs', { protocolResourceId: created.resourceId, sourceId: folder.id, relativePath: 'config.json', expectedVersion: opened.version, overwrite: true }), code('RESOURCE_KIND_MISMATCH'));
    assert.equal(await readFile(config, 'utf8'), '{"ordinary":true}');
  } finally { await service.dispose(); await f.dispose(); }
});
