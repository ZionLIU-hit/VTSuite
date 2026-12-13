import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatDuration, formatRelativeTime, formatSeconds, parseSeconds } from '../packages/vtsuite-testing-ui/src/duration.js';
import { SecondsField, PresetSecondsField } from '../packages/vtsuite-testing-ui/src/seconds-field.js';
import { reasonText } from '../packages/vtsuite-testing-ui/src/components.js';

test('seconds round trip integer milliseconds without rounding valid decimals', () => {
  for (const value of [0, 1, 9, 10, 125, 999, 1000, 1001, 9999, 10000, 15000, 60001, 2147483647]) {
    assert.equal(parseSeconds(formatSeconds(value)), value);
  }
  assert.equal(formatDuration(15000), '15 s');
  assert.equal(formatDuration('1501'), '1.501 s');
  assert.equal(formatDuration(''), '—');
  assert.equal(formatDuration(null), '—');
  assert.equal(parseSeconds('.075'), 75);
  assert.equal(parseSeconds('+5.1'), 5100);
  assert.equal(parseSeconds('0', 1), undefined);
  assert.equal(parseSeconds('0.001', 1), 1);
  for (const text of ['', ' ', '-', '.', '-.1', '1.0004', '1e3', 'NaN', 'Infinity', '3..4', '99999999999999999'])
    assert.equal(parseSeconds(text), undefined, text);
});

test('time limits display seconds but T0 and F0 presets remain signed seconds', () => {
  const duration = renderToStaticMarkup(React.createElement(SecondsField, {
    label: '结果判读时限', minimumMs: 0, value: 10000, onChange() {},
  }));
  assert.match(duration, /结果判读时限（s）/);
  assert.match(duration, /value="10"/);
  const preset = renderToStaticMarkup(React.createElement(PresetSecondsField, {
    label: 'T0 预置偏移', value: -1.001, onChange() {},
  }));
  assert.match(preset, /value="-1\.001"/);
  assert.equal(parseSeconds('-1.001', -604800000), -1001);
  assert.equal(formatRelativeTime(-1001), '−1.001 s');
  assert.equal(formatRelativeTime(15000), '+15 s');
  assert.equal(formatRelativeTime(0), '+0 s');
});

test('waiting and stale evidence display durations in seconds', () => {
  assert.equal(reasonText({ reason: 'WAITING_STABILITY', elapsedMs: 123, requiredMs: 2000 }), '持续满足 0.123 s / 2 s');
  assert.equal(reasonText({ reason: 'WAITING_DELAY', remainingMs: 1001 }), '等待延时，剩余 1.001 s');
  assert.equal(reasonText({ reason: 'STALE', max_age_ms: 500 }), '数据过期（上限 0.5 s）');
});
