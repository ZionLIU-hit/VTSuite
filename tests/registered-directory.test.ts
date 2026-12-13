import assert from 'node:assert/strict';
import test from 'node:test';
import { commandGroups, defaultCategoryDirectory, groupRegisteredFiles, registeredFileNames } from '../packages/vtsuite-library-ui/src/registered-directory.js';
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

test('category headers merge only the standard directory relative to the exact model root', () => {
  const archived = source('旧协议', 'd:/型号/archive/协议', { type: 'directory' });
  const external = source('外部协议', 'd:/其它/协议', { type: 'directory' });
  const local = source('默认协议', 'd:/型号/协议', { type: 'directory' });
  assert.equal(defaultCategoryDirectory([archived, external, local], 'D:/型号', '协议与配置'), local);
  assert.equal(defaultCategoryDirectory([archived, external], 'D:/型号', '协议与配置'), undefined);
  assert.equal(defaultCategoryDirectory([local], 'D:/型号', '工程资料'), undefined);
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

test('legacy command folder is the managed root, loose BINs group by origin and day, spec folders stay intact', () => {
  const root = source('指令', 'D:/型号/指令', { type: 'directory', resourceKind: 'command_library', tags: ['测试数据'] });
  const spec = source('细则', 'D:/型号/指令/细则', { type: 'directory', category: '指令', resourceKind: 'command_library' });
  const bin = (name: string, createdAt: string) => source(name, 'D:/型号/指令/' + name, {
    category: '指令', resourceKind: 'command_library', createdAt, tags: ['遥控', 'BIN', 'Runtime 产物'],
  });
  const first = bin('first.bin', '2026-12-09T10:00:00');
  const second = bin('second.bin', '2026-12-09T10:01:00');
  const other = bin('other.bin', '2026-12-10T10:01:00');
  const nested = bin('细则/nested.bin', first.createdAt!);
  const runtime = { ...first, id: 'cached', category: '协议与配置', absolutePath: 'D:/cache/generated/artifact_abc_standard.bin' };
  const input = [root, spec, first, second, other, runtime, nested];
  const { remaining, groups } = commandGroups(input, 'D:/型号');
  assert.equal(defaultCategoryDirectory(remaining, 'D:/型号', '指令'), root);
  assert.deepEqual(remaining, [root, spec, nested]);
  assert.deepEqual(groupRegisteredFiles(remaining).children.get(spec.id), [nested]);
  assert.deepEqual(new Map(groups).get('独立指令 · 2026-12-09'), [first, second]);
  assert.deepEqual(new Map(groups).get('独立指令 · 2026-12-10'), [other]);
  assert.deepEqual(new Map(groups).get('运行时生成 · 2026-12-09'), [runtime]);
  assert.deepEqual(root.tags, ['测试数据']);
});
