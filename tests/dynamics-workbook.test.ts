import assert from 'node:assert/strict';
import test from 'node:test';
import Excel from 'exceljs';
import {
  readDynamicsWorkbook, writeDynamicsWorkbook, encodeDynamicsPayload, validateDynamicsValue,
  mergeDynamicsWorkbook, type DynamicsRow, type DynamicsWorkbook,
} from '../packages/vtsuite-telecommand-ui/src/dynamics-workbook.js';

const headers = ['序号','字节位置','名称','值','枚举值','数据类型','单位','分组名','备注'];
const example = [1,0,'状态',1,'0x00：关闭；0x01：打开','byte','','设备一','测试','别名'];
const next = [2,4,'状态','-1','','int32','℃','设备二',''];
async function xlsx(...rows: unknown[][]) {
  const b = new Excel.Workbook(), sheet = b.addWorksheet('表一');
  for (const row of rows) sheet.addRow(row);
  return new Uint8Array(await b.xlsx.writeBuffer());
}
const base = async () => readDynamicsWorkbook(await xlsx(['字节总数',12], [...headers,'用户自定义名称'],example,next));
const row = (type: string, value: string, offset=0): DynamicsRow => ({
  index:offset,offset,name:type,value,type,options:[],group:'组',note:'',unit:'',
});
const wire = (book: DynamicsWorkbook) => Buffer.from(encodeDynamicsPayload(book)).toString('hex');

test('controller workbook roundtrip retains enum, alias, sparse positions, and current edited value', async () => {
  const book = await base();
  assert.equal(book.rows[0].alias,'别名');
  assert.deepEqual(book.rows[0].options, [{value:'0',label:'关闭'},{value:'1',label:'打开'}]);
  assert.equal(wire(book),'01000000ffffffff00000000');
  book.rows[1].value='16909060';
  const saved = await readDynamicsWorkbook(await writeDynamicsWorkbook(book));
  assert.deepEqual(saved,book);
  assert.equal(wire(saved),'010000000403020100000000');
});

test('controller exports with only one header retain the first variable and can only be merged', async () => {
  const b = await base();
  const scene = await readDynamicsWorkbook(await xlsx(headers,[1,1,'状态','0','','BYTE','','设备一','']));
  assert.equal(scene.partial,true);
  assert.equal(scene.totalBytes,2);
  assert.equal(scene.rows.length,1);
  assert.throws(()=>encodeDynamicsPayload(scene),/完整底表/);
  const merged=mergeDynamicsWorkbook(b,scene);
  assert.equal(b.rows[0].value,'1');
  assert.deepEqual(merged.rows[0],{...b.rows[0],value:'0'});
  assert.equal(wire(merged),'00000000ffffffff00000000');
  const extracted=await readDynamicsWorkbook(await writeDynamicsWorkbook(merged,'设备一'));
  assert.equal(extracted.partial,true);
  assert.equal(extracted.totalBytes,b.totalBytes);
  assert.deepEqual(mergeDynamicsWorkbook(b,extracted),merged);
  assert.throws(()=>mergeDynamicsWorkbook(b,extracted,'设备二'),/分组/);
  assert.throws(()=>mergeDynamicsWorkbook(b,{...scene,rows:[{...scene.rows[0],group:'其他'}]}),/未找到/);
  assert.throws(()=>mergeDynamicsWorkbook(b,{...scene,rows:[{...scene.rows[0],type:'BOOL',value:'TRUE'}]}),/数据类型/);
});

test('little-endian controller scalar types preserve 64-bit text values, signed minima and finite floats', async () => {
  const b: DynamicsWorkbook={totalBytes:42,rows:[
    row('BOOL','TRUE'),row('BYTE','255',1),row('INT16','-32768',2),row('UINT16','4660',4),
    row('INT32','-1',6),row('UINT32','4294967295',10),row('INT64','-9223372036854775808',14),
    row('UINT64','18446744073709551615',22),row('FLOAT','1.5',30),row('DOUBLE','-2.5e0',34),
  ]};
  assert.equal(wire(b),'01ff00803412ffffffffffffffff0000000000000080ffffffffffffffff0000c03f00000000000004c0');
  assert.deepEqual(await readDynamicsWorkbook(await writeDynamicsWorkbook(b)),b);
  for (const [type,v] of [['BOOL','yes'],['BYTE','-1'],['INT16','-32769'],['UINT16','65536'],
      ['INT32','2147483648'],['UINT32','3.5'],['INT64','-9223372036854775809'],['UINT64','18446744073709551616'],
      ['FLOAT','1e80'],['FLOAT','1e-80'],['DOUBLE','Infinity'],['DOUBLE','NaN'],['DOUBLE',''],['FLOAT64','3']]) {
    const r=row(type,v); assert.notEqual(validateDynamicsValue(r),'');
    assert.throws(()=>encodeDynamicsPayload({totalBytes:8,rows:[r]}));
  }
});

test('row-local HEX2DEC permits verified INT32 raw words without allowing generic overflow', async () => {
  const heading=['字节总数',8];
  const input=[1,0,'原始字',{formula:'HEX2DEC(E3)',result:4294967295},'FFFFFFFF','INT32','','设备一',''];
  const b=await readDynamicsWorkbook(await xlsx(heading,headers,input));
  assert.equal(b.rows[0].value,'-1');
  assert.equal(wire(b),'ffffffff00000000');
  b.rows[0].value='2';
  const updated=await readDynamicsWorkbook(await writeDynamicsWorkbook(b));
  assert.equal(updated.rows[0].enumText,'00000002');
  assert.equal(wire(updated),'0200000000000000');
  for(const value of [{formula:'HEX2DEC(E3)',result:123},{formula:'HEX2DEC(E3)'},4294967295]) {
    const invalid:unknown[]=[...input];invalid[3]=value;
    await assert.rejects(readDynamicsWorkbook(await xlsx(heading,headers,invalid)),/缓存|范围/);
  }
});

test('bad layout and menu workbooks fail with actionable errors',async ()=>{
  const h=['字节总数',8];
  await assert.rejects(readDynamicsWorkbook(await xlsx([...h,'功能ID'],headers,example)),/主控菜单配置表/);
  await assert.rejects(readDynamicsWorkbook(await xlsx(h,headers,example,example)),/重复/);
  await assert.rejects(readDynamicsWorkbook(await xlsx(h,headers,example,[2,0,...next.slice(2)])),/重叠/);
  await assert.rejects(readDynamicsWorkbook(await xlsx(h,headers,[2,5,...next.slice(2)])),/越界/);
  await assert.rejects(readDynamicsWorkbook(await xlsx(h,headers,[2,0,'测试',Number.MAX_SAFE_INTEGER+1,'','INT64','','设备一',''])),/精度/);
});
