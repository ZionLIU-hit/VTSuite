import assert from 'node:assert/strict';
import test from 'node:test';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

test('remount reuses a resolved page and a multi-page index, refresh or model change evicts both', async t => {
  let id = 'A', notify = () => {}, revision = 1;
  const library = { getSnapshot: () => ({ selectedId: id }), refresh: async () => {},
    subscribe: (fn: () => void) => { notify = fn; return () => {}; } };
  let reads = 0;
  const c = new TelecommandController(library as any, async (op, args) => {
    if (op === 'synchronize') return { status: 'OK', revision, sourceRevision: 'sources' };
    assert.equal(args.method, 'tc.bin.list');
    reads++;
    const start = Number(args.folderOffset ?? 0);
    return { status: 'OK', total: 3200, openedTotal: 3200,
      items: [{ resourceId: id + '-' + revision, metadata: {}, size: 1 }],
      folders: Array.from({length: Math.min(200, 410 - start)}, (_, i) => ({path: 'f' + (i+start), count: 1})),
      folderNextOffset: start < 400 ? start + 200 : null };
  });
  t.after(() => c.dispose());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const load = async () => {
    const state = c.getSnapshot();
    const page = await c.catalogPage(state.modelId);
    await c.ensureCatalogIndex(state.modelId, state.catalogRevision, page);
  };
  await Promise.all([c.synchronizeResources(), load(), load()]);
  assert.equal(reads, 3);
  assert.equal(c.getSnapshot().catalogIndex?.folders.length, 410);
  const summary = c.getSnapshot().catalogIndex;
  for (let i=0; i<5; i++) {
    now += 9000;
    assert.equal(c.catalogSnapshot(id)?.fresh, true);
    await Promise.all([load(), c.synchronizeResources()]);
  }
  assert.equal(reads, 3);
  assert.equal(c.getSnapshot().catalogIndex, summary);
  assert.equal(c.catalogSnapshot(id, 'other'), undefined);
  now += 20_000;
  assert.equal(c.catalogSnapshot(id)?.fresh, false);
  const updating = load();
  assert.equal(c.catalogSnapshot(id)?.fresh, false);
  await Promise.all([updating, load()]);
  assert.equal(reads, 6);
  c.catalogChanged();
  assert.equal(c.catalogSnapshot(id), undefined);
  await load();
  assert.equal(reads, 9);
  revision++;
  await c.synchronizeResources();
  await load();
  assert.equal(reads, 12);
  assert.equal(c.catalogSnapshot(id)?.data.items[0].resourceId, 'A-2');
  id = 'B'; notify();
  assert.equal(c.catalogSnapshot(id), undefined);
  await load();
  assert.equal(reads, 15);
  id = 'A'; notify();
  assert.equal(c.catalogSnapshot(id), undefined);
  await load();
  assert.equal(reads, 18);
});

test('a stale summary completion cannot overwrite the index after editing the catalog', async t => {
  const library = { getSnapshot: () => ({ selectedId: 'A' }), subscribe: () => () => {} };
  let finish!: () => void;
  const c = new TelecommandController(library as any, async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return {status: 'OK', folders: [{path:'stale',count:2}]};
  });
  t.after(() => c.dispose());
  const first = c.ensureCatalogIndex('A', 0, {status:'OK', openedTotal:2, folderNextOffset:1});
  c.catalogChanged();
  await c.ensureCatalogIndex('A', 1, {status:'OK', openedTotal:2, folders:[{path:'current',count:2}]});
  finish(); await first;
  assert.equal(c.getSnapshot().catalogIndex?.folders[0].path,'current');
});
