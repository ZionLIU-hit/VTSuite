import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { organizeProjectRecordings } from '../packages/vtsuite-library/src/catalog/recording-directory.js';

async function fixture(t: import('node:test').TestContext) {
  const project = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-layout-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const root = path.join(project, '数据');
  const database = path.join(root, 'database');
  const typed = '.observations-v2';
  await mkdir(path.join(root, typed), { recursive: true });
  const organize = () => organizeProjectRecordings(project, new AbortController().signal);
  return { project, root, database, typed, organize };
}

test('organization moves a closed session with persistent WAL, protocol and typed data intact', async t => {
  const { project, root, database, typed, organize } = await fixture(t);
  const session = randomUUID();
  const raw = session + '.sqlite';
  const snapshot = session + '.protocol.json';
  await writeFile(path.join(root, snapshot), '{}');
  // Capture a quiescent WAL database in a disposable fixture, including data
  // which has not yet been checkpointed back to the main SQLite file.
  const scratch = path.join(project, 'scratch.sqlite');
  const source = new DatabaseSync(scratch);
  try {
    source.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE session(id);');
    source.prepare('INSERT INTO session VALUES (?)').run(session);
    for (const folder of ['', typed]) {
      for (const suffix of ['', '-wal', '-shm'])
        await copyFile(scratch + suffix, path.join(root, folder, raw + suffix));
    }
  } finally { source.close(); }
  assert.deepEqual(await organize(), { moved: [raw], skipped: [] });
  assert.deepEqual(await readdir(root), ['database']);
  assert.equal(await readFile(path.join(database, snapshot), 'utf8'), '{}');
  for (const folder of ['', typed]) {
    const check = new DatabaseSync(path.join(database, folder, raw), { readOnly: true });
    try { assert.equal(check.prepare('SELECT id FROM session').get()?.id, session); }
    finally { check.close(); }
  }
  assert.deepEqual(await organize(), { moved: [], skipped: [] });
});

test('active, incomplete and conflicting sessions stay in place alongside unrelated resources', async t => {
  const { root, database, typed, organize } = await fixture(t);
  await mkdir(path.join(database, typed), { recursive: true });
  const [ready, locked, typedLocked, conflict, incomplete, journal] = Array.from({ length: 6 }, () => randomUUID());
  const names = [ready, locked, typedLocked, conflict, incomplete, journal];
  for (const id of names) {
    if (id !== incomplete) await writeFile(path.join(root, id + '.protocol.json'), '{}');
    for (const folder of ['', typed]) await writeFile(path.join(root, folder, id + '.sqlite'), id);
  }
  await writeFile(path.join(root, 'unrelated.sqlite'), 'ignore');
  await writeFile(path.join(root, locked + '.sqlite.writer.lock'), 'pid');
  await writeFile(path.join(root, typed, typedLocked + '.sqlite.writer.lock'), 'pid');
  await writeFile(path.join(root, journal + '.sqlite-journal'), 'pending');
  await writeFile(path.join(database, typed, conflict + '.sqlite-wal'), 'do not overwrite');
  const result = await organize();
  assert.deepEqual(result.moved, [ready + '.sqlite']);
  assert.deepEqual(result.skipped.sort(), names.slice(1).map(id => id + '.sqlite').sort());
  for (const id of names.slice(1)) for (const folder of ['', typed])
    assert.equal(await readFile(path.join(root, folder, id + '.sqlite'), 'utf8'), id);
  assert.equal(await readFile(path.join(database, typed, conflict + '.sqlite-wal'), 'utf8'), 'do not overwrite');
  assert.equal(await readFile(path.join(root, 'unrelated.sqlite'), 'utf8'), 'ignore');
});

test('a failed catalog commit can return complete sessions to the original folder', async t => {
  const { project, root, database, typed } = await fixture(t);
  const session = randomUUID();
  const raw = session + '.sqlite';
  const snapshot = session + '.protocol.json';
  const members = [raw, snapshot, raw + '-wal', path.join(typed, raw)];
  for (const file of members) await writeFile(path.join(root, file), file);
  const rollback: (() => Promise<void>)[] = [];
  await organizeProjectRecordings(project, new AbortController().signal, undo => rollback.push(undo));
  assert.equal(rollback.length, 1);
  for (const file of members) assert.equal(await readFile(path.join(database, file), 'utf8'), file);
  await rollback[0]();
  for (const file of members) assert.equal(await readFile(path.join(root, file), 'utf8'), file);
});

test('Windows rolls back the previously staged raw file if a derived SQLite reader is still active',
  { skip: process.platform !== 'win32' }, async t => {
    const { root, database, typed, organize } = await fixture(t);
    const session = randomUUID();
    const raw = session + '.sqlite';
    const snapshot = session + '.protocol.json';
    await writeFile(path.join(root, raw), 'raw');
    await writeFile(path.join(root, snapshot), '{}');
    const opened = new DatabaseSync(path.join(root, typed, raw));
    try {
      opened.exec('CREATE TABLE derived(id)');
      assert.deepEqual(await organize(), { moved: [], skipped: [raw] });
      assert.equal(await readFile(path.join(root, raw), 'utf8'), 'raw');
      assert.equal(await readFile(path.join(root, snapshot), 'utf8'), '{}');
      assert.deepEqual(await readdir(database), [typed]);
    } finally { opened.close(); }
    assert.deepEqual(await organize(), { moved: [raw], skipped: [] });
  });
