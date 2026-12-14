import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogTree } from '../packages/vtsuite-telecommand-ui/src/catalog-folders.js';

test('catalog folds paths into unique navigation folders without BIN file leaves', () => {
  const tree = catalogTree([
    { path: 'D:/Bench/commands', count: 2 },
    { path: 'D:/Bench/commands/A/Day1', count: 5 },
    { path: 'd:\\bench\\commands\\a\\Day2', count: 3 },
    { path: 'D:/Bench/commands2', count: 1 },
    { path: 'D:/Bench/old', count: 0 },
  ], ['D:\\Bench\\commands', 'D:/Bench/commands/A']);
  assert.equal(tree.size, 2);
  const first = tree.get('d:/bench/commands')!;
  assert.equal(first.count, 10);
  assert.equal(first.children.size, 1);
  const a = first.children.get('d:/bench/commands/a')!;
  assert.equal(a.count, 8);
  assert.equal(a.children.size, 2);
  assert.equal(tree.get('d:/bench/commands2')?.count, 1);
});
