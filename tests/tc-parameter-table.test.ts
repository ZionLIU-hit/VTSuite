import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ExcelJS from 'exceljs';
import { compileInjection, injectionField, isParameterInjection, parameterValue, resolveInitial } from '../packages/vtsuite-telecommand-ui/src/parameter-table.js';
import { ParameterTableStore, readParameterSheet } from '../packages/vtsuite-telecommand-ui/src/parameter-table-store.js';

function fixture() {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('说明').addRow(['封面']);
  const sheet = workbook.addWorksheet('参数总表');
  sheet.addRow(['研发测试']);
  sheet.addRow(['参数名称','参数编码','参数类型','变量符号','应用软件变量名','分组信息','字节序','初始化值','取值含义','量纲']);
  sheet.addRow(['模式','0x12','单字节整型','A','ModeA','组甲','大端','开','0:关；1:开','']);
  sheet.addRow(['增益','0012H','float','B','GainB','组甲','小端','1.5','','m']);
  sheet.addRow(['常量','1234','四字节整型','C','ConstC','组乙','BE','0xEB90146F']);
  return { workbook, sheet };
}
test('参数总表按来源行保留同码项，枚举与十六进制原码按选择顺序拼接', () => {
  const { sheet } = fixture(), rows = readParameterSheet(sheet);
  assert.deepEqual(rows.map(row => [row.row, row.code]), [[3, '0012'], [4, '0012'], [5, '1234']]);
  const items = rows.map(field => ({ field, value: resolveInitial(field) }));
  assert.equal(compileInjection(items).hex, '00120100120000C03F1234EB90146F');
  assert.equal(compileInjection(items.slice().reverse()).hex, '1234EB90146F00120000C03F001201');
  assert.equal(parameterValue(rows[1], '0x3FC00000'), '0000C03F');
  assert.equal(parameterValue(rows[2], '-2'), 'FFFFFFFE');
  assert.equal(parameterValue({ ...rows[2], type: 'uint64' }, '18446744073709551615'), 'FFFFFFFFFFFFFFFF');
  assert.equal(parameterValue({ ...rows[2], type: 'double' }, '0x01'), '0000000000000001');
  assert.throws(() => parameterValue(rows[2], '+0xFFFFFFFF'), /范围/);
  assert.throws(() => parameterValue(rows[1], '1e300'), /范围/);
  assert.throws(() => parameterValue({ ...rows[2], type:'raw' }, 'ABC'), /HEX/);
  assert.equal(compileInjection([{ field: rows[0], value: '2' }, items[1]]).hex, '');
  assert.equal(compileInjection([{ field: rows[1], value: '' }]).hex, '');
  assert.equal(compileInjection([{ field: { ...rows[2], type: 'raw' }, value: '00'.repeat(65523) }]).hex, '');
  assert.equal(injectionField().input_mode, 'raw');
  assert.equal(isParameterInjection({ metadata: { parameter_injection: true } }), true);
  assert.equal(isParameterInjection({ packet_format: 'zlq' }), false);
});
test('错误行、缺少表头和无缓存公式明确拒绝', () => {
  const { sheet, workbook } = fixture();
  assert.throws(() => readParameterSheet(workbook.worksheets[0]), /表头/);
  sheet.getCell('G3').value = '有误';
  assert.throws(() => readParameterSheet(sheet), /第 3 行.*字节序/);
  sheet.getCell('G3').value = '';
  sheet.getCell('H3').value = { formula: '1+1' };
  assert.throws(() => readParameterSheet(sheet), /H3 公式无缓存/);
});
test('参数总表预览及确认分离，按型号缓存，重启脱离原 XLSX 搜索，过期替换被拦截', async t => {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-parameter-table-'));
  t.after(() => rm(rootPath, { recursive: true, force: true }));
  const filename = path.join(rootPath, '样例.xlsx'), scope = { modelId: 'one', rootPath };
  const { workbook } = fixture();
  await workbook.xlsx.writeFile(filename);
  const signal = new AbortController().signal;
  let store = new ParameterTableStore();
  const run = (action: string, args: Record<string, unknown> = {}, modelId = scope.modelId) =>
    store.request({ ...scope, modelId }, { action, ...args }, signal, async () => filename);
  const first = await run('pick');
  assert.match(first.review!.issue!, /表头/);
  const token = first.review!.token, sheet = '参数总表';
  await assert.rejects(run('review', { token, sheet }, 'two'), /失效/);
  assert.equal((await run('review', { token, sheet })).review!.count, 3);
  assert.equal((await run('search')).info, null);
  const commit = await run('commit', { token, sheet, revision: '' });
  await assert.rejects(run('commit', { token, sheet, revision: '' }), /失效/);
  store = new ParameterTableStore();
  const second = (await run('pick')).review!.token;
  await run('review', { token: second, sheet });
  await assert.rejects(run('commit', { token: second, sheet, revision: 'old' }), /已变化/);
  const replaced = await run('commit', { token: second, sheet, revision: commit.info!.revision });
  assert.notEqual(replaced.info!.revision, commit.info!.revision);
  await unlink(filename);
  store = new ParameterTableStore();
  assert.equal((await run('search', { query: '组甲 0012' })).total, 2);
  assert.equal((await run('search', { query: 'GAINB' })).rows![0].name, '增益');
  await assert.rejects(run('search', {}, 'two'), /其他型号/);
});
