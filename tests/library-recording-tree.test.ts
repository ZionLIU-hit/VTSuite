import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { listRegisteredDirectoryChildren as browse } from '../packages/vtsuite-library-ui/src/directory-browser.js';
import { CatalogService } from '../packages/vtsuite-library/src/catalog/catalog.js';
import { ResourceSearchService } from '../packages/vtsuite-library/src/search/resources.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-data-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = path.join(root, '数据');
  await mkdir(path.join(data, 'database'), { recursive: true });
  const catalog = new CatalogService(path.join(root, 'catalog.json'));
  const signal = new AbortController().signal;
  const { id: modelId } = await catalog.create({ name: 'test' }, signal);
  const source = await catalog.register({ modelId, path: data, category: '试验数据' }, signal);
  const session = randomUUID();
  const pair = [session + '.sqlite', session + '.protocol.json'];
  for (const file of pair) await writeFile(path.join(data, file), '');
  return { data, catalog, session, pair, input: { signal, source, registeredSources: [source] } };
}

test('loose recording files and locks do not inflate the data root count or affect search', async t => {
  const { data, catalog, session, pair, input } = await fixture(t);
  for (const suffix of ['-wal', '-shm', '.writer.lock', '.lock-diagnostic.json']) {
    await writeFile(path.join(data, session + '.sqlite' + suffix), '');
  }
  await mkdir(path.join(data, '.observations-v2'));
  const before = await readdir(data);
  const page = await browse(input);
  assert.deepEqual(page.children.map(c => c.name), ['database']);
  assert.equal(page.totalChildren, 1);
  assert.equal(page.nextCursor, null);
  const found = await new ResourceSearchService(catalog).search({ query: session }, input.signal);
  assert.deepEqual(found.results.map(file => file.filename).sort(), [...pair].sort());
  assert.deepEqual(await readdir(data), before);
});

test('legacy pairs are filtered before pagination without hiding user files or database contents', async t => {
  const { data, pair, input } = await fixture(t);
  const files = ['notes.sqlite', 'notes.protocol.json', 'ref.json', randomUUID() + '.sqlite', randomUUID() + '.protocol.json'];
  for (const file of files) await writeFile(path.join(data, file), '');
  for (const file of pair) await writeFile(path.join(data, 'database', file), '');
  const names: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await browse({ ...input, limit: 2, cursor });
    assert.equal(page.totalChildren, files.length + 1);
    names.push(...page.children.map(c => c.name));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(names.sort(), [...files, 'database'].sort());
  const nested = await browse({ ...input, relativePath: 'database' });
  assert.deepEqual(nested.children.map(c => c.name).sort(), [...pair].sort());
  const outside = await browse({ ...input, source: { ...input.source, category: '工程资料' } });
  assert.equal(outside.totalChildren, files.length + 3);
  const registered = { ...input.source, type: 'file' as const, id: 'registered', absolutePath: path.join(data, pair[0]) };
  const explicit = await browse({ ...input, registeredSources: [input.source, registered] });
  assert.equal(explicit.children.find(c => c.name === pair[0])?.registeredSourceId, registered.id);
});
