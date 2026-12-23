import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { decodeResourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { VtcCatalogStore } from '../packages/vtsuite-telecommand-ui/src/vtc-catalog-store.js';

test('B workbook writes exactly to the selected folder, reopens there and rolls back on failed activation', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vtc-location-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const dir = path.join(root, '指令');
  const target = path.join(dir, '分类', 'B 集');
  await mkdir(target, {recursive:true});
  const scope = {actor:{kind:'ui' as const}, modelId:'m', rootPath:root, sources:[{type:'directory' as const,
    resourceKind:'command_library' as const, modelId:'m', id:'items', displayName:'指令', category:'指令', absolutePath:dir}]};
  const file = path.join(root, 'example.xlsx');
  const write = async (serial:number) => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('表');
    sheet.addRow(['序号','名称','功能ID（十进制）','功能子ID（十进制）','内容（十六进制）','发送方向','备注']);
    sheet.addRow([serial, 'BZ2010 指令', 1, 2, '00BB', '系统管理单元', '']);
    await book.xlsx.writeFile(file);
  };
  let store = new VtcCatalogStore(), fail = false;
  const opened: string[] = [];
  const run = (action:string, args:Record<string,unknown> = {}) => store.request(scope, {action, ...args},
    new AbortController().signal, async () => file, async (rid, _replace, workbookOnly) => {
      assert.equal(workbookOnly, true);
      const [source, folder] = decodeResourceId(rid);
      assert.equal(source, 'items');
      opened.push(folder);
      if (fail) throw Error('workset unavailable');
      return {status:'OK', openedCount:1};
    }, async () => { throw Error('unexpected protocol'); });
  await write(1);
  const {preview} = await run('pick_b',{chooseLocation:true}), id = preview.id;
  await assert.rejects(run('install',{id}), /先选定/);
  await assert.rejects(run('b_destination',{id, path:root}), /超出/);
  await assert.rejects(run('b_destination',{id, path:'../other'}), /当前型号/);
  const other = path.join(root, 'outside');
  await mkdir(other);
  const link = path.join(dir, 'alias');
  await t.test('directory links are rejected', async sub => {
    try { await symlink(other, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EPERM') return sub.skip('Junction creation unavailable');
      throw e;
    }
    await assert.rejects(run('b_destination',{id, path:link}), /Junction|符号链接/);
  });
  await writeFile(path.join(target, '0001.bin'), 'existing');
  await assert.rejects(run('b_destination',{id, path:target}), /同名/);
  assert.equal(await readFile(path.join(target,'0001.bin'),'utf8'),'existing');
  await rm(path.join(target, '0001.bin'));
  await writeFile(path.join(target, 'other.bin'), 'ordinary');
  const {targetId, replacing} = await run('b_destination',{id,path:target});
  assert.equal(replacing,false);
  assert.deepEqual(await readdir(target),['other.bin']);
  await assert.rejects(run('install',{id,targetId:'other'}), /先选定/);
  const installed = await run('install',{id,targetId});
  assert.equal(installed.folder,target);
  assert.equal(installed.loaded.id,targetId);
  assert.deepEqual(opened,['分类/B 集']);
  assert.deepEqual((await readdir(target)).sort(),['.vtc-b-workbook.json','0001.bin','other.bin']);
  assert.equal((await readFile(path.join(target,'0001.bin'))).toString('hex'),'00110100bb');
  const metadata = JSON.parse(await readFile(path.join(target,'.vtc-b-workbook.json'),'utf8'));
  assert.deepEqual(metadata.bins['0001.bin'].main_control_binding.sunwise_control,
    {node:'VXWORKBB',function_id:1,interface_id:2,unit_id:0});
  store = new VtcCatalogStore();
  const listed = await run('list');
  assert.equal(listed.locations[targetId],target);
  assert.equal((await run('browse',{id:targetId})).items[0].code,'BZ2010');
  assert.equal((await run('export_b',{id:targetId})).count,1);
  await run('load_bins',{id:targetId});
  await write(2);
  const update = (await run('pick_b',{chooseLocation:true})).preview;
  assert.equal((await run('b_destination',{id:update.id,path:target})).replacing,true);
  fail = true;
  await assert.rejects(run('install',{id:update.id,targetId}), /workset unavailable/);
  assert.deepEqual((await readdir(target)).sort(),['.vtc-b-workbook.json','0001.bin','other.bin']);
  fail = false;
  await run('install',{id:update.id,targetId});
  assert.deepEqual((await readdir(target)).sort(),['.vtc-b-workbook.json','0002.bin','other.bin']);
  assert.equal(await readFile(path.join(target,'other.bin'),'utf8'),'ordinary');
  await run('pick_b',{chooseLocation:true});
  const alternate = await run('b_destination',{id:update.id,path:dir});
  assert.notEqual(alternate.targetId,targetId);
  await run('install',{id:update.id,targetId:alternate.targetId});
  assert.ok(!(await readdir(root)).some(dir => dir === '.vtc-b-history' || dir.startsWith('.vtc-rollback-')));
  assert.equal(opened.at(-1),'');
  assert.equal((await run('list')).workbooks.length,2);
  assert.equal((await readdir(dir,{withFileTypes:true})).filter(e => e.isDirectory()).length,1);
});
