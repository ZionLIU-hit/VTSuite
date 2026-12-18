import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listBinFolders } from '../packages/vtsuite-telecommand-ui/src/bin-directory.js';
import { resourceMenuItems } from '../packages/vtsuite-telecommand-ui/src/resource-menus.js';
import type { NativeModelScope } from '../packages/vtsuite-runtime-host/src/access.js';

test('BIN folder picker drills down by one level and respects registered scope and conflicting kinds', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-bin-folders-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const child = path.join(root, '批次', '子目录');
  const other = path.join(root, '遥测协议');
  await mkdir(child, { recursive: true });
  await mkdir(other);
  await writeFile(path.join(root, '批次', '1.bin'), 'sample');
  const bin = { id: 'commands', modelId: 'A', type: 'directory', displayName: '测试', category: '',
    resourceKind: 'command_library', absolutePath: root } as const;
  const scope: NativeModelScope = { modelId: 'A', actor: { kind: 'ui' }, sources: [bin,
    { ...bin, id: 'other', resourceKind: 'tm_protocol', absolutePath: other }] };
  const list = (folder: string, id = bin.id as string) => listBinFolders(scope, id, folder, new AbortController().signal);
  assert.deepEqual((await list('')).children, ['批次']);
  assert.deepEqual((await list('批次')).children, ['子目录']);
  const leaf = await list('批次/子目录');
  assert.deepEqual(leaf.children, []);
  assert.equal(path.relative(leaf.path, child), '');
  for (const folder of ['../A', '/A', 'a/../b', 'a\\b', 'd:/', '遥测协议']) await assert.rejects(list(folder));
  await assert.rejects(list('', 'other'));
  await assert.rejects(list('', 'absent'));
  await assert.rejects(listBinFolders({ ...scope, modelId: 'B' }, bin.id, '', new AbortController().signal));
});

test('BIN folder menu offers explicit recursive removal and batch interface setup, never sends or clears all', () => {
  const actions = resourceMenuItems('bin-directory').map(row => row.id);
  assert.ok(actions.includes('bin-remove-directory'));
  assert.ok(actions.includes('bin-batch-interface'));
  assert.ok(actions.includes('bin-refresh'));
  assert.ok(!actions.includes('bin-clear') && !actions.includes('bin-send'));
});
