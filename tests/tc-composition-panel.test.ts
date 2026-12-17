import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompositionProps, CompositionSlot } from '../packages/vtsuite-telecommand-ui/src/composition.js';
import { CompositionPanel } from '../packages/vtsuite-telecommand-ui/src/composition-panel.js';
import { createComposition, currentSlot, editComposition, fieldError } from '../packages/vtsuite-telecommand-ui/src/composition-editor.js';

const scene = (n: number): CompositionSlot => ({
  name: '测试场景 ' + n, kind: '参数', values: [String(n), ...Array(37).fill('1')],
});
const empty: CompositionSlot = { name: '预留', kind: '预留', values: [] };
const fields = Array.from({ length: 38 }, (_, i) => ({
  name: i ? '参数 ' + i : '场景编号', unit: '', remark: '', type: i < 7 ? 'sint32' : 'float64',
  options: i === 2 ? [{ label: '选项', value: '1' }] : [],
}));

test('working copies, independent single mode, joining and undo revisions preserve scene numbers and gaps', () => {
  const original = [empty, scene(7), scene(4), empty];
  const start = createComposition(original);
  assert.equal(start.position, 1);
  const next = editComposition(start, { type: 'copy' }, 6);
  const renamed = editComposition(next, { type: 'name', value: '副本' }, 6);
  const custom = editComposition(renamed, { type: 'value', index: 0, value: '9' }, 6);
  assert.equal(currentSlot(custom).name, '副本');
  assert.equal(currentSlot(next).values[0], '7');
  assert.deepEqual(start.items, original);
  const moved = editComposition(custom, { type: 'move', from: 2, to: 0 }, 6);
  assert.deepEqual(moved.items.map(s => s.values[0]), ['9', undefined, '7', '4', undefined]);
  const single = editComposition(moved, { type: 'mode', combo: false }, 6);
  const changed = editComposition(single, { type: 'value', index: 0, value: '5' }, 6);
  assert.deepEqual(changed.items, moved.items);
  const joined = editComposition(changed, { type: 'join' }, 6);
  assert.deepEqual(joined.items.map(s => s.values[0]), ['9', undefined, '7', '4', undefined, '5']);
  assert.equal(editComposition(joined, { type: 'copy' }, 6), joined);
  assert.deepEqual(editComposition(joined, { type: 'remove' }, 6).items, moved.items);
  assert.equal(original[1].values[0], '7');
});

test('single entry joins exactly once, BIN snapshot inserts as independent copy, reservation has no editable values', () => {
  const start = createComposition([scene(3)]);
  assert.equal(start.combo, false);
  const joined = editComposition(start, { type: 'join' }, 5);
  assert.equal(joined.items.length, 1);
  assert.equal(editComposition(joined, { type: 'remove' }, 5), joined);
  const bin: CompositionSlot = { ...scene(4), kind: 'BIN' };
  const copy = editComposition(joined, { type: 'insert', value: bin }, 5);
  assert.notEqual(currentSlot(copy).values, bin.values);
  const gap = editComposition(copy, { type: 'insert', value: empty }, 5);
  assert.equal(editComposition(gap, { type: 'name', value: '修改' }, 5), gap);
  assert.equal(editComposition(gap, { type: 'move', from: 2, to: 3 }, 5), gap);
});

test('field errors distinguish coordinate profiles, signed bounds, and finite decimal notation', () => {
  assert.ok(fieldError(fields[2], '0'));
  assert.equal(fieldError({ ...fields[2], options: [...fields[2].options, { value: '0', label: '不更新' }] }, '0'), '');
  for (const v of ['2147483648', '-2147483649', '3.5', '', '1e3']) assert.ok(fieldError(fields[0], v));
  for (const v of ['2147483647', '-2147483648']) assert.equal(fieldError(fields[0], v), '');
  for (const v of ['NaN', 'Infinity', '0x01', '1e9999', ' ']) assert.ok(fieldError(fields[10], v));
  for (const v of ['-0', '1.3e-2', '.1']) assert.equal(fieldError(fields[10], v), '');
});

test('panel mounts real field editors, reserved position, optional restored drafts and separate modes', () => {
  const never = async (): Promise<never> => { throw Error('render must not read or save'); };
  const props: CompositionProps = { commandId: 'id', name: '试验', fields, initial: [scene(4)], presets: [],
    maxSlots: 10, close() {}, loadBins: never, save: never, preview: never };
  const render = (p: CompositionProps) => renderToStaticMarkup(React.createElement(CompositionPanel, p));
  const single = render(props);
  assert.match(single, /加入组合/);
  assert.doesNotMatch(single, /从 BIN 添加/);
  const combo = render({ ...props, restored: createComposition([empty, scene(7)]) });
  assert.match(combo, /保存组合 BIN/);
  assert.match(combo, /从 BIN 添加/);
  assert.match(combo, /预留/);
  assert.match(combo, /552 B/);
  assert.equal(combo.match(/<tbody>(.*?)<\/tbody>/)?.[1].split('<tr>').length, 39);
  assert.match(combo, /<option/);
  assert.doesNotMatch(combo, /立即发送/);
});
