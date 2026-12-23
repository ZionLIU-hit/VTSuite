import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ExcelJS from 'exceljs';
import { ParameterTableStore } from '../packages/vtsuite-telecommand-ui/src/parameter-table-store.js';

test('参数总表仅替换当前缓存，失效的更新和工作表改名均不会覆盖', async t => {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'tc-single-table-'));
  t.after(() => rm(rootPath, { recursive: true, force: true }));
  const local = path.join(rootPath, 'local'), cache = path.join(rootPath, '.vtsuite');
  const filename = path.join(rootPath, '总表.xlsx');
  const scope = { modelId: 'one', rootPath };
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('控制参数');
  sheet.addRow(['参数名称', '参数编码', '参数类型']);
  sheet.addRow(['旧参数', 'FA', 'uint16']);
  await workbook.xlsx.writeFile(filename);
  let store = new ParameterTableStore(local);
  const run = (action: string, revision = '') => store.request(scope,
    { action, revision, replaceCurrent: true }, new AbortController().signal, async () => filename);
  const initial = (await run('pick')).info!;
  assert.equal(initial.sheet, sheet.name);
  sheet.getCell('A2').value = '新版参数';
  await workbook.xlsx.writeFile(filename);
  const updated = (await run('pick', initial.revision)).info!;
  assert.notEqual(updated.revision, initial.revision);
  assert.equal((await run('search')).rows![0].name, '新版参数');
  assert.deepEqual(await readdir(cache), ['parameter-table.json']);
  assert.equal((await readdir(local)).length, 1);
  await assert.rejects(run('pick', initial.revision), /已变化/);

  const other = workbook.addWorksheet('其他参数');
  other.addRow(['参数名称', '参数编码', '参数类型']);
  other.addRow(['不应加载', 'AF', 'uint8']);
  sheet.getCell('A2').value = '再次更新';
  await workbook.xlsx.writeFile(filename);
  // Multiple sheets still need a choice on pick, but refresh knows which to reload.
  assert.equal((await run('pick', updated.revision)).review!.sheet, sheet.name);
  assert.equal((await run('search')).rows![0].name, '新版参数');
  store = new ParameterTableStore(local);
  const latest = (await run('refresh', updated.revision)).info!;
  assert.equal(latest.sheet, sheet.name);
  assert.equal((await run('search')).rows![0].name, '再次更新');
  const file = path.join(cache, 'parameter-table.json');
  const before = await readFile(file);
  sheet.getCell('C2').value = '错误的类型';
  await workbook.xlsx.writeFile(filename);
  assert.match((await run('refresh', latest.revision)).review!.issue!, /未知参数类型/);
  sheet.name = '已改名';
  await workbook.xlsx.writeFile(filename);
  assert.match((await run('refresh', latest.revision)).review!.issue!, /重新选择工作表/);
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual(await readdir(cache), ['parameter-table.json']);
  assert.equal((await readdir(local)).length, 1);
});
