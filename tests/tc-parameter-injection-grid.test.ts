import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, realpath, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ExcelJS from 'exceljs';
import { appendParameters, selectParameters } from '../packages/vtsuite-telecommand-ui/src/parameter-table-selection.js';
import { compileInjection } from '../packages/vtsuite-telecommand-ui/src/parameter-table.js';
import { ParameterTableStore, readParameterSheet } from '../packages/vtsuite-telecommand-ui/src/parameter-table-store.js';

function fixture() {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('说明').addRow(['封面']);
  const sheet = workbook.addWorksheet('注入');
  sheet.addRow(['参数名称', '参数编码', '参数类型', '变量符号', '初始化值', '取值含义', '数据说明', '量纲']);
  sheet.addRow(['指示灯', 'A1', 'uint8', 'A', '亮', '0:灭；1:亮']);
  sheet.addRow(['亮度', 'A1', 'uint16', 'B', '258', '', '手动调整', 'lx']);
  sheet.addRow(['模式', 'A2', 'uint8', 'C', '2']);
  return { workbook, sheet };
}
test('注入表 Ctrl、Shift 多选及跨页按来源行加入，同码不合并，重复加入不覆盖已编辑值', () => {
  const rows = readParameterSheet(fixture().sheet);
  let selected = selectParameters(new Map(), rows, 4, undefined, false, false);
  selected = selectParameters(selected, rows, 2, 4, true, false);
  assert.equal(selected.size, 3);
  selected = selectParameters(selected, rows, 3, 4, false, true);
  assert.deepEqual([...selected.keys()], [2, 4]);
  selected = selectParameters(selected, [rows[1]], 3, 4, false, true);
  const items = appendParameters([], selected);
  assert.deepEqual(items.map(item => item.field.row), [2, 3, 4]);
  assert.equal(compileInjection(items).hex, '00A10100A1010200A202');
  items[0].value = '0';
  assert.deepEqual(appendParameters(items, selected), items);
  assert.equal(compileInjection(items).hex, '00A10000A1010200A202');
});

test('原文件关联仅保存在本机，重启后按原工作表更新，预览和提交分离，丢失时仍可查表', async t => {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'tc-pt-source-'));
  t.after(() => rm(rootPath, { recursive: true, force: true }));
  const source = path.join(rootPath, '型号 总表.xlsx'), local = path.join(rootPath, 'local');
  const { workbook, sheet } = fixture();
  await workbook.xlsx.writeFile(source);
  const launches: string[] = [];
  const open = async (file: string) => { launches.push(file); };
  let store = new ParameterTableStore(local, open);
  const run = (action: string, args: Record<string, unknown> = {}) =>
    store.request({ modelId: 'demo', rootPath }, { action, ...args }, new AbortController().signal, async () => {
      assert.equal(action, 'pick'); return source;
    });
  const token = (await run('pick')).review!.token;
  await run('review', { token, sheet: sheet.name });
  const result = await run('commit', { token, sheet: sheet.name, revision: '' });
  assert.ok(result.linked);
  const revision = result.info!.revision;
  assert.equal((await readFile(path.join(rootPath, '.vtsuite', 'parameter-table.json'), 'utf8')).includes('tc-pt-source-'), false);
  const old = new ParameterTableStore(path.join(rootPath, 'other'), open);
  await assert.rejects(old.request({ modelId: 'demo', rootPath }, { action: 'open_source', revision }, new AbortController().signal, async () => source), /重新选择/);
  store = new ParameterTableStore(local, open);
  await run('open_source', { revision, path: 'ignored.xlsx' });
  assert.deepEqual(launches, [await realpath(source)]);
  await assert.rejects(run('refresh', { revision: 'stale' }), /已变化/);
  sheet.getCell('A3').value = '新亮度';
  await workbook.xlsx.writeFile(source);
  const preview = (await run('refresh', { revision })).review!;
  assert.equal(preview.sheet, sheet.name);
  assert.equal(preview.sample[1].name, '新亮度');
  assert.equal((await run('search', { query: '手动 lx' })).rows![0].name, '亮度');
  const updated = await run('commit', { token: preview.token, sheet: sheet.name, revision });
  assert.equal((await run('search', { query: '手动 lx' })).rows![0].name, '新亮度');
  assert.notEqual(updated.info!.revision, revision);
  const current = { revision: updated.info!.revision };
  sheet.name = '新工作表';
  await workbook.xlsx.writeFile(source);
  const renamed = (await run('refresh', current)).review!;
  assert.match(renamed.issue!, /重新选择/);
  await assert.rejects(run('commit', { token: renamed.token, sheet: sheet.name, ...current }), /预览/);
  await unlink(source);
  await assert.rejects(run('refresh', current), /重新选择/);
  await assert.rejects(run('open_source', current), /重新选择/);
  assert.equal((await run('search')).total, 3);
  assert.equal(launches.length, 1);
});
