import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historyRawText } from '../packages/vtsuite-history/src/history-raw.js';
import { formatChangeCellValue } from '../packages/vtsuite-history/src/history-figures.js';

test('history raw display uses logical hex before decimal, preserves zero and does not substitute engineering', () => {
  const cell = { raw: '42', rawHex: '002A', engineering: '42', display: '正常' };
  assert.equal(historyRawText(cell), '002A');
  assert.equal(formatChangeCellValue(cell, 'both'), '002A / 正常');
  assert.equal(historyRawText({ rawHex: ' ', raw_hex: '224' }, { bitWidth: 12 }), '0224');
  assert.equal(historyRawText({ rawHex: '', raw: 0 }, { type: 0 }), '00');
  assert.equal(historyRawText({ rawHex: '', raw: '', raw_value: '1' }, { bitWidth: 1 }), '1');
  assert.equal(historyRawText({ raw: '-2' }, { type: 3 }), 'FFFE');
  assert.equal(historyRawText({ raw: '18446744073709551614' }, { type: 6 }), 'FFFFFFFFFFFFFFFE');
  assert.equal(historyRawText({ raw: '18446744073709551614' }), '18446744073709551614');
  assert.equal(formatChangeCellValue({ rawHex: '', raw: '', engineering: '43', value: '43' }, 'raw'), '');
  assert.equal(historyRawText(undefined), '');
});

test('empty native rawHex cannot hide floating point or array samples', () => {
  assert.equal(historyRawText({ rawHex: '', raw: '1.5' }, { type: 8 }), '3FC00000');
  assert.equal(historyRawText({ rawHex: ' ', raw: '-2' }, { type: 9 }), 'C000000000000000');
  assert.equal(historyRawText({ raw_hex: '', raw_value: '[1.5,-2]' }, { type: 12 }), '3FC00000, C0000000');
  assert.equal(historyRawText({ raw: '[-1,0,42]' }, { type: 15 }), 'FF, 00, 2A');
  assert.equal(historyRawText({ raw: 'nan' }, { type: 8 }), 'nan');
  assert.equal(formatChangeCellValue({ rawHex: '', raw: '1.5', engineering: '120' }, 'both',
    { id: 'x', name: 'x', type: 8 }), '3FC00000 / 120');
});
