import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {
  readSimulatorWorkbook, writeSimulatorWorkbook, encodeSimulatorPayload,
  mergeSimulatorWorkbook, validateSimulatorValue,
} from '../packages/vtsuite-telecommand-ui/src/simulator-workbook.js';

const fields = [
  ['时间分量', '时间', '255'], ['计数', 'int16', '-2'], ['编号', 'int', 305419896],
  ['系数', 'flaot', 1.5], ['预留', 'double', '-2.5'], ['预留', 'int16', ''],
];

async function fixture(rows: (string | number)[][] = fields, sheetName = 'Sheet1') {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Notes').addRow(['说明页']);
  book.addWorksheet(sheetName).addRows([
    ['参数名称', '参数类型', '参数值'], ['ip地址', 'string', '127.0.0.1'], ['端口号', 'int', 1234],
    ...rows,
  ]);
  return new Uint8Array(await book.xlsx.writeBuffer());
}

test('OBD keeps connection information separate, preserves repeated fields and encodes exactly one scene', async () => {
  const book = await readSimulatorWorkbook(await fixture());
  assert.deepEqual(book.rows.map(row => row.offset), [4, 5, 7, 11, 15, 23]);
  assert.equal(book.totalBytes, 27);
  assert.deepEqual(book.connection, {host: '127.0.0.1', port: '1234'});
  const bytes = encodeSimulatorPayload(book);
  assert.equal(Buffer.from(bytes).toString('hex'), 'eb90146ffffeff785634120000c03f00000000000004c00000d107');
  assert.deepEqual(bytes, encodeSimulatorPayload({...book, connection:{host:'localhost', port:'1235'}}));
  const saved = await readSimulatorWorkbook(await writeSimulatorWorkbook(book));
  assert.deepEqual(saved, book);
  assert.deepEqual(encodeSimulatorPayload(saved), bytes);
});

test('OBD merges by position without overwriting endpoints or identically named reserved fields', async () => {
  const base = await readSimulatorWorkbook(await fixture());
  const scene = structuredClone(base);
  scene.connection = {host:'localhost',port:'25'};
  scene.rows[4].value = '2';
  scene.rows[5].value = '5';
  const merged = mergeSimulatorWorkbook(base, scene);
  assert.deepEqual(merged.rows.slice(4).map(row => row.value), ['2','5']);
  assert.deepEqual(base.rows.slice(4).map(row => row.value), ['-2.5','']);
  assert.deepEqual(base.connection, merged.connection);
  scene.rows[4].offset += 1;
  assert.throws(() => mergeSimulatorWorkbook(base, scene), /布局/);
  assert.throws(() => encodeSimulatorPayload(scene), /位置/);
});

test('OBD refuses invalid or ambiguous documents instead of returning a truncated scene', async () => {
  await assert.rejects(readSimulatorWorkbook(await fixture([], '参数')), /Sheet1/);
  await assert.rejects(readSimulatorWorkbook(await fixture([])), /没有场景参数/);
  await assert.rejects(readSimulatorWorkbook(await fixture([['参数', 'uint128', '1']])), /第 4 行/);
  const base = await readSimulatorWorkbook(await fixture([['系数', 'float', '1.2e-2']], 'sheet1'));
  assert.equal(base.rows[0].type, 'flaot');
  for (const [type, value] of [['int16','32768'], ['int','1.1'], ['时间','-1'], ['时间','256'], ['double','NaN'], ['flaot','3.5e38']]) {
    const row = {...base.rows[0], type, value};
    assert.ok(validateSimulatorValue(row));
    await assert.rejects(readSimulatorWorkbook(await fixture([['参数',type,value]])), /第 4 行/);
  }
});

test('OBD checksum wraps to the low 16 bits on large scenes', async () => {
  const book = await readSimulatorWorkbook(await fixture(Array.from({length:256},()=>['预留','int','-1'])));
  const encoded = encodeSimulatorPayload(book);
  assert.equal(new DataView(encoded.buffer).getUint16(encoded.length - 2, true), (510 + 256 * 4 * 255) & 0xffff);
});
