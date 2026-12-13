import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listRegisteredDirectoryChildren } from '../packages/vtsuite-library-ui/src/directory-browser.js';
import type { Source } from '../packages/vtsuite-library/src/types.js';

function source(id: string, modelId: string, absolutePath: string, type: Source['type']): Source {
  return { id, modelId, absolutePath, type, displayName: id, category: '协议与配置', tags: [], createdAt: '', updatedAt: '' };
}

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-directory-browser-'));
  const registeredRoot = source('root', 'model-a', root, 'directory');
  const signal = new AbortController().signal;
  return { root, registeredRoot, signal };
}

test('directory browsing uses direct children, stable order, resource identities, and complete cursor pagination', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await mkdir(path.join(fixture.root, 'B', 'C'), { recursive: true });
  await writeFile(path.join(fixture.root, 'z-last.json'), '{}');
  await writeFile(path.join(fixture.root, 'a-first.json'), '{}');
  const deep = source('registered-deep-file', 'model-a', path.join(fixture.root, 'B', 'C', 'deep.json'), 'file');
  await writeFile(deep.absolutePath, '{}');

  const first = await listRegisteredDirectoryChildren({
    source: fixture.registeredRoot, relativePath: '', limit: 1, registeredSources: [fixture.registeredRoot, deep], signal: fixture.signal,
  });
  assert.equal(first.children[0].name, 'B', 'directories sort before files');
  assert.equal(first.children[0].relativePath, 'B');
  assert.ok(first.children[0].browseId.startsWith('vtd1.'));
  assert.equal(first.totalChildren, 3);
  assert.ok(first.nextCursor);

  const second = await listRegisteredDirectoryChildren({
    source: fixture.registeredRoot, relativePath: 'B', limit: 10, registeredSources: [fixture.registeredRoot, deep], signal: fixture.signal,
  });
  assert.deepEqual(second.children.map(child => child.name), ['C']);
  assert.equal(second.totalChildren, 1);
  const third = await listRegisteredDirectoryChildren({
    source: fixture.registeredRoot, relativePath: 'B/C', limit: 10, registeredSources: [fixture.registeredRoot, deep], signal: fixture.signal,
  });
  assert.equal(third.children[0].relativePath, 'B/C/deep.json');
  assert.ok(third.children[0].browseId.startsWith('vtd1.'));
  assert.equal(third.children[0].registeredSourceId, deep.id);
  assert.ok(third.children[0].resourceId, 'each file retains a stable identity within the registered directory scope');

  const allPages = [];
  let cursor: string | null = null;
  do {
    const page = await listRegisteredDirectoryChildren({ source: fixture.registeredRoot, relativePath: '', cursor, limit: 1, registeredSources: [], signal: fixture.signal });
    assert.equal(page.totalChildren, 3);
    allPages.push(...page.children);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(allPages.map(child => child.name), ['B', 'a-first.json', 'z-last.json']);
  assert.equal(new Set(allPages.map(child => child.relativePath)).size, 3);
  assert.equal(allPages[1].resourceId, `vts1.${Buffer.from(JSON.stringify(['root', 'a-first.json'])).toString('base64url')}`);
});

test('directory browsing rejects traversal and reparse points outside the catalog root', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-directory-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(fixture.root, 'nested'));

  for (const relativePath of ['../outside', 'nested/../../outside', 'C:/outside', '/outside', 'nested//child']) {
    await assert.rejects(
      listRegisteredDirectoryChildren({ source: fixture.registeredRoot, relativePath, registeredSources: [], signal: fixture.signal }),
      { status: 'OUTSIDE_REGISTERED_SCOPE' },
    );
  }

  await symlink(outside, path.join(fixture.root, 'outside-link'), 'junction');
  await assert.rejects(
    listRegisteredDirectoryChildren({ source: fixture.registeredRoot, relativePath: 'outside-link', registeredSources: [], signal: fixture.signal }),
    { status: 'OUTSIDE_REGISTERED_SCOPE' },
  );
});

test('directories with more than 100 entries continue through stable pages without omissions', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await Promise.all(Array.from({ length: 205 }, (_, index) => writeFile(path.join(fixture.root, `entry-${String(index).padStart(3, '0')}.json`), '{}')));
  const seen: string[] = [];
  const counts: number[] = [];
  let cursor: string | null = null;
  do {
    const page = await listRegisteredDirectoryChildren({ source: fixture.registeredRoot, cursor, registeredSources: [], signal: fixture.signal });
    assert.equal(page.totalChildren, 205);
    seen.push(...page.children.map(child => child.relativePath));
    counts.push(page.children.length);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(counts, [100, 100, 5]);
  assert.equal(new Set(seen).size, 205);
});

test('same-named directories at different relative paths stay isolated', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await mkdir(path.join(fixture.root, 'B', 'C'), { recursive: true });
  await mkdir(path.join(fixture.root, 'E', 'C'), { recursive: true });
  await writeFile(path.join(fixture.root, 'B', 'C', 'left.json'), '{}');
  await writeFile(path.join(fixture.root, 'E', 'C', 'right.json'), '{}');

  const left = await listRegisteredDirectoryChildren({ source: fixture.registeredRoot, relativePath: 'B/C', registeredSources: [], signal: fixture.signal });
  const right = await listRegisteredDirectoryChildren({ source: fixture.registeredRoot, relativePath: 'E/C', registeredSources: [], signal: fixture.signal });
  assert.deepEqual(left.children.map(child => child.name), ['left.json']);
  assert.deepEqual(right.children.map(child => child.name), ['right.json']);
  assert.notEqual(left.children[0].browseId, right.children[0].browseId);
});

test('directory paging returns empty pages cleanly and rejects invalid cursors and limits', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const empty = await listRegisteredDirectoryChildren({ source: fixture.registeredRoot, registeredSources: [], signal: fixture.signal });
  assert.deepEqual(empty, { status: 'OK', children: [], totalChildren: 0, nextCursor: null });
  for (const input of [{ limit: 0 }, { limit: 501 }, { cursor: 'invalid' }]) {
    await assert.rejects(listRegisteredDirectoryChildren({ ...input, source: fixture.registeredRoot, registeredSources: [], signal: fixture.signal }));
  }
});

test('directory totals and empty states count the same category-visible rows as pagination', async t => {
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixture.registeredRoot.category = '工程资料';
  const otherCategory = { ...source('cross-category', 'model-a', path.join(fixture.root, 'script.py'), 'file'), category: '代码与脚本' };
  await writeFile(otherCategory.absolutePath, '');
  const input = { source: fixture.registeredRoot, limit: 1, registeredSources: [otherCategory], signal: fixture.signal };
  const empty = await listRegisteredDirectoryChildren(input);
  assert.deepEqual(empty, { status: 'OK', children: [], totalChildren: 0, nextCursor: null });

  const registeredHere = { ...source('same-category', 'model-a', otherCategory.absolutePath, 'file'), category: '工程资料' };
  await mkdir(path.join(fixture.root, 'subdirectory'));
  const page1 = await listRegisteredDirectoryChildren({ ...input, registeredSources: [otherCategory, registeredHere] });
  assert.deepEqual(page1.children.map(child => child.name), ['subdirectory']);
  assert.equal(page1.totalChildren, 2);
  assert.ok(page1.nextCursor);

  const page2 = await listRegisteredDirectoryChildren({ ...input, registeredSources: [otherCategory, registeredHere], cursor: page1.nextCursor });
  assert.deepEqual(page2.children.map(child => child.registeredSourceId), [registeredHere.id]);
  assert.equal(page2.totalChildren, 2);
  assert.equal(page2.nextCursor, null);
});

test('recording database hides runtime files before counting and preserves the SQLite file', async t => {
  const { experimentDataSource, recordingDirectory } = await import('../packages/vtsuite-library/src/catalog/recording-directory.js');
  const fixture = await createFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const managed = { ...fixture.registeredRoot, category: '试验数据', absolutePath: path.join(fixture.root, '数据') };
  await mkdir(managed.absolutePath);
  assert.equal(experimentDataSource([{ ...managed, absolutePath: fixture.root }, managed], fixture.root), managed);
  const database = await recordingDirectory(managed, fixture.signal, true);
  assert.equal(path.relative(path.join(managed.absolutePath, 'database'), database), '');
  for (const file of ['demo.sqlite', 'demo.sqlite-wal', 'demo.sqlite-shm', 'demo.sqlite.writer.lock', '.writer.lock', 'notes.lock'])
    await writeFile(path.join(database, file), '');
  await mkdir(path.join(database, '.observations-v2'));
  const page = await listRegisteredDirectoryChildren({ source: { ...managed, absolutePath: database }, registeredSources: [], signal: fixture.signal });
  assert.equal(page.totalChildren, 2);
  assert.deepEqual(page.children.map(child => child.name).sort(), ['demo.sqlite', 'notes.lock']);
});

test('new and legacy recordings share one paginated database group with real file identities', async t => {
  const { root, signal, registeredRoot } = await createFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = path.join(root, '数据');
  await mkdir(data);
  const input = { source: { ...registeredRoot, category: '试验数据', absolutePath: data }, registeredSources: [], modelRoot: root, signal };
  for (const file of ['session.sqlite', 'session.protocol.json', 'session.sqlite-wal', 'notes.txt'])
    await writeFile(path.join(data, file), '');
  const legacy = await listRegisteredDirectoryChildren(input);
  assert.deepEqual(legacy.children.map(item => item.name), ['数据库', 'notes.txt']);
  assert.equal(legacy.children[0].recordings, true);
  assert.equal((await listRegisteredDirectoryChildren({ ...input, recordings: true })).totalChildren, 2);
  await mkdir(path.join(data, 'database'));
  for (const file of ['session.sqlite', 'session.protocol.json', 'session.sqlite-shm'])
    await writeFile(path.join(data, 'database', file), '');
  const mixed = await listRegisteredDirectoryChildren(input);
  assert.equal(mixed.totalChildren, 2);
  const files = [];
  let cursor: string | null = null;
  do {
    const result = await listRegisteredDirectoryChildren({ ...input, recordings: true, cursor, limit: 1 });
    assert.equal(result.totalChildren, 4);
    files.push(...result.children);
    cursor = result.nextCursor;
  } while (cursor);
  assert.deepEqual(files.map(file => file.relativePath).sort(),
    ['database/session.protocol.json', 'database/session.sqlite', 'session.protocol.json', 'session.sqlite']);
  assert.equal(new Set(files.map(file => file.resourceId)).size, 4);
});

test('managed command folder avoids duplicating the registered BIN day groups', async t => {
  const { root, signal, registeredRoot } = await createFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, '指令');
  await mkdir(folder);
  await mkdir(path.join(folder, '细则'));
  await writeFile(path.join(folder, 'registered.bin'), '');
  await writeFile(path.join(folder, 'external.bin'), '');
  const managed: Source = { ...registeredRoot, category: '协议与配置', resourceKind: 'command_library', absolutePath: folder };
  const entry: Source = { ...source('bin', managed.modelId, path.join(folder, 'registered.bin'), 'file'), category: '指令', resourceKind: 'command_library' };
  const page = await listRegisteredDirectoryChildren({ source: managed, modelRoot: root, registeredSources: [entry], signal });
  assert.deepEqual(page.children.map(child => child.name), ['细则', 'external.bin']);
});
