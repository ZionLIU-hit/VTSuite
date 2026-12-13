import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { groupRegisteredFiles, defaultCategoryDirectory } from '../packages/vtsuite-library-ui/src/registered-directory.js';
import { listRegisteredDirectoryChildren } from '../packages/vtsuite-library-ui/src/directory-browser.js';

async function setup(t: import('node:test').TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vt-layout-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, '测试型号');
  const services = createServices({ catalogPath: path.join(root, 'catalog.json') });
  services.project.runtime = { createWorkspace: async () => ({ workspaceId: 'local' }), sessionWorkspace: async () => undefined };
  const signal = new AbortController().signal;
  const { modelId } = await services.project.initialize({ name: '测试型号', rootPath: projectRoot }, signal);
  const old = path.join(projectRoot, '.vtsuite', 'testing', 'drafts');
  await mkdir(old, { recursive: true });
  const spec = path.join(projectRoot, '测试细则');
  const bins = path.join(projectRoot, '指令');
  return { root, projectRoot, services, signal, modelId, old, spec, bins };
}

test('project initialization and legacy organization keep visible folders and real files aligned', async t => {
  const { root, projectRoot, services, signal, modelId, old, spec, bins } = await setup(t);
  const catalog = services.catalog;
  const first = await catalog.load(signal);
  assert.equal(first.sources.find(row => row.absolutePath === spec)?.resourceKind, 'test_specification');
  assert.equal(first.sources.find(row => row.absolutePath === bins)?.resourceKind, 'command_library');
  const legacy = first.sources.find(row => row.absolutePath === spec)!;
  await catalog.updateSource({ sourceId: legacy.id, path: old, category: '试验数据' }, signal);
  const draft = 'spec-1.vtspec.json';
  await writeFile(path.join(old, draft), JSON.stringify({ specification_id: 'spec-1', model_id: modelId, schema_version: '2.0' }));
  const cache = path.join(root, 'models', modelId, 'generated');
  await mkdir(cache, { recursive: true });
  const bin = async (file: string) => {
    await writeFile(file, 'test data');
    return catalog.register({ path: file, modelId, category: '协议与配置', resourceKind: 'command_library',
      tags: ['遥控', 'BIN', 'Runtime 产物'] }, signal);
  };
  const a = await bin(path.join(bins, '本地.bin'));
  const b = await bin(path.join(cache, 'artifact_abc_standard.bin'));
  const external = await bin(path.join(root, '用户.bin'));
  const session = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const data = path.join(projectRoot, '数据');
  await writeFile(path.join(data, session + '.sqlite'), 'db');
  await writeFile(path.join(data, session + '.protocol.json'), '{}');
  const organized = await services.project.organize(modelId, signal);
  assert.deepEqual(organized.skipped, []);
  assert.equal(organized.bins, 2);
  assert.equal(organized.drafts, 1);
  assert.equal(organized.recordings, 1);
  assert.deepEqual(await readdir(old), []);
  assert.deepEqual(await readdir(data), ['database']);
  assert.equal((await services.resolver.resolve(resourceId(legacy.id, draft), signal)).absolutePath, path.join(spec, draft));
  for (const entry of [a, b]) {
    const resource = await services.resolver.resolve(resourceId(entry.id, ''), signal);
    assert.equal(path.dirname(path.dirname(resource.absolutePath)), path.join(bins, '独立指令'));
    assert.equal(await readFile(resource.absolutePath, 'utf8'), 'test data');
  }
  assert.equal(await readFile(b.absolutePath, 'utf8'), 'test data');
  assert.equal((await services.resolver.resolve(resourceId(external.id, ''), signal)).absolutePath, external.absolutePath);
  assert.deepEqual(await readdir(bins), ['独立指令']);
  const revised = await catalog.load(signal);
  const ui = revised.sources.map(s => ({ ...s, exists: true, sourceId: s.id, status: 'OK' }));
  const tree = groupRegisteredFiles(ui);
  for (const [category, name] of [['试验数据','database'], ['指令','独立指令'], ['测试细则',draft]]) {
    const source = defaultCategoryDirectory(tree.topLevel, projectRoot, category)!;
    const page = await listRegisteredDirectoryChildren({ source: revised.sources.find(row => row.id === source.id)!, registeredSources: revised.sources, signal });
    assert.deepEqual(page.children.map(item => item.relativePath), [name]);
  }
  const again = await services.project.organize(modelId, signal);
  assert.equal(again.bins + again.drafts + again.recordings, 0);
  assert.deepEqual((await catalog.load(signal)).sources, revised.sources);
});

test('same-ID drafts and occupied destinations remain intact, active editing prevents migration', async t => {
  const { services, signal, modelId, old, spec, bins } = await setup(t);
  await writeFile(path.join(old, 'a.vtspec.json'), JSON.stringify({ specification_id: 'a', model_id: modelId, schema_version: '2.0' }));
  await writeFile(path.join(spec, 'different.vtspec.json'), JSON.stringify({ specification_id: 'a', model_id: modelId, schema_version: '2.0' }));
  const file = path.join(bins, 'exists.bin');
  await writeFile(file, 'original');
  const source = await services.catalog.register({ modelId, path: file, resourceKind: 'command_library',
    category: '指令', tags: ['BIN', 'Runtime 产物'] }, signal);
  const day = '2026-12-13';
  await services.catalog.change(signal, data => { data.sources.find(s => s.id === source.id)!.createdAt = day + 'T12:00:00'; });
  const target = path.join(bins, '独立指令', day);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, 'exists.bin'), 'unrelated');
  const lock = path.join(old, '..', '.specifications.lock');
  await writeFile(lock, 'busy');
  await assert.rejects(services.project.organize(modelId, signal), { status: 'CATALOG_BUSY' });
  assert.equal(await readFile(lock, 'utf8'), 'busy');
  await rm(lock);
  const result = await services.project.organize(modelId, signal);
  assert.deepEqual(result.skipped, ['a.vtspec.json', 'exists.bin']);
  assert.deepEqual(await readdir(spec), ['different.vtspec.json']);
  assert.deepEqual(await readdir(old), ['a.vtspec.json']);
  assert.equal(await readFile(file, 'utf8'), 'original');
  assert.equal(await readFile(path.join(target, 'exists.bin'), 'utf8'), 'unrelated');
});

test('catalog commit failure restores the entire previous layout', async t => {
  const { projectRoot, services, signal, modelId, old, spec, bins } = await setup(t);
  const data = path.join(projectRoot, '数据');
  const session = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await writeFile(path.join(data, session + '.sqlite'), 'db');
  await writeFile(path.join(data, session + '.protocol.json'), '{}');
  await writeFile(path.join(old, 'legacy.vtspec.json'), JSON.stringify({ specification_id: 'demo', model_id: modelId, schema_version: '2.0' }));
  const pathBin = path.join(bins, 'legacy.bin');
  await writeFile(pathBin, 'legacy');
  await services.catalog.register({ modelId, path: pathBin, resourceKind: 'command_library',
    category: '指令', tags: ['BIN', 'Runtime 产物'] }, signal);
  const previous = await services.catalog.load(signal);
  const change = services.catalog.change.bind(services.catalog);
  services.catalog.change = (current, callback) => change(current, async catalog => {
    await callback(catalog);
    throw new Error('test catalog failure');
  });
  await assert.rejects(services.project.organize(modelId, signal), /test catalog failure/);
  assert.deepEqual(await services.catalog.load(signal), previous);
  assert.deepEqual(await readdir(spec), []);
  assert.deepEqual(await readdir(old), ['legacy.vtspec.json']);
  assert.deepEqual(await readdir(path.join(data, 'database')), []);
  assert.equal(await readFile(path.join(data, session + '.sqlite'), 'utf8'), 'db');
  assert.equal(await readFile(pathBin, 'utf8'), 'legacy');
});
