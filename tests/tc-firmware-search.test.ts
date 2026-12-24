import test from 'node:test';
import assert from 'node:assert/strict';
import { createFirmwareSearch } from '../packages/vtsuite-telecommand-ui/src/firmware-search.js';
import type { TcResult } from '../packages/vtsuite-telecommand-ui/src/remote.js';

function fixture(cached?: { query: string; nextOffset?: number }) {
  const state = { modelId: 'm', firmwareId: 'fw', firmwareInfo: { status: 'OK', version: 'v1' }, firmwareParseRevision: 1 };
  const requests: { args: Record<string, unknown>; signal?: AbortSignal; finish: (patch?: Record<string, unknown>) => void }[] = [];
  const pages: { query: string; offset: number }[] = [];
  const updates: (boolean | string)[] = [];
  const search = createFirmwareSearch({
    getSnapshot: () => state,
    api(method, args = {}, model, signal) {
      assert.equal(method, 'tc.symbol.search');
      assert.equal(model, 'm');
      return new Promise<TcResult>(resolve => requests.push({ args, signal,
        finish: patch => resolve({ status: 'OK', firmwareResourceId: 'fw', firmwareVersion: 'v1',
          symbols: [{ qualified_name: '导航[0].位置.高度' }], offset: args.offset, total: 2, ...patch }),
      }));
    },
  }, state, cached, {
    clear: () => { pages.length = 0; },
    page: ({ query, offset }) => pages.push({ query, offset }),
    status: (loading, error) => updates.push(error ?? loading),
  });
  return { search, requests, pages, updates, state };
}

test('firmware search waits 350 ms after typing or IME commit, preserving nested member paths', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { search, requests, pages, updates } = fixture();
  search.edit('导航');
  t.mock.timers.tick(340);
  search.edit('导航[0].位置.gao', true);
  await search.submit();
  t.mock.timers.tick(500);
  const query = '导航[0].位置.高度';
  search.edit(query, true);
  search.edit(query);
  search.edit(query + ' ');
  t.mock.timers.tick(349);
  assert.equal(requests.length, 0);
  assert.deepEqual(updates, [true]);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].args, { firmwareResourceId: 'fw', firmwareVersion: 'v1', query, offset: 0, limit: 100 });
  requests[0].finish();
  await Promise.resolve();
  assert.deepEqual(pages, [{ query, offset: 0 }]);
  assert.deepEqual(updates, [true, false]);
});

test('Enter and paging submit immediately, respect short pages, and retry failed pages without losing results', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { search, requests, pages, updates } = fixture();
  search.edit('nav');
  const first = search.submit();
  await search.submit();
  t.mock.timers.tick(400);
  assert.equal(requests.length, 1);
  requests[0].finish({ nextOffset: 1 });
  await first;
  await search.submit();
  const invalid = search.submit(1);
  assert.equal(requests[1].args.offset, 1);
  requests[1].finish({ nextOffset: 1 });
  await invalid;
  assert.match(String(updates.at(-1)), /分页/);
  assert.deepEqual(pages, [{ query: 'nav', offset: 0 }]);
  const retry = search.submit(1);
  requests[2].finish({ nextOffset: null });
  await retry;
  await search.submit(1);
  assert.equal(requests.length, 3);
  assert.deepEqual(pages, [{ query: 'nav', offset: 0 }, { query: 'nav', offset: 1 }]);
  search.edit('');
  assert.deepEqual(pages, []);
});

test('changing or clearing the query and leaving the editor cancel work even if the service returns late', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { search, requests, pages } = fixture({ query: 'cached', nextOffset: 23 });
  const stale = search.submit(23);
  search.edit('new');
  assert.equal(requests[0].signal?.aborted, true);
  await search.submit(23);
  t.mock.timers.tick(350);
  requests[1].finish();
  requests[0].finish();
  await stale;
  assert.deepEqual(pages, [{ query: 'new', offset: 0 }]);
  search.edit('clear');
  const clear = search.submit();
  search.edit('');
  assert.equal(requests[2].signal?.aborted, true);
  requests[2].finish();
  await clear;
  search.edit('leave');
  search.cancel();
  t.mock.timers.tick(400);
  assert.equal(requests.length, 3);
  assert.deepEqual(pages, []);
});

test('firmware, model and parse revision changes invalidate a late response', async () => {
  for (const change of [{ modelId: 'other' }, { firmwareId: 'other' }, { firmwareInfo: { version: 'v2' } }, { firmwareParseRevision: 2 }]) {
    const { search, requests, pages, state } = fixture();
    search.edit('nav');
    const pending = search.submit();
    Object.assign(state, change);
    requests[0].finish();
    await pending;
    assert.deepEqual(pages, []);
  }
  const { search, requests, pages, updates } = fixture();
  search.edit('nav');
  const pending = search.submit();
  requests[0].finish({ firmwareVersion: 'other' });
  await pending;
  assert.deepEqual(pages, []);
  assert.match(String(updates.at(-1)), /固件/);
});
