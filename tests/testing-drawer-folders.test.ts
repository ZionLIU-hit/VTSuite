import assert from 'node:assert/strict';
import test from 'node:test';
import { choices } from '../packages/vtsuite-testing-ui/src/command-choices.js';
import { buildDrawerTree } from '../packages/vtsuite-testing-ui/src/drawer-folders.js';

test('drawer flattens only empty single-child folders and keeps direct commands and full paths', () => {
  const rows = choices(['A\\开关\\2.bin', 'A/开关/子目录/1.bin', 'B/开关/3.bin', 'B/开关/4.bin', '5.bin'].map((file, i) =>
    ({ id: String(i), label: file, path: 'D:/指令/VTC-SW-634973/' + file, category: '不应替换真实目录' })));
  const root = buildDrawerTree(rows);
  assert.equal(root.name, '全部');
  assert.equal(root.count, 5);
  assert.deepEqual(root.items, [rows[4]]);
  assert.deepEqual(root.children.map(node => [node.name, node.count]), [['A / 开关', 2], ['B / 开关', 2]]);
  const [first, second] = root.children;
  assert.equal(first.path, 'D:/指令/VTC-SW-634973/A/开关');
  assert.deepEqual(first.items, [rows[0]]);
  assert.deepEqual(first.children[0].items, [rows[1]]);
  assert.deepEqual(second.items, [rows[2], rows[3]]);
});

test('protocols group by category, BIN without a folder falls back to category, ungrouped items stay at root', () => {
  const rows = choices([
    { protocolResourceId: 'file', id: 'p1', label: '开机', category: '接口/指令2', path: 'D:/不可见/TC.json' },
    { protocolResourceId: 'file', id: 'p2', label: '关机', category: '接口/指令10' },
    { id: 'b', label: 'b.bin', category: '接口\\指令2' },
    { id: 'other', label: '未分组' },
  ]);
  const { items, children } = buildDrawerTree(rows);
  assert.deepEqual(items, [rows[3]]);
  assert.equal(children.length, 1);
  assert.equal(children[0].count, 3);
  assert.deepEqual(children[0].children.map(node => node.name), ['指令2', '指令10']);
  assert.deepEqual(children[0].children[0].items, [rows[0], rows[2]]);
  assert.deepEqual(buildDrawerTree([]), { name: '全部', path: '', children: [], count: 0, items: [] });
});

test('an entire long common prefix compresses into the root without mutating or duplicating the catalog', () => {
  const base = '//server/share/' + 'long/'.repeat(50);
  const rows = choices(Array.from({ length: 3601 }, (_, i) => ({
    id: String(i), label: '同名.bin', path: base + '同名.bin',
  })));
  const root = buildDrawerTree(rows);
  assert.equal(root.count, rows.length);
  assert.equal(root.children.length, 0);
  assert.equal(root.items.length, rows.length);
  assert.equal(root.items[3600], rows[3600]);
  assert.equal(rows[3600].path, base + '同名.bin');
});
