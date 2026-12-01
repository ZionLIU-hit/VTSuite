import assert from 'node:assert/strict';
import test from 'node:test';
import { groupRegisteredFiles, registeredFileNames } from '../packages/vtsuite-library-ui/src/registered-directory.js';
import type { UiSource } from '../packages/vtsuite-library-ui/src/remote.js';

function source(id: string, absolutePath: string, patch: Partial<UiSource> = {}): UiSource {
  return { id, sourceId: id, modelId: 'A', absolutePath, type: 'file', displayName: id,
    category: '协议与配置', tags: [], exists: true, status: 'OK', ...patch };
}

test('the original file registration is displayed under its direct registered directory', () => {
  const folder = source('协议', 'D:\\型号\\协议', { type: 'directory' });
  const protocol = source('测试协议', 'd:/型号/协议/Test_TC.json', { resourceKind: 'tc_protocol' });
  const result = groupRegisteredFiles([folder, protocol]);
  assert.deepEqual(result.topLevel, [folder]);
  assert.equal(result.children.get(folder.id)?.[0], protocol);
  assert.ok(registeredFileNames(result.children.get(folder.id)!).has('test_tc.json'));
});

test('nested registered resources follow the nearest accessible ancestor without crossing models or classifications', () => {
  const folder = source('协议', 'D:/型号/协议', { type: 'directory' });
  const files = [
    source('同名前缀', 'D:/型号/协议备份/Test_TC.json'),
    source('另一个类型', 'D:/型号/协议/Test_TC.json', { category: '工程资料' }),
    source('另一型号', 'D:/型号/协议/Test_TC.json', { modelId: 'B' }),
    source('更深层', 'D:/型号/协议/旧版/Test_TC.json'),
  ];
  const result = groupRegisteredFiles([folder, ...files]);
  assert.deepEqual(result.topLevel.map(item => item.id).sort(), [folder, ...files.slice(0, 3)].map(item => item.id).sort());
  assert.deepEqual(result.children.get(folder.id), [files[3]]);
  const missingFolder = { ...folder, exists: false };
  const direct = source('直接子项', 'D:/型号/协议/Test_TC.json');
  assert.deepEqual(groupRegisteredFiles([missingFolder, direct]).topLevel, [missingFolder, direct]);
});
