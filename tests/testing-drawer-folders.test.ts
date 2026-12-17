import assert from 'node:assert/strict';
import test from 'node:test';
import { binKey, choices, commandKey } from '../packages/vtsuite-testing-ui/src/command-choices.js';
import { buildDrawerTree, recentCommandKeys, usedCommandKeys } from '../packages/vtsuite-testing-ui/src/drawer-folders.js';
import { changeStepKind, makeStep, type Payload, type Step } from '../packages/vtsuite-testing-ui/src/model.js';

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

const command = (payload: Payload): Step => ({ ...makeStep('COMMAND'), payload });
const p = { protocol_resource_id: 'p', command_id: 'TC1', command_source: 'protocol_command' };
const b = { command_source: 'bin', bin_resource_id: 'b' };

test('used keys follow active step and payload kinds, including conditional, memory and physical commands', () => {
  const conditional = changeStepKind(command(p), 'CONDITIONAL_SINGLE');
  conditional.payload!.conditional_branches = [
    { branch_id: 'a', payload: b },
    { branch_id: 'b', payload: { ...p, protocol_resource_id: 'q', command_source: 'firmware_memory' } },
  ];
  const steps: Step[] = [
    changeStepKind(command(p), 'TEXT'), changeStepKind(command(b), 'VERDICT'),
    conditional, command({ ...p, ...b }), command({ ...b, ...p }),
    command({ ...p, physical_commands: [{ ...b, bin_resource_id: 'next', command_source: 'bin_artifact' }, p] }),
    command({ ...p, command_source: 'memory_write', command_id: 'TC2' }),
    command({ ...p, command_id: 'stale', physical_commands: [b] }),
    command({ ...p, protocol_resource_id: '' }), command({ ...p, command_source: 'artifact', command_id: 'unrelated' }),
    changeStepKind(command({ ...p, command_id: 'disabled' }), 'CALL'),
  ];
  assert.deepEqual(usedCommandKeys(steps), [
    binKey('b'), commandKey('q', 'TC1'), commandKey('p', 'TC1'), binKey('next'), commandKey('p', 'TC2'),
  ]);
});

test('recent keys retain the last ten distinct actual insertions and do not mutate the inputs', () => {
  const old = [binKey('B'), binKey('A')];
  const batch = [binKey('C'), binKey('A'), binKey('C')];
  assert.deepEqual(recentCommandKeys(old, batch), [binKey('C'), binKey('A'), binKey('B')]);
  assert.equal(old.length, 2);
  assert.equal(batch[0], binKey('C'));
  const keys = Array.from({length: 14}, (_, i) => binKey(String(i)));
  assert.deepEqual(recentCommandKeys(old, keys), keys.slice(-10).reverse());
  assert.deepEqual(recentCommandKeys(['', ...old, ...old], []), old);
});
