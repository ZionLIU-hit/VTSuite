import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { decodeResourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { VtcCatalogStore } from '../packages/vtsuite-telecommand-ui/src/vtc-catalog-store.js';

test('renamed workbook imports reuse the installed path, retain unrelated files, restore errors and detect tampering', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vtc-update-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, '指令');
  await mkdir(dir);
  const scope = {actor:{kind:'ui' as const}, modelId:'m', rootPath:root, sources:[{type:'directory' as const,
    resourceKind:'command_library' as const, modelId:'m', id:'items', displayName:'指令', category:'指令', absolutePath:dir}]};
  let file = path.join(root, 'old.xlsx');
  const write = async (numbers: number[], hex: string) => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('表');
    sheet.addRow(['序号','名称','功能ID（十进制）','功能子ID（十进制）','内容（十六进制）','发送方向','备注']);
    for (const n of numbers) sheet.addRow([n, 'BZ' + n + '更新', 1, 2, hex, '系统管理单元', '']);
    await book.xlsx.writeFile(file);
  };
  let store = new VtcCatalogStore(), error = false;
  const opened: string[] = [];
  const request = async (action: string, id?: string) => store.request(scope, {action, id},
    new AbortController().signal, async () => file, async (resource, replace) => {
      assert.equal(replace, true);
      const [source, folder] = decodeResourceId(resource);
      assert.equal(source, 'items');
      opened.push(folder);
      const bins = await readdir(path.join(dir,folder,'B令'));
      if (error) throw Error('workset unavailable');
      return {status:'OK', openedCount:bins.filter(name => name.endsWith('.bin')).length};
    }, async () => { throw Error('unexpected protocol'); });
  await write([1, 2], 'AA');
  const {preview} = await request('pick_b');
  await request('install', preview.id);
  const original = path.join(dir, preview.id, 'B令');
  await writeFile(path.join(original, 'memo.txt'), 'notes');
  await writeFile(path.join(dir, 'external.bin'), 'user');
  file = path.join(root, 'new.xlsx');
  await write([2, 3], 'BBBB');
  store = new VtcCatalogStore();
  const candidate = (await request('pick_b')).preview;
  assert.equal(candidate.targetId, preview.id);
  error = true;
  await assert.rejects(request('install', candidate.id), /workset unavailable/);
  assert.deepEqual((await readdir(original)).sort(), ['0001.bin','0002.bin','memo.txt']);
  assert.equal((await readFile(path.join(original,'0002.bin'))).toString('hex'), '001101aa');
  error = false;
  await request('install', candidate.id);
  assert.deepEqual((await readdir(original)).sort(), ['0002.bin','0003.bin','memo.txt']);
  assert.equal((await readFile(path.join(original,'0002.bin'))).toString('hex'), '001101bbbb');
  assert.deepEqual(opened, [preview.id, preview.id, preview.id]);
  assert.equal(await readFile(path.join(original, 'memo.txt'),'utf8'), 'notes');
  assert.equal(await readFile(path.join(dir, 'external.bin'),'utf8'), 'user');
  assert.deepEqual((await request('list')).ids, [preview.id]);
  store = new VtcCatalogStore();
  assert.equal((await request('export_b',preview.id)).count, 2);
  await write([4], 'DD');
  const update = (await request('pick_b')).preview;
  await request('install', update.id);
  assert.deepEqual((await readdir(original)).sort(), ['0004.bin','memo.txt']);
  const backups = path.join(root, '.vtc-b-history');
  const snapshots = await Promise.all((await readdir(backups)).map(async dir =>
    readdir(path.join(backups,dir,'B令'))));
  assert.ok(snapshots.some(names => names.includes('0001.bin') && names.includes('0002.bin')));
  assert.ok(snapshots.some(names => names.includes('0002.bin') && names.includes('0003.bin')));
  const settings = path.join(dir,preview.id,'bin-settings.json');
  await writeFile(settings,(await readFile(settings,'utf8')) + ' ');
  await assert.rejects(request('browse',preview.id), /索引已改变/);
});
