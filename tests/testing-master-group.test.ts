import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBinFiles } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { choices, filterChoices } from '../packages/vtsuite-testing-ui/src/command-choices.js';
import { commandGroups, stepsFromChoices } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import { buildDrawerTree } from '../packages/vtsuite-testing-ui/src/drawer-folders.js';

const virtual = 'D:/指令/主控导出/器上指令';
const actual = 'D:/指令/器上指令/灯开.bin';

test('主控导出仅改变细则显示目录和检索，不改变 BIN 资源身份、真实文件或步骤引用', async () => {
  const bins = await loadBinFiles(async (method, args) => {
    assert.equal(method, 'tc.bin.list');
    assert.equal(args.authoringSummary, true);
    return { items: [
      { resourceId: 'a', path: actual, displayFolder: virtual, commandName: '灯开', category: '控制' },
      { resourceId: 'b', path: 'D:/指令/器上指令/灯关.bin',
        displayFolder: 'D:\\指令\\主控导出\\器上指令\\', metadata: { commandName: '灯关' } },
      { resourceId: 'c', path: 'D:/指令/手动/灯灭.bin', name: '灯灭' },
    ] };
  });
  const options = choices(bins);
  assert.equal(options[0].path, actual);
  assert.equal(options[0].row.path, actual);
  assert.deepEqual(options.map(item => item.folder), [virtual, virtual, 'D:/指令/手动']);
  assert.deepEqual(filterChoices(options, '主控导出 器上 灯开'), [options[0]]);
  assert.deepEqual(commandGroups(bins, 'folder', '主控导出', virtual).found.map(entry => entry.row.id), ['a', 'b']);
  assert.deepEqual(commandGroups(bins, 'category', '主控导出', '控制').found.map(entry => entry.row.id), ['a']);
  const root = buildDrawerTree(options);
  assert.equal(root.count, 3);
  assert.equal(root.children.find(folder => folder.name === '主控导出')?.count, 2);
  assert.equal(root.children.find(folder => folder.name === '手动')?.count, 1);
  const step = stepsFromChoices([options[0]], [])[0];
  assert.equal(step.payload?.bin_resource_id, 'a');
  assert.equal(step.step_name, '灯开');
  assert.doesNotMatch(JSON.stringify(step), /主控导出/);
});

test('单一主控导出目录不会被共同路径折叠掉，子目录仍可单独进入', () => {
  const items = choices([{ id: 'a', label: '灯开', path: actual, displayFolder: virtual }]);
  const root = buildDrawerTree(items);
  assert.deepEqual(root.items, []);
  assert.deepEqual(root.children.map(node => node.name), ['主控导出']);
  const group = root.children[0];
  assert.equal(group.path, 'D:/指令/主控导出');
  assert.deepEqual(group.children.map(node => node.name), ['器上指令']);
  assert.equal(group.children[0].path, virtual);
  assert.deepEqual(group.children[0].items, items);
});
