import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { LibraryScopeResolver } from '../packages/vtsuite-runtime-host/src/access.js';
import { scanBinLibraries } from '../packages/vtsuite-telecommand/src/scan-bin-libraries.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { listBinFolders } from '../packages/vtsuite-telecommand-ui/src/bin-directory.js';
import { importLocalBin, inspectLocalBin } from '../packages/vtsuite-telecommand-ui/src/local-bin.js';
import { tcFixture } from './tc-fixtures.js';

test('import one local BIN to a nested folder in a 501-file library, register by reference and rescan', async () => {
  const f = await tcFixture();
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(f.root, 'bin-catalog.json') });
  const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library));
  try {
    await service.initialize();
    const model = await library.catalog.create({ name: 'BIN 导入验证' }, signal);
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
    const args = { ...source, mode: 'copy', sourceId: dir.id, folder: '动力学设置/着陆/场景', filename: '新样本.bin' };
    const load = (args: Record<string, unknown>) => importLocalBin(scope, args, library.catalog, service, signal);
    await assert.rejects(load({ ...args, folder: '../outside' }), /子目录路径无效/);
    await assert.rejects(load({ ...args, filename: '../bad.bin' }), /文件名/);
    await assert.rejects(load({ ...args, sourceId: 'other-model' }), /当前型号/);
    const copy = await load(args);
    assert.equal(copy.path, path.join(target, '新样本.bin'));
    assert.deepEqual(await readFile(copy.path), payload);
    assert.deepEqual(await readFile(file), payload);
    assert.equal((await list()).total, 1);
    await assert.rejects(load(args), /目标文件已存在/);
    assert.deepEqual(await readdir(target), ['新样本.bin']);
    const sameFile = await inspectLocalBin(scope, copy.path, signal);
    assert.equal(sameFile.registered, true);
    await load({ ...sameFile, mode: 'reference' });
    assert.equal((await list()).total, 1);
    await load({ ...source, mode: 'reference' });
    assert.equal((await list()).total, 2);
    const registeredScope = await modelScope();
    await importLocalBin(registeredScope, { ...source, mode: 'reference' }, library.catalog, service, signal);
    assert.equal((await modelScope()).sources.length, 2);
    await writeFile(path.join(target, '手工复制.bin'), 'manual');
    await writeFile(path.join(root, '忽略.txt'), 'ignored');
    assert.equal((await list()).total, 2);
    const scan = await scanBinLibraries(registeredScope, service, signal);
    assert.deepEqual(scan.errors, []);
    assert.equal((await list()).total, 504);
    await scanBinLibraries(registeredScope, service, signal);
    assert.equal((await list()).total, 504);
    await writeFile(file, 'changed');
    await assert.rejects(load(args), /已变化/);
    assert.deepEqual(await readFile(copy.path), payload);
  } finally {
    await service.dispose();
    await f.dispose();
  }
});
