import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogTree } from '../packages/vtsuite-telecommand-ui/src/catalog-folders.js';
import { findCatalogFolders } from '../packages/vtsuite-telecommand-ui/src/folder-search.js';

test('folder search finds nested paths and duplicate names without mutating the loaded tree', () => {
  const tree = catalogTree([
    { path: 'D:/cmd/A/测试/接口级开关', count: 2 },
    { path: 'D:/cmd/B/测试/接口级开关', count: 9 },
    { path: 'D:/cmd/B/测试/接口级开关/[01]', count: 4 },
  ], ['D:/cmd']);
  const first = findCatalogFolders(tree, 'a 测试 开关', 80);
  assert.equal(first.total, 1);
  assert.equal(first.rows[0].path, 'D:/cmd/A/测试/接口级开关');
  assert.equal(findCatalogFolders(tree, 'b\\测试 [01]', 80).rows[0].count, 4);
  assert.deepEqual(findCatalogFolders(tree, '开关', 2).rows.map(item => item.count), [2, 13]);
  assert.equal(findCatalogFolders(tree, '开关', 2).total, 3);
  assert.equal(findCatalogFolders(tree, '无匹配', 80).total, 0);
  assert.equal(tree.get('d:/cmd')?.count, 15);
});

test('folder results prioritize direct names, limit rendered rows and keep original selection paths', () => {
  const tree = catalogTree(Array.from({ length: 3500 }, (_, index) => ({
    path: 'C:/BIN/组' + index + '/设备', count: 1,
  })), ['C:/BIN']);
  const first = findCatalogFolders(tree, '组', 80);
  assert.equal(first.total, 7000);
  assert.equal(first.rows.length, 80);
  assert.equal(first.rows.at(-1)?.name, '组79');
  assert.equal(findCatalogFolders(tree, '组3499 设备', 80).rows[0].path, 'C:/BIN/组3499/设备');
});
