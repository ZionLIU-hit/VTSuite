import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { LibrarySnapshots } from '../packages/vtsuite-library/src/catalog/snapshot.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';

const signal = new AbortController().signal;
async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'catalog-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const library = createServices({ catalogPath: path.join(dir, 'catalog.json') });
  const { id } = await library.catalog.create({ name: 'first' }, signal);
  const root = path.join(dir, 'drafts');
  await mkdir(root);
  const source = { modelId: id, path: root, resourceKind: 'test_specification' };
  await library.catalog.register(source, signal);
  return { dir, root, library, source };
}

test('100 draft saves change file contents without changing registration or rewriting the catalog', async t => {
  const { library: { catalog }, root, source } = await fixture(t);
  const initial = await catalog.revision(signal);
  const file = path.join(root, 'test.vtspec.json');
  for (let revision = 1; revision <= 100; ++revision) {
    await writeFile(file, JSON.stringify({ revision }));
    await catalog.register(source, signal);
    assert.equal(await catalog.revision(signal), initial);
  }
  assert.equal(JSON.parse(await readFile(file, 'utf8')).revision, 100);
  const batch = [source, { ...source, path: file }];
  await catalog.registerMany(batch, signal);
  const next = await catalog.revision(signal);
  assert.notEqual(next, initial);
  await catalog.registerMany(batch, signal);
  assert.equal(await catalog.revision(signal), next);
  assert.equal((await catalog.load(signal)).sources.length, 2);
});

test('snapshot caches unchanged scans but tracks disk-only changes, per-model isolation and a fallback scan', async t => {
  const { root, library, source } = await fixture(t);
  const { catalog, search } = library;
  let now = 0;
  const snapshots = new LibrarySnapshots(catalog, search, library.telemetryDocumentKinds, () => now);
  const second = await catalog.create({ name: 'second' }, signal);
  let calls = 0;
  const original = search.search.bind(search);
  t.mock.method(search, 'search', (...args: Parameters<typeof original>) => { calls++; return original(...args); });
  const first = await snapshots.read(signal);
  assert.equal(first.models[0].hasFiles, false);
  const initialCalls = calls;
  const repeated = await snapshots.read(signal);
  assert.equal(calls, initialCalls);
  assert.equal(repeated.contentRevision, first.contentRevision);
  const nested = path.join(root, 'new');
  await mkdir(nested);
  await utimes(root, 1, 1); // Deterministic even with coarse filesystem timestamps.
  const empty = await snapshots.read(signal);
  assert.equal(empty.catalogRevision, first.catalogRevision);
  assert.notEqual(empty.contentRevision, first.contentRevision);
  assert.equal(empty.models[0].hasFiles, false);
  await writeFile(path.join(nested, 'file.json'), '{}');
  now += 30000; // The registration and top-level directory metadata are unchanged.
  const found = await snapshots.read(signal);
  assert.equal(found.models.find(m => m.id === source.modelId)?.hasFiles, true);
  assert.equal(found.models.find(m => m.id === second.id)?.hasFiles, false);
  assert.equal(found.catalogRevision, first.catalogRevision);
  assert.notEqual(found.contentRevision, empty.contentRevision);
});

test('concurrent removal cannot publish new models with old sources, classifiers are shared per host', async t => {
  const { dir, library, source } = await fixture(t);
  const { catalog, search } = library;
  const peer = createServices({ catalogPath: path.join(dir, 'catalog.json') });
  const telemetry = new TelemetryService({} as never, library);
  assert.equal(telemetry['telemetryDocumentKinds'], library.telemetryDocumentKinds);
  const original = search.search.bind(search);
  t.mock.method(search, 'search', async (...args: Parameters<typeof original>) => {
    await peer.catalog.removeModel(source.modelId, signal);
    return original(...args);
  }, { times: 1 });
  const result = await library.snapshots.read(signal);
  assert.deepEqual(result.models, []);
  assert.deepEqual(result.sources, []);
  assert.equal(result.catalogRevision, await catalog.revision(signal));
});
