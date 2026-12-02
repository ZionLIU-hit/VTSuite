import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiveValueCache, currentValueHint, valueContextKey } from '../packages/vtsuite-telemetry-ui/src/live-value-cache.js';

const identity = { sourceId: 'source-a', packetId: 'packet-a', telemetryId: 'TM001' };
const value = (updateSequence: string, extra: Record<string, unknown> = {}) => ({
  identity, updateSequence, quality: 'VALID', hasData: true, streamEpoch: 'stream-a', rawValue: '42', ...extra,
});

test('current-value cache is bounded, LRU ordered, and keeps the newest sample per protocol version', () => {
  const cache = new LiveValueCache(2);
  assert.equal(cache.use({ resourceId: 'set-a', protocolVersion: 'v1' }), true);
  assert.equal(cache.use({ resourceId: 'set-a', protocolVersion: 'v1' }), false);
  assert.equal(valueContextKey({ resourceId: 'set-a', protocolVersion: 'v1' }),
    valueContextKey({ resourceId: 'set-a', protocolVersion: 'v1' }));

  assert.equal(cache.set('a', value('2')).changed, true);
  assert.equal(cache.set('a', value('1')).changed, false);
  assert.equal(cache.peek('a')?.rawValue, '42');
  assert.equal(cache.set('a', value('2')).changed, false);
  assert.equal(cache.set('a', value('2', { quality: 'EXPIRED' })).changed, true);
  cache.set('b', value('1'));
  cache.get('a');
  assert.deepEqual(cache.set('c', value('1')), { changed: true, evicted: 'b' });
  assert.equal(cache.size, 2);
  assert.equal(cache.peek('b'), undefined);
  assert.equal(currentValueHint(identity, cache.peek('a'))?.streamEpoch, 'stream-a');

  assert.equal(cache.use({ resourceId: 'set-a', protocolVersion: 'v2' }), true);
  assert.equal(cache.size, 0, 'protocol version changes discard stale snapshots');
  cache.set('one', value('3'));
  cache.clear();
  assert.equal(cache.size, 0);
});

test('cache refuses an older concurrent response after a newer sample arrived', () => {
  const cache = new LiveValueCache();
  cache.use({ resourceId: 'set-a', protocolVersion: 'v1' });
  cache.set('field', value('10', { rawValue: '10' }));
  assert.equal(cache.set('field', value('9', { rawValue: '9' })).changed, false);
  assert.equal(cache.peek('field')?.rawValue, '10');
  assert.equal(cache.set('field', value('1', { streamEpoch: 'stream-b', rawValue: '1' })).changed, true,
    'a restarted sample stream may reset updateSequence');
  assert.equal(cache.peek('field')?.rawValue, '1');
});
