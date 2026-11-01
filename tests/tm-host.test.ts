import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';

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
  assert.equal(tools.length, 25); assert.equal(new Set(tools.map(t => t.name)).size, 25);
  const run = (name: string, args: Record<string, unknown> = {}, session = 'tm-session') => tools.find(t => t.name === 'vtsuite_tm_' + name)!.execute(args, { signal: f.signal, agent: { id: session } } as never) as Promise<Record<string, any>>;
  assert.equal((await run('page_list', {}, 'unbound')).status, 'MODEL_CONTEXT_REQUIRED');
  assert.equal((await run('page_list', { modelId: f.other.id })).status, 'MODEL_SCOPE_DENIED');
  await assert.rejects(f.service.forAgent('tm.protocol.patch', {}, 'tm-session', f.signal), { code: 'DRAFT_REQUIRED' });
  assert.equal((await run('page_create', { name: 'Agent页面', references: [] })).status, 'OK');
  assert.equal((await f.call('page.list')).pages[0].name, 'Agent页面');
  assert.equal(f.manager.status().state, 'STOPPED');
});
test('TM library keeps empty Catalog categories and resource operations inside a directory affect only the selected file', async () => {
  const f = await fixture(), directory = path.join(f.root, 'protocols'); await mkdir(directory);
  const a = path.join(directory, 'a.json'), b = path.join(directory, 'b.json'); await writeFile(a, '{}'); await writeFile(b, '{}');
  const folder = await f.library.catalog.register({ modelId: f.model.id, path: directory, resourceKind: 'tm_protocol', category: '原分类' }, f.signal);
  const empty = await f.call('library.category.create', { name: '空分类' }); assert.ok(empty.categories.includes('空分类'));
  const reopened = new TelemetryService(f.manager, f.library);
  assert.ok((await reopened.forModel('tm.library.category.list', { modelId: f.model.id }, f.signal)).categories.includes('空分类'));
  const renamed = await f.call('library.resource.rename', { resourceId: resourceId(folder.id, 'a.json'), displayName: '仅重命名甲' });
  assert.equal(renamed.source.type, 'file'); assert.notEqual(renamed.source.id, folder.id); assert.equal(renamed.source.absolutePath, a);
  const moved = await f.call('library.resource.move', { resourceId: renamed.resourceId, category: '空分类' }); assert.equal(moved.source.category, '空分类');
  await f.call('library.category.rename', { name: '空分类', newName: '新分类' });
  assert.equal((await f.library.catalog.load(f.signal)).sources.find(s => s.id === renamed.sourceId)!.category, '新分类');
  const removed = await f.call('library.resource.remove', { resourceId: moved.resourceId }); assert.equal(removed.source.resourceKind, 'unspecified');
  assert.equal(await readFile(a, 'utf8'), '{}'); assert.equal(await readFile(b, 'utf8'), '{}');
  const catalog = await f.library.catalog.load(f.signal), original = catalog.sources.find(s => s.id === folder.id)!;
  assert.equal(original.resourceKind, 'tm_protocol'); assert.equal(original.category, '原分类');
  assert.equal(catalog.sources.filter(s => s.modelId === f.model.id && s.type === 'file').length, 1);
  await f.call('library.category.create', { name: '另一个空分类' });
  await f.call('library.category.remove', { name: '另一个空分类' });
  assert.equal((await f.call('library.category.list')).categories.includes('另一个空分类'), false);
  await assert.rejects(f.service.forAgent('tm.library.resource.rename', { modelId: f.other.id, resourceId: moved.resourceId, displayName: '不能越界' }, 'tm-session', f.signal), { code: 'MODEL_SCOPE_DENIED' });
});
