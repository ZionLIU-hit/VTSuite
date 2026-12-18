import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { TelemetryController, identity, refKey } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

// These exercise real Catalog/session binding and disk persistence without
// starting Native; decoder/UDP evidence belongs to Native integration tests.
async function fixture() {
  const root = path.resolve('.local/tests/tm-host', randomUUID()); await mkdir(root, { recursive: true });
  const signal = new AbortController().signal, library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '遥测业务测试' }, signal), other = await library.catalog.create({ name: '其他型号' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  await library.catalog.bindSession(model.id, 'tm-session', signal);
  const manager = new RuntimeManager({ executable: path.join(root, 'not-started.exe'), stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library);
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel('tm.' + method, { ...args, modelId: model.id }, signal);
  return { root, signal, library, model, other, manager, service, call };
}
test('TM shared pages preserve three-part identity, explicit saves, conflicts and restart', async () => {
  const f = await fixture(), references = [{ sourceId: 's1', packetId: 'p1', telemetryId: '001' }, { sourceId: 's2', packetId: 'p1', telemetryId: '001' }];
  const created = await f.call('page.create', { name: '跨来源页面', references });
  assert.deepEqual(created.page.references, references); assert.equal(created.page.saved, false);
  const saved = await f.call('page.save', { pageId: created.page.id, expectedRevision: created.page.revision });
  const modified = await f.call('page.update', { pageId: saved.page.id, expectedRevision: saved.page.revision, name: '未保存修改' });
  assert.equal(modified.page.dirty, true);
  await assert.rejects(f.call('page.update', { pageId: saved.page.id, expectedRevision: saved.page.revision, name: '过时修改' }), { code: 'VERSION_CONFLICT' });
  await f.call('preferences.update', { preferences: { autoUpdateFollowing: true } });
  const disk = JSON.parse(await readFile(path.join(f.root, '.vtsuite/telemetry.json'), 'utf8'));
  assert.equal(disk.pages[0].name, '跨来源页面', '其他配置保存不能保存脏页面');
  const reopened = new TelemetryService(f.manager, f.library);
  const restored = await reopened.forModel('tm.page.list', { modelId: f.model.id }, f.signal);
  assert.equal(restored.pages[0].name, '跨来源页面'); assert.deepEqual(restored.pages[0].references, references);
  assert.equal((await reopened.forModel('tm.preferences.get', { modelId: f.model.id }, f.signal)).preferences.autoUpdateFollowing, true);
  assert.equal(f.manager.status().state, 'STOPPED');
});
test('row-created plots save their latest layout as a favorite and stay deleted after reopening', async () => {
  const f = await fixture();
  const modelList = { getSnapshot: () => ({ selectedId: f.model.id }), subscribe: () => () => {} };
  const controller = new TelemetryController(modelList as unknown as LibraryController, async (_, args) => {
    const method = String(args.method);
    if (method === 'tm.protocol.list') return { status: 'OK', items: [] };
    return f.call(method.slice(3), args) as Promise<any>;
  });
  try {
    const definition = { id: 'TM-001', name: '温度', sourceId: 'source-a', packetId: 'packet-1' };
    const reference = identity(definition);
    controller.patch({ definitions: [definition], selected: [refKey(reference)] });
    await controller.plot('step');
    const plot = controller.getSnapshot().pages[0]!;
    assert.equal(controller.getSnapshot().page, plot.id);
    assert.equal(plot.layout?.kind, 'plot');
    assert.equal(plot.layout?.plotSettings.type, 'step');
    assert.deepEqual(plot.references, [reference]);
    assert.equal(plot.saved, false);

    const unregister = controller.registerPlotEdits(f.model.id, plot.id, () =>
      controller.updatePage(plot, { layout: { ...plot.layout, plotLayout: { rows: 2, columns: 1 } } }));
    await controller.savePage(plot);
    unregister();

    const reopen = () => new TelemetryService(f.manager, f.library);
    const readPages = (service: TelemetryService) => service.forModel('tm.page.list', { modelId: f.model.id }, f.signal);
    const restarted = reopen();
    const saved = (await readPages(restarted)).pages[0];
    assert.equal(saved.saved, true);
    assert.deepEqual(saved.layout.plotLayout, { rows: 2, columns: 1 });
    assert.deepEqual(saved.references, [reference]);
    await restarted.forModel('tm.page.remove', {
      modelId: f.model.id, pageId: saved.id, expectedRevision: saved.revision,
    }, f.signal);
    assert.deepEqual((await readPages(reopen())).pages, []);
  } finally {
    controller.dispose();
  }
});
test('TM remembers relative save locations per model and merges each purpose without changing other preferences', async () => {
  const f = await fixture();
  const otherRoot = path.join(f.root, 'other-model'); await mkdir(otherRoot);
  await f.library.catalog.change(f.signal, catalog => { catalog.models.find(model => model.id === f.other.id)!.rootPath = otherRoot; });
  await f.call('preferences.update', { preferences: { autoUpdateFollowing: true, saveLocations: { new: { sourceId: 'protocol-source', relativeDirectory: '协议' }, export: { sourceId: 'export-source', relativeDirectory: '导出' } } } });
  await f.call('preferences.update', { preferences: { saveLocations: { saveAs: { sourceId: 'protocol-source', relativeDirectory: '协议/工作副本' }, record: { sourceId: 'data-source', relativeDirectory: '记录' }, raw: { sourceId: 'data-source', relativeDirectory: '原始报文' } } } });
  await f.call('preferences.update', { preferences: { saveLocations: { export: { sourceId: 'export-source', relativeDirectory: '导出/本次' } } } });
  const reopened = new TelemetryService(f.manager, f.library), restored = await reopened.forModel('tm.preferences.get', { modelId: f.model.id }, f.signal);
  assert.equal(restored.preferences.autoUpdateFollowing, true);
  assert.deepEqual(restored.preferences.saveLocations, { new: { sourceId: 'protocol-source', relativeDirectory: '协议' }, saveAs: { sourceId: 'protocol-source', relativeDirectory: '协议/工作副本' }, export: { sourceId: 'export-source', relativeDirectory: '导出/本次' }, record: { sourceId: 'data-source', relativeDirectory: '记录' }, raw: { sourceId: 'data-source', relativeDirectory: '原始报文' } });
  assert.equal((await reopened.forModel('tm.preferences.get', { modelId: f.other.id }, f.signal)).preferences.saveLocations, undefined);
  await assert.rejects(f.call('preferences.update', { preferences: { saveLocations: { unknown: { sourceId: 'x', relativeDirectory: '' } } } }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.call('preferences.update', { preferences: { saveLocations: { raw: { sourceId: 'x', relativeDirectory: f.root } } } }), { code: 'INVALID_ARGUMENT' });
  const disk = JSON.parse(await readFile(path.join(f.root, '.vtsuite/telemetry.json'), 'utf8'));
  assert.equal(JSON.stringify(disk.preferences.saveLocations).includes(f.root), false);
  assert.equal(disk.preferences.saveLocations.raw.sourceId, 'data-source');
  assert.equal(f.manager.status().state, 'STOPPED');
});
test('TM receive settings are model owned, validated, versioned and separate from telecommand', async () => {
  const f = await fixture(), initial = await f.call('source.list');
  const configured = await f.call('source.configure', { expectedRevision: initial.revision, configuration: { name: '主UDP', channel: 'telemetry', bindAddress: '0.0.0.0', port: 31001, multicastGroup: '239.1.2.3', interfaceAddress: '127.0.0.1' } });
  assert.equal(configured.configuration.channel, 'telemetry'); assert.equal(configured.configuration.port, 31001);
  await assert.rejects(f.call('source.configure', { expectedRevision: initial.revision, configuration: { channel: 'telemetry', bindAddress: '0.0.0.0', port: 31002 } }), { code: 'VERSION_CONFLICT' });
  await assert.rejects(f.call('source.configure', { expectedRevision: configured.revision, configuration: { channel: 'telemetry', bindAddress: '0.0.0.0', port: -1 } }), { code: 'INVALID_CONFIGURATION' });
  const disk = JSON.parse(await readFile(path.join(f.root, '.vtsuite/telemetry.json'), 'utf8'));
  assert.equal(Object.values(disk.receivers).length, 1); assert.equal('standard' in disk, false);
});

test('a fresh workbench restores the last protocol and packet without starting reception', async () => {
  const f = await fixture();
  const file = path.join(f.root, '恢复协议.json');
  await writeFile(file, '{}');
  const source = await f.library.catalog.register({ modelId: f.model.id, path: file, resourceKind: 'tm_protocol' }, f.signal);
  const id = resourceId(source.id, '');
  const packet = JSON.stringify(['source-a', 'packet-1', '']);
  await f.call('preferences.update', { preferences: { workspaceView: { resourceId: id, version: 'previous', packet } } });
  const libraryController = { getSnapshot: () => ({ selectedId: f.model.id }), subscribe: () => () => {} };
  const calls: string[] = [];
  const controller = new TelemetryController(libraryController as unknown as LibraryController, async (_, args) => {
    const method = String(args.method);
    calls.push(method);
    if (method === 'tm.protocol.list') return { status: 'OK', items: [] };
    if (method === 'tm.runtime.status') return { status: 'OK', activeResourceId: '' };
    if (method === 'tm.protocol.open') {
      assert.equal(args.resourceId, id);
      assert.equal(args.requireProtocolSet, true);
      return { status: 'OK', resourceId: id, version: 'latest', protocol: { documentType: 'vtm.protocol-set' },
        definitions: [{ id: 'A', sourceId: 'source-a', packetId: 'packet-1' }] };
    }
    return f.call(method.slice(3), args) as Promise<any>;
  });
  try {
    await controller.refresh();
    await controller.refresh();
    assert.equal(controller.getSnapshot().protocol?.version, 'latest');
    assert.equal(controller.getSnapshot().packet, packet);
    assert.equal(calls.filter(method => method === 'tm.protocol.open').length, 1);
    assert.ok(!calls.some(method => method.startsWith('tm.source.start')));
  } finally { controller.dispose(); }
});

test('TM channel settings expose registered protocol-set source choices and reject foreign bindings before save', async () => {
  const f = await fixture();
  const protocolSetPath = path.join(f.root, 'channel-set.json');
  await writeFile(protocolSetPath, JSON.stringify({
    documentType: 'vtm.protocol-set', schemaVersion: '1.0', protocolSetId: 'set', protocolSetName: '测试集',
    sources: [{ sourceId: 'source-a', groupName: 'A', originalFilename: 'A.json', protocol: { schemaVersion: '2.0', protocolId: 'A', protocolName: 'A', telemetry: [] } }],
  }));
  const source = await f.library.catalog.register({ modelId: f.model.id, path: protocolSetPath, resourceKind: 'tm_protocol' }, f.signal);
  const setId = resourceId(source.id, '');
  const choices = await f.call('source.list');
  assert.equal(choices.protocolSets[0].resourceId, setId);
  assert.deepEqual(choices.protocolSets[0].sources.map((item: any) => item.sourceId), ['source-a']);
  await assert.rejects(f.call('source.configure', {
    expectedRevision: choices.revision,
    configuration: { id: 'invalid-binding', name: '错误来源', protocolResourceId: setId, listenAddress: '127.0.0.1', port: 31003, protocolSourceIds: ['source-outside'] },
  }), { code: 'INVALID_SOURCE_BINDING' });
  assert.equal((await f.call('source.list')).configurations.length, 0);
});

test('TM batch receiver edits require explicit deletions and allow deleting the last row', async () => {
  const f = await fixture();
  const initial = await f.call('source.list');
  const created = await f.call('source.configure', {
    expectedRevision: initial.revision,
    configuration: { id: 'legacy-channel', name: '旧通道', listenAddress: '127.0.0.1', port: 31040, protocolSourceIds: [] },
  });
  const layoutChange = await f.call('preferences.update', { preferences: { autoUpdateFollowing: true } });
  assert.notEqual(layoutChange.revision, created.revision);
  assert.equal((await f.call('source.list')).revision, created.revision);
  await assert.rejects(f.call('source.configureBatch', {
    protocolResourceId: '', expectedRevision: created.revision, removeIds: [],
    configurations: [
      { ...created.configuration, name: '待修改通道' },
      { id: 'bad-port', name: '端口错误通道', listenAddress: '127.0.0.1', port: 0, protocolSourceIds: [] },
    ],
  }), { code: 'INVALID_CONFIGURATION', message: /端口错误通道.*UDP 端口/ });
  assert.equal((await f.call('source.list')).configurations[0].name, '旧通道');
  await assert.rejects(f.call('source.configureBatch', {
    protocolResourceId: '', expectedRevision: created.revision, removeIds: [],
    configurations: [{ id: 'new-channel', name: '新通道', listenAddress: '127.0.0.1', port: 31041, protocolSourceIds: [] }],
  }), { code: 'INVALID_CONFIGURATION' });
  assert.equal((await f.call('source.list')).configurations[0].id, 'legacy-channel');

  const deleted = await f.call('source.configureBatch', {
    protocolResourceId: '', expectedRevision: created.revision, removeIds: ['legacy-channel'], configurations: [],
  });
  assert.deepEqual(deleted.removedIds, ['legacy-channel']);
  assert.deepEqual((await f.call('source.list')).configurations, []);
  await assert.rejects(f.call('source.configureBatch', {
    protocolResourceId: '', expectedRevision: created.revision, removeIds: [],
    configurations: [{ id: 'stale-channel', name: '旧草稿', listenAddress: '127.0.0.1', port: 31041, protocolSourceIds: [] }],
  }), { code: 'VERSION_CONFLICT' });
});

test('discarding a page restores its saved revision or removes an unsaved temporary page', async () => {
  const f = await fixture();
  const created = await f.call('page.create', { name: '已保存页面', references: [] });
  const saved = await f.call('page.save', { pageId: created.page.id, expectedRevision: created.page.revision });
  const changed = await f.call('page.update', { pageId: saved.page.id, expectedRevision: saved.page.revision, name: '应放弃的改名', references: [{ sourceId: 's', packetId: 'p', telemetryId: 'A' }] });
  const discarded = await f.call('page.discard', { pageId: changed.page.id, expectedRevision: changed.page.revision });
  assert.equal(discarded.page.name, '已保存页面'); assert.deepEqual(discarded.page.references, []); assert.equal(discarded.page.dirty, false);
  await assert.rejects(f.call('page.discard', { pageId: changed.page.id, expectedRevision: changed.page.revision }), { code: 'VERSION_CONFLICT' });
  const temporary = await f.call('page.create', { name: '临时页面', references: [] });
  await f.call('page.discard', { pageId: temporary.page.id, expectedRevision: temporary.page.revision });
  assert.deepEqual((await f.call('page.list')).pages.map((p: any) => p.name), ['已保存页面']);
  const disk = JSON.parse(await readFile(path.join(f.root, '.vtsuite/telemetry.json'), 'utf8'));
  assert.equal(disk.pages[0].name, '已保存页面');
});
test('TM tools resolve real Session before business calls and cannot bypass draft writes', async () => {
  const f = await fixture(), tools = createTelemetryTools(f.service);
  assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
  assert.equal(tools.find(tool => tool.name === 'vtsuite_tm_live_snapshot')?.isConcurrencySafe?.({}), true);
  assert.match((tools.find(tool => tool.name === 'vtsuite_tm_current_values')!.parameters as any).properties.protocolResourceId.description, /上下文.*已知时直接使用/);
  assert.notEqual(tools.find(tool => tool.name === 'vtsuite_tm_source_control')?.isConcurrencySafe?.({}), true);
  assert.ok(tools.some(t => t.name === 'vtsuite_tm_source_failed_capture'));
  assert.ok(tools.some(t => t.name === 'vtsuite_tm_source_capture_cancel'));
  const run = (name: string, args: Record<string, unknown> = {}, session = 'tm-session') => tools.find(t => t.name === 'vtsuite_tm_' + name)!.execute(args, { signal: f.signal, agent: { id: session } } as never) as Promise<Record<string, any>>;
  assert.equal((await run('page_list', {}, 'unbound')).status, 'MODEL_CONTEXT_REQUIRED');
  assert.equal((await run('page_list', { modelId: f.other.id })).status, 'MODEL_SCOPE_DENIED');
  await assert.rejects(f.service.forAgent('tm.protocol.patch', {}, 'tm-session', f.signal), { code: 'DRAFT_REQUIRED' });
  assert.equal((await run('page_create', { name: 'Agent页面', references: [] })).status, 'OK');
  assert.equal((await f.call('page.list')).pages[0].name, 'Agent页面');
  assert.equal(f.manager.status().state, 'STOPPED');
});
test('Telemetry exposes model categories without changing Catalog registration', async () => {
  const f = await fixture(), directory = path.join(f.root, 'protocols');
  await mkdir(directory);
  await writeFile(path.join(directory, 'a.json'), '{}');
  const folder = await f.library.catalog.register({ modelId: f.model.id, path: directory, resourceKind: 'tm_protocol', category: '原分类' }, f.signal);
  const before = await f.library.catalog.load(f.signal);
  assert.ok((await f.call('library.category.list')).categories.includes('原分类'));
  await assert.rejects(f.call('library.category.create', { name: '空分类' }), { code: 'MODEL_LIBRARY_REQUIRED' });
  await assert.rejects(f.call('library.resource.remove', { resourceId: resourceId(folder.id, 'a.json') }), { code: 'MODEL_LIBRARY_REQUIRED' });
  assert.deepEqual(await f.library.catalog.load(f.signal), before);
  assert.equal(await readFile(path.join(directory, 'a.json'), 'utf8'), '{}');
});

test('automatic and manual recordings use database even when the legacy data root is remembered', async () => {
  const f = await fixture();
  const folder = path.join(f.root, '数据');
  await mkdir(folder);
  const data = await f.library.catalog.register({ modelId: f.model.id, path: folder, category: '试验数据' }, f.signal);
  const destinations: unknown[] = [];
  Object.assign(f.manager, {
    async acquire() { return async () => {}; },
    status: () => ({ state: 'READY' }),
    async call(method: string, input: Record<string, unknown>) {
      assert.ok(method === 'tm.source.start' || method === 'tm.recording.start');
      destinations.push(method === 'tm.source.start' ? input.automaticRecordingTo : input.saveTo);
      return { status: 'OK' };
    },
  });
  try {
    const saveTo = { sourceId: data.id, relativePath: 'recording.sqlite' };
    await f.call('recording.start', { saveTo });
    assert.ok((await stat(path.join(folder, 'database'))).isDirectory());
    await f.call('recording.start', { saveTo: { ...saveTo, relativePath: 'database/recording.sqlite' } });
    await f.call('recording.start', { saveTo: { ...saveTo, relativePath: 'manual/recording.sqlite' } });
    await f.call('source.start');
    for (const relativeDirectory of ['', '.', 'custom']) {
      await f.call('preferences.update', { preferences: { saveLocations: { record: { sourceId: data.id, relativeDirectory } } } });
      await f.call('source.start');
    }
    assert.deepEqual(destinations, ['database', 'database', 'manual', 'database', 'database', 'database', 'custom'].map(folder =>
      ({ sourceId: data.id, relativePath: folder + '/recording.sqlite' })));
  } finally { await f.service.dispose(); }
});
