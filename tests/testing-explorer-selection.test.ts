import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpecGroups } from '../packages/vtsuite-testing-ui/src/spec-groups.js';
import { selectSpec } from '../packages/vtsuite-testing-ui/src/spec-selection.js';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { makeSpecification } from '../packages/vtsuite-testing-ui/src/model.js';

test('the specification explorer keeps all folders and published-only rows in one keyboard-scrollable list', async () => {
  const controller = new TestingController(async () => ({}), async () => ({}));
  const drafts = Array.from({ length: 100 }, (_, i) => ({
    item: { ...makeSpecification('m', '细则' + i), folder: i < 99 ? '单机/电源' : '' }, status: 'DRAFT',
  }));
  const html = renderToStaticMarkup(React.createElement(SpecGroups, {
    controller, state: controller.getSnapshot(), drafts, folders: ['单机/电源'],
    released: [{specification_id: 'published', publication_revision: 2, name: '仅发布细则'}],
    openMenu() {}, highlight: text => text, create() {}, queue() {}, activate() {},
  }));
  assert.match(html, /^<div class="vt-spec-groups"[^>]*tabindex="0"[^>]*>.*单机\/电源.*细则98.*未分类.*细则99.*仅发布细则/i);
  assert.equal(html.match(/class="vt-test-explorer-item"/g)?.length, 101);
  const css = await readFile(new URL('../packages/vtsuite-testing-ui/src/spec-menu.css', import.meta.url), 'utf8');
  assert.match(css, /\.vt-test-explorer\[aria-label="测试细则资源"\]\s*\{[^}]*flex-direction:\s*column[^}]*min-height:\s*0[^}]*overflow:\s*hidden/);
  assert.match(css, /\.vt-test-explorer > \.vt-spec-groups\s*\{[^}]*flex:\s*1 1 0[^}]*min-height:\s*0[^}]*overflow:\s*hidden auto/);
  assert.match(css, /\.vt-spec-actions\s*\{[^}]*position:\s*sticky/);
});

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
