import test from 'node:test';
import assert from 'node:assert/strict';
import { eventGroups, mergeEventPage, presentEvent, sendEventRow } from '../packages/vtsuite-events/src/presentation.js';
import { groupRunSends } from '../packages/vtsuite-events/src/run-sends.js';
import type { VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';

function event(seq: number, patch: Partial<VTSuiteEvent> = {}): VTSuiteEvent {
  return { seq, eventId: String(seq), modelId: 'M', source: 'ui', timestampUtc: '2026-12-18T10:00:00.000Z',
    type: 'tc.send.udpWritten', requestId: 'req-' + seq, severity: 'info', status: 'LOCAL_UDP_WRITTEN',
    summary: '本机已写入', runId: 'run-1', ...patch };
}

test('run folding follows the newest send, keeps manual sends and correlated alarms flat, and isolates models', () => {
  const groups = eventGroups([
    event(1), event(2, { modelId: 'other' }), event(3, { runId: 'run-2' }),
    event(4, { runId: undefined }), event(5, { type: 'test.run.abnormal' }),
    event(6, { runId: undefined, details: { runId: 'run-1' } }),
  ]);
  for (const category of ['business', 'all', 'send']) {
    const { rows, runs } = groupRunSends(groups, category);
    assert.equal(runs.size, 3);
    assert.deepEqual(rows.map(row => 'groups' in row ? row.groups.map(g => g.latest.seq) : row.latest.seq),
      [[6, 1], 5, 4, [3], [2]]);
  }
  assert.equal(groupRunSends(groups, 'alert').rows, groups);
  assert.equal(groupRunSends(groups, 'diagnostic').rows, groups);
});

test('backfill joins request phases before counting sends and warning states', () => {
  const first = event(1, { requestId: 'a', status: 'LOCAL_SENDING' });
  const last = event(3, { requestId: 'a', runId: undefined, type: 'tc.send.uncertain', status: 'STATE_UNCERTAIN' });
  const page = mergeEventPage([last], [first, event(2), last], 0);
  for (const category of ['business', 'send']) {
    const batch = [...groupRunSends(eventGroups(page), category).runs.values()][0];
    assert.equal(batch.flagged, 1);
    assert.deepEqual(batch.groups.map(group => group.phases.map(phase => phase.seq)), [[3, 1], [2]]);
  }
  const afterClear = mergeEventPage(page, [event(4, { severity: 'warning' })], 3);
  assert.deepEqual(afterClear.map(item => item.seq), [4]);
  assert.equal(groupRunSends(eventGroups(afterClear), 'send').runs.size, 1);
});

test('display codes respect native and legacy VTC flags without changing archived command identity', () => {
  const commandId = 'SW_AA000000ABCDEF12';
  for (const marker of [{ vtcNode: true }, { vtcControl: { terminal: 4 } }]) {
    const archived = event(1, { details: { commandId, commandName: '转定向', ...marker } });
    const row = sendEventRow(archived);
    assert.equal(row.name, '转定向');
    assert.equal(row.code, 'ZLQ_ABCDEF12');
    assert.equal(presentEvent(archived).name, row.name);
    assert.equal(archived.details?.commandId, commandId);
    const recovery = event(2, { requestId: archived.requestId, details: {} });
    assert.equal(sendEventRow(eventGroups([archived, recovery])[0].latest).code, row.code);
  }
  assert.equal(sendEventRow(event(1, { details: { commandId } })).code, commandId);
  assert.equal(sendEventRow(event(1, { details: { commandId: 'BZ2001', vtcNode: true } })).code, 'BZ2001');
  assert.equal(sendEventRow(event(1, { stepId: 'internal', details: { commandName: '示例' } })).code, '—');
});
