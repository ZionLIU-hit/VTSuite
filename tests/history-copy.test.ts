import assert from 'node:assert/strict';
import test from 'node:test';
import { rectangleSelection, selectionToTsv, updateClipboardSelection } from '../packages/vtsuite-history/src/history-copy.js';

test('result copy uses the selected rectangle, leaves unselected holes blank, and keeps raw/decoded columns distinct', () => {
  const text = selectionToTsv({
    headers: ['时间', '高度 / 原码', '高度 / 解码值', '温度 / 原码', '温度 / 解码值'],
    rows: [
      ['2032-06-15 12:34:56.123456789', 'A\tB', '10.5', '01', '20'],
      ['2032-06-15 12:34:56.987654321', '', null, '02', '21'],
    ],
    selection: [{ row: 0, column: 1 }, { row: 0, column: 2 }, { row: 1, column: 2 }],
    includeHeaders: true,
    fieldFormat: 'replace',
  });

  assert.equal(text, '高度 / 原码\t高度 / 解码值\nA B\t10.5\n\t');
});

test('an empty result selection does not copy the current page or internal row metadata', () => {
  assert.equal(selectionToTsv({
    headers: ['时间', '遥测 / 原码'],
    rows: [['2032-06-15 12:34:56.123456789', '5']],
    selection: [],
  }), undefined);
});

test('viewport copy keeps selected visual columns, two header rows, nanoseconds, and blank values', () => {
  const text = selectionToTsv({
    headerRows: [
      ['时间', '姿态', '姿态', '温度', '温度'],
      ['', '原码', '解码', '原码', '解码'],
    ],
    rows: [
      ['2032-06-15 12:34:56.000000001', '01', '2.0', '', null],
      ['2032-06-15 12:34:56.000000002', '02', '3.0', 'x', '4.0'],
    ],
    selection: [{ row: 0, column: 1 }, { row: 1, column: 1 }, { row: 1, column: 4 }],
    includeHeaders: true,
    rowSelection: 'selected',
    columnSelection: 'selected',
    fieldFormat: 'quote',
    lineEnding: '\r\n',
  });

  assert.equal(text, '姿态\t温度\r\n原码\t解码\r\n01\t\r\n02\t4.0');
  assert.doesNotMatch(text, /session|sequence|frame|source/i);
});

test('viewport whole-row copy adds all visible columns and quotes clipboard control characters', () => {
  const text = selectionToTsv({
    headerRows: [['时间', '遥测'], ['', '解码']],
    rows: [['time-ns-000000001', 'tab\tvalue'], ['time-ns-000000002', 'quote " and\nline']],
    selection: [{ row: 1, column: 1 }],
    includeHeaders: true,
    entireRows: true,
    rowSelection: 'selected',
    fieldFormat: 'quote',
    lineEnding: '\r\n',
  });

  assert.equal(text, '时间\t遥测\r\n\t解码\r\ntime-ns-000000002\t"quote "" and\nline"');
});

test('cell selection supports plain click, control toggle, shift rectangle, and current-cell selection', () => {
  const first = { row: 1, column: 1 };
  const other = { row: 1, column: 3 };
  const extended = { row: 2, column: 2 };
  const clicked = updateClipboardSelection([], undefined, first);
  assert.deepEqual(clicked.selection, [first]);
  const toggled = updateClipboardSelection(clicked.selection, clicked.anchor, other, { toggle: true });
  assert.deepEqual(toggled.selection, [first, other]);
  const shifted = updateClipboardSelection(clicked.selection, clicked.anchor, extended, { extend: true });
  assert.deepEqual(shifted.selection, rectangleSelection(first, extended));
  const addedRange = updateClipboardSelection(clicked.selection, clicked.anchor, extended, { extend: true, toggle: true });
  assert.deepEqual(addedRange.selection, [first, ...rectangleSelection(first, extended).slice(1)]);
});
