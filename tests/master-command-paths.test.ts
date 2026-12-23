import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CatalogService } from '../packages/vtsuite-library/src/catalog/catalog.js';
import { MasterCommandPaths } from '../packages/vtsuite-library/src/search/master-commands.js';
import { resourceId, ResourceResolver, ResourceSearchService, stableResourceId } from '../packages/vtsuite-library/src/search/resources.js';
import type { Source } from '../packages/vtsuite-library/src/types.js';
import { listRegisteredDirectoryChildren } from '../packages/vtsuite-library-ui/src/directory-browser.js';

const batch = 'VTC-SW-0123456789AB', other = 'VTC-SW-000000000001';
const child = '器上指令/测试/a.BIN', physical = '主控导出/' + child, legacy = batch + '/' + child;
const signal = new AbortController().signal;
const id = (rel: string) => resourceId('source', rel);

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-master-paths-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, '指令');
  const source: Source = { id: 'source', modelId: 'model', type: 'directory', resourceKind: 'command_library',
    absolutePath: root, displayName: '指令', category: '指令', tags: [], createdAt: '', updatedAt: '' };
  const catalog = new CatalogService(path.join(base, 'catalog.json'));
  const model = { id: 'model', name: '测试', code: '', description: '', createdAt: '', updatedAt: '' };
  await writeFile(catalog.filename, JSON.stringify({ schemaVersion: 1, models: [model], sources: [source] }));
  await mkdir(path.dirname(path.join(root, physical)), { recursive: true });
  await writeFile(path.join(root, physical), 'data');
  await writeFile(path.join(root, '主控导出/command_catalog.json'), '{}');
  const manifest = path.join(root, '主控导出/.vtc-master.json');
  const setOrigins = (origins: Record<string, string>) => writeFile(manifest, JSON.stringify({ schemaVersion: 1, origins }));
  await setOrigins({ [child]: batch, 'command_catalog.json': other });
  const list = (relativePath: string) => listRegisteredDirectoryChildren({ source, signal, relativePath, registeredSources: [source] });
  return { root, catalog, source, setOrigins, list, resolver: new ResourceResolver(catalog) };
}

test('merged command library browse, lookup, search and direct path agree on the old file identity', async t => {
  const { root, catalog, source, list, resolver } = await fixture(t);
  assert.deepEqual((await list('')).children.map(e => e.name), ['主控导出']);
  const master = await list('主控导出');
  assert.deepEqual(master.children.map(e => e.name), ['器上指令', 'command_catalog.json']);
  assert.equal(master.children[1].resourceId, id(other + '/command_catalog.json'));
  const file = (await list('主控导出/器上指令/测试')).children[0];
  assert.equal(file.resourceId, id(legacy));
  assert.equal(file.relativePath, physical);
  assert.equal(await stableResourceId(source, physical, signal), id(legacy));
  for (const rel of [physical, legacy]) {
    const resolved = await resolver.resolve(id(rel), signal);
    assert.equal(resolved.relativePath, physical);
    assert.equal(resolved.absolutePath, await realpath(path.join(root, physical)));
    assert.equal(resolved.resourceId, id(legacy));
  }
  const page = await new ResourceSearchService(catalog).search({ query: '主控导出' }, signal);
  assert.equal(page.status, 'OK');
  assert.equal(page.results.length, 2);
  assert.equal(page.results.find(e => e.relativePath === physical)?.resourceId, id(legacy));
  await assert.rejects(resolver.resolve(id(other + '/' + child), signal), { code: 'ENOENT' });
});

test('only migrated files under a registered command library are aliased, never directories or active batches', async t => {
  const { root, source, resolver } = await fixture(t);
  assert.equal(await stableResourceId({ ...source, resourceKind: 'unspecified' }, physical, signal), id(physical));
  assert.equal(await stableResourceId(source, '主控导出/器上指令', signal), id('主控导出/器上指令'));
  assert.equal(await stableResourceId(source, '主控导出/other.bin', signal), id('主控导出/other.bin'));
  await mkdir(path.dirname(path.join(root, legacy)), { recursive: true });
  await writeFile(path.join(root, legacy), 'old');
  assert.equal(await stableResourceId(source, physical, signal), id(physical));
  assert.equal((await resolver.resolve(id(legacy), signal)).relativePath, legacy);
  assert.equal((await resolver.resolve(id('主控导出/command_catalog.json'), signal)).resourceId, id(other + '/command_catalog.json'));
});

test('a malformed command index cannot introduce path traversal, aliases or conflicting names', async t => {
  const { setOrigins, resolver } = await fixture(t);
  for (const origins of [{}, { [child]: '../escape' }, { [child]: batch, [child.toLowerCase()]: other },
    ...['../a.bin', '/a.bin', 'a\\b.bin', 'C:/a.bin', 'a. /b.bin', 'a//b.bin', 'other.json'].map(key => ({ [key]: batch }))]) {
    await setOrigins(origins);
    await assert.rejects(resolver.resolve(id(physical), signal), { status: 'VTC_INDEX_INVALID' });
  }
});

test('a junction at the original batch prevents redirection and cannot be followed', async t => {
  const { root, source, resolver } = await fixture(t);
  try { await symlink(path.join(root, '主控导出'), path.join(root, batch), 'junction'); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return t.skip('Junction creation is unavailable');
    throw error;
  }
  assert.equal(await stableResourceId(source, physical, signal), id(physical));
  await assert.rejects(resolver.resolve(id(legacy), signal), { status: 'OUTSIDE_REGISTERED_SCOPE' });
});

test('one lookup snapshot handles thousands of commands across four batches without leaking into a refresh', async t => {
  const { root, setOrigins, source } = await fixture(t);
  const paths = new MasterCommandPaths();
  const origins = Object.fromEntries(Array.from({ length: 3379 }, (_, i) =>
    ['设备/' + i + '.bin', 'VTC-SW-00000000000' + (i % 4)]));
  await setOrigins(origins);
  for (const [name, owner] of Object.entries(origins)) {
    const result = await paths.resolve(source, root, '主控导出/' + name, signal);
    assert.equal(result.identity, owner + '/' + name);
    assert.equal(result.physical, '主控导出/' + name);
  }
  await setOrigins({ [child]: batch });
  const refreshed = new MasterCommandPaths();
  assert.equal((await refreshed.resolve(source, root, physical, signal)).identity, legacy);
  assert.equal((await refreshed.resolve(source, root, '主控导出/设备/1.bin', signal)).identity, '主控导出/设备/1.bin');
});
