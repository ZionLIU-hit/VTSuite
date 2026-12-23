import assert from 'node:assert/strict';
import test from 'node:test';
import {fitTableColumns,resizeTableColumns} from '../packages/vtsuite-telecommand-ui/src/catalog-head.js';
import {historyColumnWidths,resizeHistoryColumns} from '../packages/vtsuite-history/src/history-table-widths.js';
import {widthTransfer} from '../packages/vtsuite-library-ui/src/column-width.js';

const sum = (values: number[]) => values.reduce((a,b) => a+b,0);
test('event timeline restores the right edge after old narrow and wide preferences', () => {
  const schema = [112,84,120,196,118,255,116].map((basis,i) =>
    ({basis, min:[92,76,60,92,70,100,74][i], grow:[0,0,1,3,1,5,0][i], label:String(i), max:3000}));
  const visible = schema.map(()=>true);
  for (const width of [490,690,932,1280,1920,3840]) for (const old of [[],schema.map(c=>c.min),schema.map(()=>1800)]) {
    const values = fitTableColumns(schema,width,old,visible);
    assert.equal(sum(values),Math.max(width,sum(schema.map(c=>c.min))));
    for (const i of values.keys()) for (const delta of [-5000,-37,45,5000]) {
      const next = resizeTableColumns(schema,values,i,values[i]+delta);
      assert.equal(sum(next),sum(values));
      assert.deepEqual(fitTableColumns(schema,width,next,visible),next);
      next.forEach((v,j)=>{
        assert.ok(v>=schema[j].min);
        if (j!==i && j!==i+1 || i===values.length-1) assert.equal(v,values[j]);
      });
    }
  }
});

test('history data and viewport tables keep time, raw and decoded fields inside a fixed extent', () => {
  const keys=['time','a:raw','a:decoded','b:raw','b:decoded'];
  for (const width of [440,841,1360]) {
    const old = {time:220,'a:raw':130,'b:decoded':325};
    const initial = historyColumnWidths(keys,width,old);
    for (const [i,key] of keys.entries()) for (const delta of [-900,-12,17,900]) {
      const next = resizeHistoryColumns(keys,initial,key,delta);
      assert.equal(sum(Object.values(next)),Math.max(720,width));
      assert.deepEqual(historyColumnWidths(keys,width,next),next);
      keys.forEach((name,j)=>{
        assert.ok(next[name]>=64);
        if (j!==i && j!==i+1 || i===keys.length-1) assert.equal(next[name],initial[name]);
      });
    }
  }
});

test('a narrow or fractional column never jumps backward at the start of a drag',()=>{
  assert.equal(widthTransfer(36,120,0,48,48),0);
  assert.equal(widthTransfer(36,120,-10,48,48),0);
  assert.equal(widthTransfer(36,120,8,48,48),8);
  assert.equal(widthTransfer(75,60.5,100,48,48),12.5);
});
