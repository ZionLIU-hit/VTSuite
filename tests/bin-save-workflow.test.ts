import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { prepareBinDirectory } from '../packages/vtsuite-telecommand-ui/src/bin-directory.js';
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

test('the named single BIN dialog separates finished command fields from filenames and batch operations', async () => {
  const { build } = await import('esbuild');
  const result = await build({
    stdin: { contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { SaveBinModal } from './packages/vtsuite-telecommand-ui/src/save-bin-modal';
      import { ProtocolRoutes } from './packages/vtsuite-telecommand-ui/src/protocol-interface';
      export function view(method = 'tc.command.generate', route, source) {
        const state = { modelId: 'm', modal: { method, filename: 'artifact.bin' },
          definition: { name: '示例名称', category: '示例分类', metadata: {
            default_interface_id: route?.interfaceId, sunwise_control: source } } };
        return renderToStaticMarkup(<ProtocolRoutes.Provider value={{routes:route ? [route] : [], loadError:''}}>
          <SaveBinModal controller={{ getSnapshot: () => state, subscribe: () => () => {} }}
          library={{ getSnapshot: () => ({ sources: [] }) }} pickDirectory={async () => null}/></ProtocolRoutes.Provider>);
      }`, resolveDir:process.cwd(), loader:'tsx' },
    platform:'node', format:'esm', bundle:true, write:false, loader:{'.css':'text'},
    define: { 'process.env.NODE_ENV':'"production"' },
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
  });
  const { view } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const dialog = view();
  for (const label of ['成品指令编号', '成品指令名称', '发送接口', '封装', 'BIN 保存目录', 'BIN 文件名'])
    assert.ok(dialog.includes('aria-label="' + label + '"'), label);
  for (const value of ['示例名称', 'artifact.bin']) assert.ok(dialog.includes('value="' + value + '"'));
  assert.doesNotMatch(dialog, /成品指令分类|示例分类|指定本条主控封装参数/);
  assert.doesNotMatch(view('tc.memory.write.generate'), /成品指令编号/);
  const route = { interfaceId:'main', interfaceName:'前置站', enabled:true, revision:'r1', controlNode:'VXWORK',
    standardEnvelope:'sunwise_control', wrapStandard:true, controlSplit994:true };
  const numbers = { function_id:221, interface_id:91, unit_id:4 };
  const configured = { ...route, controlDefaults:numbers };
  const inherited = view(undefined, configured);
  assert.match(inherited, /沿用封装默认值.*功能号.*221.*接口号.*91.*部件号.*4/s);
  assert.doesNotMatch(inherited, /<input aria-label="(?:功能号|接口号|部件号)"/);
  assert.match(view(undefined, configured, { ...numbers, node:'VXWORK', unit_id:9 }), /沿用指令原值.*部件号.*<b>9</s);
  assert.match(view(undefined, route), /该主控封装没有默认参数/);
  assert.doesNotMatch(view(undefined, { ...route, wrapStandard:false, standardEnvelope:undefined }),
    /主控封装参数|功能号|接口号|部件号/);
});

test('Save BIN prefers the model command root and creates only the confirmed dated directory', async t => {
  const previous = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  t.after(() => { (globalThis as any).window = previous; });
  const root = await mkdtemp(path.join(os.tmpdir(), 'bin-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '试验' }, signal());
  await library.catalog.change(signal(), data => { data.models[0].rootPath = root; });
  const commands = path.join(root, '指令');
  await mkdir(commands);
  for (const folder of [root, commands]) await library.catalog.register({ modelId: model.id, path: folder, resourceKind: 'command_library' }, signal());
  const catalog = await library.catalog.load(signal());
  const snapshot = { ...catalog, selectedId: model.id, sources: catalog.sources.map(item => ({ ...item, exists: true })) };
  const controller = new TelecommandController({ subscribe: () => () => {}, getSnapshot: () => snapshot } as any, async () => { throw new Error('unexpected request'); });
  t.after(() => controller.dispose());
  controller.requestBinSave('tc.command.generate', {});
  const modal = controller.getSnapshot().modal!;
  assert.equal(modal.directory, modal.managedDirectory);
  assert.equal(path.dirname(path.dirname(modal.directory)), commands);
  assert.match(path.basename(modal.directory), /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(await readdir(commands), []);
  const scope = { modelId: model.id, rootPath: root, sources: catalog.sources, actor: { kind: 'ui' as const } };
  const destination = await prepareBinDirectory(scope, modal.directory, signal());
  assert.equal(destination.sourceId, catalog.sources[1].id);
  assert.equal(destination.relativePath, '独立指令/' + path.basename(modal.directory));
  assert.deepEqual(await readdir(destination.path), []);
  assert.deepEqual(await prepareBinDirectory(scope, modal.directory, signal()), destination);
  await assert.rejects(prepareBinDirectory(scope, path.join(root, '其他', '2026-01-01'), signal()), code('OUTSIDE_REGISTERED_SCOPE'));
  await assert.rejects(prepareBinDirectory(scope, path.join(commands, '独立指令', '2026-02-31'), signal()), code('OUTSIDE_REGISTERED_SCOPE'));
});

test('old operation receipts follow archived registrations and listing never reopens the workset', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bin-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '回执' }, signal());
  const bin = path.join(root, '指令', '独立指令', '2026-12-09', 'old.bin');
  const old = path.join(root, '指令', 'old.bin');
  await mkdir(path.dirname(bin), { recursive: true });
  await writeFile(bin, 'fixture');
  const registered = await library.catalog.register({ modelId: model.id, path: bin, resourceKind: 'command_library' }, signal());
  await library.catalog.change(signal(), data => { data.models[0].rootPath = root; data.sources[0].previousBinPath = old; });
  let calls = 0;
  const runtime = {
    status: () => ({ state: 'READY' }),
    call: async (method: string) => {
      if (method === 'tc.artifact.list') return { status: 'OK', artifacts: [{ path: old }] };
      if (method === 'tc.operation.result') return { status: 'OK', operationId: 'old', artifacts: [{ path: old }] };
      assert.equal(method, 'tc.bin.workset.openBatch');
      calls++; return { status: 'OK' };
    },
  } as any;
  const service = new TelecommandService(runtime, library, new EventsService(runtime, library));
  for (const method of ['tc.artifact.list', 'tc.operation.result']) {
    const result = await service.forModel(method, { modelId: model.id }, signal());
    const file = (result.artifacts as any[])[0];
    assert.equal(file.path, bin);
    assert.equal(file.resourceId, resourceId(registered.id, ''));
    assert.equal(calls, method === 'tc.artifact.list' ? 0 : 1);
  }
  assert.equal((await library.catalog.load(signal())).sources.length, 1);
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
    const batch = await call('tc.command.previewBatch', { protocolResourceId, items: Array.from({ length: 100 }, () => ({ commandId: args.commandId, parameters: args.parameters })) });
    assert.equal((batch.previews as any[]).length, 100);
    assert.ok((batch.previews as any[]).every(item => item.hex === preview.hex));
    const destination = { sourceId: folder.id, relativePath: '用户命名.bin', protocolVersion: opened.version };
    const operationId = '9ce9b7d0-d3f9-4eca-b919-8e263be50980';
    const nativeCall = f.manager.call.bind(f.manager);
    let lost = false;
    f.manager.call = (async (method: string, input: Record<string, unknown>, ...rest: any[]) => {
      const result = await nativeCall(method, input, ...rest);
      if (!lost && method === 'tc.command.generate') {
        lost = true;
        throw new Error('simulated lost response after Native commit');
      }
      return result;
    }) as typeof f.manager.call;
    const saved = await call('tc.command.generate', { ...args, saveTo: destination, operationId });
    assert.ok(lost);
    assert.equal(saved.operationId, operationId);
    const repeated = await call('tc.command.generate', { ...args, saveTo: destination, operationId });
    assert.equal((repeated.artifacts as any[])[0].resourceId, (saved.artifacts as any[])[0].resourceId);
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
    const auto = (await call('tc.bin.metadata.get', { resourceId: file.resourceId })).metadata as Record<string, unknown>;
    assert.equal(auto.commandCode, 'TC-DEMO-001');
    assert.equal(auto.sourceCommandId, args.commandId);
    assert.equal(auto.sourceProtocolResourceId, protocolResourceId);
    assert.equal(auto.sourceProtocolVersion, opened.version);
    const catalog = { commandCode: 'my-42', commandName: '第二条', category: '单独分类', defaultInterfaceId: '' };
    const named = { ...destination, relativePath: '另存文件.bin', catalog };
    const second = await call('tc.command.generate', { ...args, saveTo: named });
    const secondId = (second.artifacts as Record<string, string>[])[0].resourceId;
    assert.notEqual(secondId, file.resourceId);
    const meta = (await call('tc.bin.metadata.get', { resourceId: secondId })).metadata as Record<string, unknown>;
    assert.equal(meta.commandCode, 'MY-42');
    assert.equal(meta.commandName, '第二条');
    assert.equal(meta.category, '单独分类');
    assert.equal(meta.sourceCommandId, args.commandId);
    assert.equal(meta.defaultInterfaceId, undefined);
    for (const [status, patch] of [
      ['BIN_CODE_CONFLICT', { commandCode: 'MY-42' }],
      ['INTERFACE_CHANGED', { commandCode: 'next', defaultInterfaceId: 'standard', interfaceRevision: 'stale' }],
      ['INVALID_BIN_CATALOG', { commandCode: 'invalid code' }],
    ] as const) {
      const relativePath = status + '.bin';
      await assert.rejects(call('tc.command.generate', { ...args, saveTo: {
        ...named, relativePath, catalog: { ...catalog, ...patch },
      } }), code(status));
      assert.ok(!(await readdir(f.resources)).includes(relativePath));
    }
    await f.manager.restart();
    for (const query of ['MY-42', '第二条', '单独分类']) {
      const page = await call('tc.bin.list', { openedOnly: true, query });
      assert.equal(page.total, 1);
      assert.equal((page.items as Record<string, unknown>[])[0].resourceId, secondId);
    }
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


test('500 BIN imports are registered from paged receipts and retries reuse the same outputs', async () => {
  const f = await tcFixture(), library = createServices({ catalogPath: path.join(f.root, 'bulk-catalog.json') });
  try {
    const model = await library.catalog.create({ name: '500 个合成 BIN' }, signal());
    const folder = path.join(f.resources, 'bulk-import');
    await mkdir(folder);
    await Promise.all(Array.from({ length: 500 }, (_, i) => {
      const bytes = Buffer.alloc(4); bytes.writeUInt32BE(i);
      return writeFile(path.join(folder, `synthetic-${i}.bin`), bytes);
    }));
    const source = await library.catalog.register({ modelId: model.id, path: folder, resourceKind: 'command_library' }, signal());
    const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library));
    try {
      await service.initialize();
      const call = (args: Record<string, unknown>) => service.forModel('tc.bin.import', { modelId: model.id, resourceId: resourceId(source.id, ''), ...args }, signal());
      const plan = await call({});
      assert.equal((plan.entries as any[]).length, 500);
      const request = { confirmCopy: true, expectedVersion: plan.sourceVersion, decisions: {} };
      const imported = await call(request);
      assert.equal((imported.files as any[]).length, 500);
      const state = await library.catalog.load(signal());
      assert.equal(state.sources.filter(item => item.type === 'file' && item.modelId === model.id).length, 500);
      await f.manager.restart(signal());
      const replay = await call(request);
      assert.equal(replay.operationId, imported.operationId);
      assert.deepEqual((replay.files as any[]).map(item=>item.resourceId), (imported.files as any[]).map(item=>item.resourceId));
      assert.equal((await library.catalog.load(signal())).sources.length, state.sources.length);
      assert.equal((await readdir(folder)).length, 500);
    } finally { await service.dispose(); }
  } finally { await f.dispose(); }
});


test('about 1,000 physical memory dump BINs return compact, paged receipts and register completely', async () => {
  const f = await tcFixture(), library = createServices({ catalogPath: path.join(f.root, 'bulk-generate-catalog.json') });
  try {
    const model = await library.catalog.create({ name: '批量下卸合成验收' }, signal());
    await writeFile(f.protocolPath, JSON.stringify({ commands: [{
      command_id: 'MEM-DUMP', name: '内存下卸', generator_type: 'memory_dump', target_type: 'standard',
      format: { packet_id: '16 01', packet_control: 'C0 00', packet_type: '17' }, parameters: [],
    }] }));
    const directory = await library.catalog.register({ modelId: model.id, path: f.resources, resourceKind: 'command_library' }, signal());
    const protocol = await library.catalog.register({ modelId: model.id, path: f.protocolPath, resourceKind: 'tc_protocol' }, signal());
    const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library));
    try {
      await service.initialize();
      const call = (method: string, args: Record<string, unknown>) => service.forModel(method, { modelId: model.id, ...args }, signal());
      const protocolResourceId = resourceId(protocol.id, '');
      const opened = await call('tc.protocol.open', { protocolResourceId });
      const result = await call('tc.memory.dump.generate', {
        protocolResourceId, commandId: 'MEM-DUMP', addresses: [{ address: '0x20000000', length: 65_000_000 }],
        saveTo: { sourceId: directory.id, relativePath: 'bulk.bin', protocolVersion: opened.version },
      });
      const artifacts = result.artifacts as any[];
      assert.ok(artifacts.length >= 900 && artifacts.length <= 1000);
      assert.deepEqual(artifacts.map(item=>item.physical_index), artifacts.map((_,index)=>index));
      assert.equal(new Set(artifacts.map(item=>item.resourceId)).size, artifacts.length);
      assert.equal((await library.catalog.load(signal())).sources.filter(item=>item.resourceKind==='command_library' && item.type==='file').length, artifacts.length);
      assert.equal(result.sent, false);
    } finally { await service.dispose(); }
  } finally { await f.dispose(); }
});

test('generated BIN follows current EB90 defaults without copying them into command overrides', async () => {
  const f = await tcFixture();
  try {
    const interfaceId = 'a47d479f-2a30-4b46-bf5b-267680117080';
    const settings = (revision: string, numbers: number[]) => ({ revision, routes: [{
      interfaceId, interfaceName: '模拟前置站', enabled: true, mode: 'simulation',
      host: '127.0.0.1', port: 50102, targetType: 'standard', wrapStandard: true,
      standardEnvelope: 'sunwise_control', controlNode: 'VXWORK', controlSplit994: true,
      controlDefaults: { function_id: numbers[0], interface_id: numbers[1], unit_id: numbers[2] },
    }] });
    const original = [221, 91, 4], changed = [222, 92, 5];
    const bind = (revision: string, numbers: number[]) =>
      Object.assign(f.scope, { actor: { kind: 'ui' }, interfaceConfigurations: settings(revision, numbers) });
    bind('r1', original);
    const protocolResourceId = f.protocolResourceId;
    const opened = await f.call('tc.protocol.open', { protocolResourceId });
    const args = { protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 7 } };
    const save = async (relativePath: string, override?: number[]) => {
      await f.call('tc.command.generate', { ...args, saveTo: {
        sourceId: 'source-dir', relativePath, protocolVersion: opened.version,
        catalog: { commandName: '测试指令', commandCode: '', defaultInterfaceId: interfaceId, interfaceRevision: 'r1',
          ...(override && { vtcControl: { function_id: override[0], interface_id: override[1], unit_id: override[2] } }) },
      } });
      return resourceId('source-dir', relativePath);
    };
    const id = await save('沿用.bin');
    const fixed = await save('指定.bin', [333, 12, 0]);
    await f.call('tc.bin.workset.openBatch', { rows: [id, fixed].map(resourceId => ({ resourceId, payloadSemantics: 'command_payload', sourceCommandId: args.commandId })) });
    const meta = (await f.call('tc.bin.metadata.get', { resourceId: id })).metadata as Record<string, unknown>;
    assert.equal(meta.defaultInterfaceId, interfaceId);
    assert.equal(meta.category, '验证');
    assert.equal(meta.vtcControl, undefined);
    assert.equal(meta.vtcControlOverride, undefined);
    const preview = async (resourceId: string, interfaceRevision: string) => {
      const { revision, name, hex } = await f.call('tc.bin.edit.open', { resourceId });
      const result = await f.call('tc.bin.edit.preview', { resourceId, revision, name, hex,
        defaultInterfaceId: interfaceId, interfaceRevision });
      const frame = Buffer.from(String(result.hex).replaceAll(' ', ''), 'hex');
      assert.deepEqual(frame.subarray(25,-4), Buffer.from(String(hex), 'hex'));
      return [frame.readUInt16LE(20), frame.readUInt16LE(22), frame[24]];
    };
    assert.deepEqual(await preview(id, 'r1'), original);
    bind('r2', changed);
    assert.deepEqual(await preview(id, 'r2'), changed);
    assert.deepEqual(await preview(fixed, 'r2'), [333, 12, 0]);
  } finally { await f.dispose(); }
});

test('named saves validate fresh indexed source bytes before registration and reject later file changes', async () => {
  const f = await tcFixture();
  try {
    const interfaceId = 'a47d479f-2a30-4b46-bf5b-267680117080';
    Object.assign(f.scope, { actor:{kind:'ui'}, interfaceConfigurations:{revision:'r1', routes:[{
      interfaceId, interfaceName:'模拟站', enabled:true, mode:'simulation', host:'127.0.0.1', port:50102,
      targetType:'standard', wrapStandard:true, standardEnvelope:'sunwise_control', controlSplit994:true,
    }]} });
    const binding = { node:'VXWORK', function_id:221, interface_id:91, unit_id:4, split_994:true };
    const doc = JSON.parse(await readFile(f.protocolPath, 'utf8'));
    const base = doc.commands[0];
    const metadata = { sunwise_control:binding };
    const source = { ...base, packet_format:'sunwise_control', metadata,
      format:{ ...base.format, include_header:false, checksum_bytes:4, packet_format:'sunwise_control' } };
    await writeFile(f.protocolPath, JSON.stringify({ commands:[source, { ...base, command_id:'tw2', packet_format:'tw2', metadata }] }));
    const protocolResourceId = f.protocolResourceId;
    const opened = await f.call('tc.protocol.open', {protocolResourceId});
    for (const commandId of ['TC-DEMO','tw2']) {
      const args = { protocolResourceId, commandId, parameters:{ Mode:1, Value:7 } };
      const preview = await f.call('tc.command.preview', args);
      const relativePath = commandId + '.bin';
      const saveTo = { sourceId:'source-dir', relativePath, protocolVersion:opened.version,
        catalog:{defaultInterfaceId:interfaceId,interfaceRevision:'r1'} };
      const result = await f.call('tc.command.generate', { ...args, saveTo });
      assert.equal(result.sent,false);
      const id = resourceId('source-dir',relativePath);
      const bytes = await readFile(path.join(f.resources,relativePath));
      assert.deepEqual(bytes,Buffer.from(String(preview.hex).replaceAll(' ',''),'hex'));
      const verified = await f.call('tc.bin.verify',{resourceId:id});
      assert.deepEqual((verified.metadata as any).vtcControl,binding);
      assert.equal((verified.metadata as any).defaultInterfaceId,interfaceId);
      bytes[0] ^= 1;
      await writeFile(path.join(f.resources,relativePath),bytes);
      await assert.rejects(f.call('tc.bin.verify',{resourceId:id}),code('RESOURCE_CHANGED'));
    }
  } finally { await f.dispose(); }
});
