import assert from 'node:assert/strict';
import test from 'node:test';
import { historyReading, historyEnum, historyTelemetryId } from '../packages/vtsuite-history/src/history-readings.js';

test('history labels preserve the state for viewport, exact sample and raw/engineering modes', () => {
  const point = { raw: '0', engineering: '7', display: '未加电' };
  for (const mode of ['raw', 'engineering', 'both'] as const) {
    assert.equal(historyReading(point, mode), '0（未加电）');
    assert.equal(historyReading({ raw: 0, engineering: 7, enumText: historyEnum(point) }, mode), '0（未加电）');
    assert.equal(historyReading({ raw: '', engineering: '1', enumText: '正常' }, mode), '1（正常）');
    assert.equal(historyReading({ raw: '9223372036854775807', enumText: '极限' }, mode), '9223372036854775807（极限）');
  }
});

test('a numeric display fallback is not an enumeration and labels retain the telemetry number', () => {
  const point = { raw: '11', engineering: '2.75', display: '2.75' };
  assert.equal(historyReading(point, 'engineering'), '2.75');
  assert.equal(historyReading(point, 'raw'), '11');
  assert.equal(historyTelemetryId('TM12', 'other', 'column'), 'TM12');
  assert.equal(historyTelemetryId('', 'TM13', 'column'), 'TM13');
  assert.equal(historyTelemetryId(undefined, undefined, 'TM14'), 'TM14');
});
