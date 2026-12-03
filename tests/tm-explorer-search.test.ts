import assert from 'node:assert/strict';
import test from 'node:test';
import { filterTelemetryExplorerTree } from '../packages/vtsuite-telemetry-ui/src/explorer-search.js';

const folders = [
  { id: 'sensors', name: '传感器', parentId: '' },
  { id: 'thermal', name: '温度组件', parentId: 'sensors' },
  { id: 'power', name: '电源组件', parentId: 'sensors' },
];
const packets = [
  { key: 't1', id: 'PKG001', name: '包络温度', parentId: 'thermal' },
  { key: 't2', id: 'PKG002', name: '热控状态', parentId: 'thermal' },
  { key: 'p1', id: 'PKG101', name: '母线电压', parentId: 'power' },
  { key: 'root', id: 'PKG999', name: '未分类包', parentId: '' },
];

test('resource search keeps ancestors of a matching packet and expands them without flattening the tree', () => {
  const result = filterTelemetryExplorerTree('电压 PKG101', folders, packets);
  assert.deepEqual([...result.visibleFolders].sort(), ['power', 'sensors']);
  assert.deepEqual([...result.expandedFolders].sort(), ['power', 'sensors']);
  assert.deepEqual([...result.visiblePackets], ['p1']);
});

test('resource search combines terms from the ancestor path and the packet name', () => {
  const result = filterTelemetryExplorerTree('传感器 母线', folders, packets);
  assert.deepEqual([...result.visibleFolders].sort(), ['power', 'sensors']);
  assert.deepEqual([...result.visiblePackets], ['p1']);
});

test('matching a folder keeps its full subtree, while clearing search shows every packet without forced expansion', () => {
  const matching = filterTelemetryExplorerTree('传感器', folders, packets);
  assert.deepEqual([...matching.visibleFolders].sort(), ['power', 'sensors', 'thermal']);
  assert.deepEqual([...matching.visiblePackets].sort(), ['p1', 't1', 't2']);
  const cleared = filterTelemetryExplorerTree('', folders, packets);
  assert.deepEqual([...cleared.visiblePackets].sort(), ['p1', 'root', 't1', 't2']);
  assert.equal(cleared.expandedFolders.size, 0);
});
