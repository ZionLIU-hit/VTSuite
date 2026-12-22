import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { LibraryScopeResolver } from '../packages/vtsuite-runtime-host/src/access.js';
import { scanBinLibraries } from '../packages/vtsuite-telecommand/src/scan-bin-libraries.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { listBinFolders, resolveBinDirectory } from '../packages/vtsuite-telecommand-ui/src/bin-directory.js';
import { importLocalBin, inspectLocalBin } from '../packages/vtsuite-telecommand-ui/src/local-bin.js';
import { tcFixture } from './tc-fixtures.js';

test('import one local BIN to a nested folder in a 501-file library, register by reference and rescan', async () => {
  const f = await tcFixture();
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(f.root, 'bin-catalog.json') });
  const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library));
  try {
    await service.initialize();
    const model = await library.catalog.create({ name: 'test' }, signal);
    const root = path.join(f.resources, '指令');
    const target = path.join(root, '动力学设置', '着陆', '场景');
    await mkdir(target, { recursive: true });
    for (let i = 0; i < 501; i++) await writeFile(path.join(root, i + '.bin'), 'old');
    const dir = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'command_library' }, signal);
    const modelScope = () => new LibraryScopeResolver(library).forModel(model.id, signal);
    const scope = await modelScope();
    const list = async () => service.forModel('tc.bin.list', { modelId: model.id, openedOnly: true }, signal);
    for (const [folder, child] of [['', '动力学设置'], ['动力学设置', '着陆'], ['动力学设置/着陆', '场景']]) {
      assert.deepEqual((await listBinFolders(scope, dir.id, folder, signal)).children, [child]);
    }
    const file = path.join(f.root, '外部样本.BIN');
    const payload = Buffer.alloc(2004, 0x1d);
    await writeFile(file, payload);
    const source = await inspectLocalBin(scope, file, signal);
    assert.equal(source.registered, false);
    assert.equal((await list()).total, 0);
    const args = { ...source, mode: 'copy', destinationDirectory: target, filename: '新样本.bin' };
    const load = (args: Record<string, unknown>) => importLocalBin(scope, args, library.catalog, service, signal);
    await assert.rejects(listBinFolders(scope, dir.id, '../outside', signal), /子目录路径无效/);
    await assert.rejects(load({ ...args, filename: '../bad.bin' }), /文件名/);
    await assert.rejects(listBinFolders(scope, 'other-model', '', signal), /当前型号/);
    await assert.rejects(load({ ...args, destinationDirectory: file }), /目标文件夹/);
    const copy = await load(args);
    assert.equal(copy.path, path.join(target, '新样本.bin'));
    assert.equal(copy.commandCode, 'test-001');
    assert.equal((await service.forModel('tc.bin.list', { modelId: model.id, openedOnly: true, query: 'test-001' }, signal)).total, 1);
    assert.deepEqual(await readFile(copy.path), payload);
    assert.deepEqual(await readFile(file), payload);
    assert.equal((await list()).total, 1);
    await assert.rejects(load(args), /目标文件已存在/);
    assert.deepEqual(await readdir(target), ['新样本.bin']);
    const sameFile = await inspectLocalBin(scope, copy.path, signal);
    assert.equal(sameFile.registered, true);
    assert.equal((await load({ ...sameFile, mode: 'reference' })).commandCode, 'test-001');
    assert.equal((await list()).total, 1);
    assert.equal((await load({ ...source, mode: 'reference' })).commandCode, 'test-002');
    assert.equal((await list()).total, 2);
    const registeredScope = await modelScope();
    await importLocalBin(registeredScope, { ...source, mode: 'reference' }, library.catalog, service, signal);
    assert.equal((await modelScope()).sources.length, 2);
    await writeFile(path.join(target, '手工复制.bin'), 'manual');
    await writeFile(path.join(root, '忽略.txt'), 'ignored');
    assert.equal((await list()).total, 2);
    // Reopening just the leaf adds the new BIN but preserves the single external
    // reference. None of the 501 files in the registered ancestor may be opened.
    const selected = await resolveBinDirectory(registeredScope, target, signal);
    const picked = await service.forModel('tc.bin.workset.openDirectory',
      { modelId: model.id, resourceId: selected.resourceId }, signal);
    assert.equal(picked.openedCount, 2);
    assert.equal((await list()).total, 3);
    const scan = await scanBinLibraries(registeredScope, service, signal);
    assert.deepEqual(scan.errors, []);
    assert.equal((await list()).total, 504);
    await scanBinLibraries(registeredScope, service, signal);
    assert.equal((await list()).total, 504);
    const outside = path.join(f.root, '任意位置', '子目录');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, '无关.bin'), 'ignored');
    const other = await load({ ...args, destinationDirectory: outside });
    assert.equal(other.path, path.join(outside, '新样本.bin'));
    assert.deepEqual(await readFile(other.path), payload);
    const updated = await modelScope();
    const added = updated.sources.filter(s => s.absolutePath.startsWith(outside));
    assert.deepEqual(added.map(s => [s.type, s.absolutePath]), [['file', other.path]]);
    const same = await importLocalBin(updated, { ...await inspectLocalBin(updated, other.path, signal),
      mode: 'copy', destinationDirectory: outside }, library.catalog, service, signal);
    assert.equal(same.copied, false);
    assert.equal(same.resourceId, other.resourceId);
    await scanBinLibraries(updated, service, signal);
    assert.equal((await list()).total, 505);
    assert.equal(other.commandCode, 'test-003');
    const named = await load({ ...args, filename: 'YKE1234_开机.bin' });
    assert.equal(named.commandCode, 'test-004');
    const conflicting = await load({ ...args, filename: 'YKE1234_重名.bin' });
    assert.equal(conflicting.commandCode, 'test-005');
    await writeFile(path.join(path.dirname(outside), 'bin-settings.json'), '{}');
    await assert.rejects(load({ ...args, destinationDirectory: outside, filename: '孤立.bin' }), /主控索引/);
    assert.equal((await readdir(outside)).includes('孤立.bin'), false);
    await writeFile(file, 'changed');
    await assert.rejects(load(args), /已变化/);
    assert.deepEqual(await readFile(copy.path), payload);
  } finally {
    await service.dispose();
    await f.dispose();
  }
});
