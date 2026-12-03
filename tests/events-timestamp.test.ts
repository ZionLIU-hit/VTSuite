import assert from 'node:assert/strict';
import test from 'node:test';
import { formatEventTimestamp } from '../packages/vtsuite-events/src/presentation.js';

test('event timestamp display keeps the date and local 24-hour time through a timezone day boundary', () => {
  assert.deepEqual(formatEventTimestamp('2026-12-31T16:30:45Z', 'Asia/Shanghai'), {
    date: '2027-01-01',
    time: '00:30:45',
    timeZone: 'Asia/Shanghai',
    tooltip: '2026-12-31T16:30:45.000Z · Asia/Shanghai (GMT+8)',
  });
});

test('invalid event timestamps are reported as unavailable instead of receiving a current date', () => {
  assert.equal(formatEventTimestamp('not-a-time', 'Asia/Shanghai'), null);
});
