import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { makeSpecification, makeStep, withSteps } from '../packages/vtsuite-testing-ui/src/model.js';
import { Review } from '../packages/vtsuite-testing-ui/src/review.js';

const draft = { ...withSteps(makeSpecification('m', '细则甲'), [{ ...makeStep('TEXT'), step_name: '测试步骤甲' }]), revision: 'r1' };
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
function fixture(wait?: Promise<void>) {
  const c = new TestingController(async (_, method) => {
    if (method === 'test.spec.get') { await wait; return { specification: draft }; }
    if (method === 'test.spec.list') return { specifications: [draft] };
    if (method === 'test.publish.list') return { publications: [] };
    throw new Error(method);
  }, async () => { throw new Error('No execution during browsing'); });
  c.selectModel('m');
  return c;
}

test('returning to the specification panel retains unsaved work and requires an explicit edit', async () => {
  const c = fixture();
  await tick();
  assert.equal(c.getSnapshot().authorEntry, undefined);
  c.open(draft.specification_id);
  await tick();
  assert.ok(c.getSnapshot().authorEntry);
  const step = draft.steps[0].step_id;
  c.update({ ...draft, name: '未保存的名称' });
  c.patch({ authorStepId: step });
  c.leaveAuthoring();
  const preview = c.getSnapshot();
  assert.equal(preview.authorEntry, undefined);
  assert.equal(preview.draft?.name, '未保存的名称');
  assert.equal(preview.dirty, true);
  assert.equal(preview.authorStepId, step);
  c.newDraft();
  assert.ok(c.getSnapshot().pendingNavigation);
  assert.equal(c.getSnapshot().authorEntry, undefined);
  c.patch({ pendingNavigation: undefined });
  c.open(draft.specification_id);
  assert.equal(c.getSnapshot().draft, preview.draft);
  assert.ok(c.getSnapshot().authorEntry);
  c.selectModel('other');
  c.selectModel('m');
  assert.equal(c.getSnapshot().authorEntry, undefined);
  assert.equal(c.getSnapshot().draft, preview.draft);
});

test('a delayed load after switching away does not reopen the editor', async () => {
  let resume!: () => void;
  const c = fixture(new Promise<void>(resolve => { resume = resolve; }));
  c.open(draft.specification_id);
  c.leaveAuthoring();
  resume();
  await tick();
  assert.equal(c.getSnapshot().draft?.specification_id, draft.specification_id);
  assert.equal(c.getSnapshot().authorEntry, undefined);
  c.open(draft.specification_id, 'review');
  c.leaveAuthoring();
  assert.equal(c.getSnapshot().phase, 'review');
  assert.equal(c.getSnapshot().authorEntry, undefined);
  c.newDraft();
  assert.ok(c.getSnapshot().authorEntry);
  assert.notEqual(c.getSnapshot().draft?.specification_id, draft.specification_id);
});

test('preview shows the preserved steps but authorizes no draft execution or approval', () => {
  const render = (published: boolean) => renderToStaticMarkup(React.createElement(Review, {
    browsing: true, specification: draft, dirty: !published, busy: false, publications: [],
    publication: published ? { specification_id: draft.specification_id, publication_revision: 1, specification: draft } : undefined,
    onAuthor() {}, onCheck() {}, onApprove() {}, onLaunch() {}, onSelectPublication() {},
  }));
  const html = render(false);
  assert.match(html, /细则预览.*只读.*未保存修改.*继续编辑.*测试步骤甲/s);
  assert.doesNotMatch(html, /重新预检|批准并固化发布|直接执行|加入测试序列/);
  assert.match(render(true), /加入测试序列.*直接执行/s);
});
