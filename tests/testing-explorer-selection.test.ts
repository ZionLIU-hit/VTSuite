import assert from 'node:assert/strict';
import test from 'node:test';
import { selectSpec } from '../packages/vtsuite-testing-ui/src/spec-selection.js';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { makeSpecification } from '../packages/vtsuite-testing-ui/src/model.js';

test('explorer Ctrl toggles individual files, Shift follows visible order and keeps the anchor', () => {
  const ids = ['b','a','e','d','c'];
  let s = { ids: new Set<string>(), anchor: '' };
  for (const id of ['a','c','d','c']) s = selectSpec(ids, s, id, { ctrlKey:true });
  assert.deepEqual([...s.ids], ['a','d']);
  s = selectSpec(ids, s, 'e', { shiftKey:true });
  assert.deepEqual([...s.ids], ['e','d','c']);
  s = selectSpec(ids, s, 'd', { shiftKey:true });
  assert.deepEqual([...s.ids], ['d','c']);
  s = selectSpec(['a','c'], s, 'a', { shiftKey:true,ctrlKey:true });
  assert.deepEqual([...s.ids].sort(), ['a','c']);
});

async function setup() {
  const rows = ['A','B','C'].map(name => ({ ...makeSpecification('m',name), revision:name }));
  const log: string[] = [];
  const c = new TestingController(async (_,method,args) => {
    if (method==='test.spec.list') return { specifications:rows };
    if (method==='test.publish.list') return { publications:[] };
    log.push(method+' '+args.specificationId);
    return { specification:rows.find(s=>s.specification_id===args.specificationId) };
  }, async()=>({}));
  c.selectModel('m');
  await c.list('m');
  return { c,rows,log };
}
test('batch protects the entire selection from stale or pending deletes', async () => {
  const { c,rows,log }=await setup();
  c.patch({ listed:[rows[0],{...rows[1],review_status:'PENDING_REVIEW'}] });
  await c.batchSpecs(rows.slice(0,2),'delete','');
  assert.deepEqual(log,[]);
  assert.match(c.getSnapshot().error,/草稿/);
  await c.batchSpecs([{...rows[0],revision:'old'}],'move','A');
  assert.deepEqual(log,[]);
});
test('batch only changes selected rows with no implicit open', async () => {
  const { c,rows,log }=await setup();
  const selected=[rows[0],rows[2]];
  for (const operation of ['duplicate','move','delete'] as const) {
    await c.batchSpecs(selected,operation,'folder');
    assert.deepEqual(log.splice(0), selected.map(s=>'test.spec.'+operation+' '+s.specification_id));
    assert.equal(c.getSnapshot().draft,undefined);
  }
});
