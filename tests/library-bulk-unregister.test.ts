import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CatalogService } from '../packages/vtsuite-library/src/catalog/catalog.js';
import type { Source } from '../packages/vtsuite-library/src/types.js';
import { unregisterUnavailable } from '../packages/vtsuite-library-ui/src/unregister-unavailable.js';

const snapshot = ({ id, absolutePath, type }: Source) => ({ id, absolutePath, type });

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vt-unregister-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = new CatalogService(path.join(root, 'catalog.json'));
  const signal = new AbortController().signal;
  const { id: modelId } = await catalog.create({ name: 'A' }, signal);
  const other = await catalog.create({ name: 'B' }, signal);
  const register = (item: string, model = modelId) => catalog.register({
    path: item, modelId: model, category: '指令', resourceKind: 'command_library',
  }, signal);
  const folder = path.join(root, '旧细则');
  const file = path.join(folder, '首条.bin');
  const offline = path.join(root, 'offline');
  await mkdir(folder);
  await writeFile(file, 'payload');
  const dir = await register(folder), bin = await register(file), foreign = await register(folder, other.id);
  await rename(folder, offline);
  return { root, catalog, signal, modelId, register, dir, bin, foreign, offline };
}

test('bulk removal only unregisters the confirmed missing sources of this model', async t => {
  const { root, catalog, signal, modelId, register, dir, bin, foreign, offline } = await fixture(t);
  const valid = await register(root);
  const entries = [dir, bin, valid].map(snapshot);
  const later = await register(offline);
  const moved = path.join(root, 'archive');
  await rename(offline, moved);
  const result = await unregisterUnavailable(catalog, { modelId, entries }, signal);
  assert.equal(result.status, 'OK');
  assert.equal(result.removed, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual((await catalog.load(signal)).sources, [foreign, valid, later]);
  assert.equal(await readFile(path.join(moved, '首条.bin'), 'utf8'), 'payload');
});

test('confirmation rechecks recovered, redirected and already unregistered sources under the catalog lock', async t => {
  const { root, catalog, signal, modelId, register, dir, bin, offline } = await fixture(t);
  const another = await register(offline);
  const entries = [dir, bin, another].map(snapshot);
  const second = new CatalogService(catalog.filename);
  await second.unregister(another.id, signal);
  await rename(offline, dir.absolutePath);
  const newFile = path.join(root, 'other.bin');
  await rename(bin.absolutePath, newFile);
  await second.updateSource({ sourceId: bin.id, path: newFile }, signal);
  // Even if the replacement also goes offline, it was not the path the user confirmed.
  await rename(newFile, path.join(root, 'backup.bin'));
  const before = await second.load(signal);
  const result = await unregisterUnavailable(catalog, { modelId, entries }, signal);
  assert.equal(result.removed, 0);
  assert.equal(result.skipped, 3);
  assert.deepEqual(await second.load(signal), before);
});

test('malformed, repeated and mixed-model selections fail atomically', async t => {
  const { catalog, signal, modelId, dir, foreign } = await fixture(t);
  const entry = snapshot(dir);
  const before = await readFile(catalog.filename);
  for (const entries of [[], 'all', [entry, null], [entry, entry], [entry, snapshot(foreign)],
    [{ ...entry, type: 'unknown' }], [{ ...entry, id: '' }], [{ id: dir.id }]]) {
    await assert.rejects(unregisterUnavailable(catalog, { modelId, entries }, signal));
    assert.deepEqual(await readFile(catalog.filename), before);
  }
});

test('cancelled bulk removal leaves the catalog unchanged', async t => {
  const { catalog, modelId, dir, bin } = await fixture(t);
  const before = await readFile(catalog.filename);
  const entries = [dir, bin].map(snapshot);
  await assert.rejects(unregisterUnavailable(catalog, { modelId, entries }, AbortSignal.abort()));
  assert.deepEqual(await readFile(catalog.filename), before);
});

test('a model switch during revalidation prevents the catalog write', async t => {
  const { catalog, modelId, dir, signal, foreign } = await fixture(t);
  const before = await readFile(catalog.filename);
  let checked = false;
  await assert.rejects(unregisterUnavailable(catalog, { modelId, entries: [snapshot(dir)] }, signal, () => {
    if (checked) return foreign.modelId;
    checked = true;
    return modelId;
  }), { status: 'MODEL_CHANGED' });
  assert.deepEqual(await readFile(catalog.filename), before);
});
