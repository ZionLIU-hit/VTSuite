import assert from 'node:assert/strict';
import test from 'node:test';
import { listedDeletionBlock, TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { makeSpecification, makeStep, type Json, type Specification } from '../packages/vtsuite-testing-ui/src/model.js';

const sample = (id: string): Specification => ({
  ...makeSpecification('model', id), specification_id: id, revision: 'rev-' + id,
});

async function fixture(error = '') {
  const selected = sample('editing');
  const target = sample('target');
  const deletes: Json[] = [];
  let listed = [selected, target];
  const controller = new TestingController(async (_, method, args) => {
    if (method === 'test.spec.list') return { specifications: listed };
    if (method === 'test.publish.list') return { publications: [] };
    if (method === 'test.spec.delete') {
      deletes.push(args);
      if (error) throw new Error(error);
      listed = listed.filter(item => item.specification_id !== args.specificationId);
      return { deleted: true };
    }
    throw new Error('unexpected ' + method);
  }, async () => { throw new Error('unexpected authorization'); });
  controller.selectModel('model');
  await controller.list('model');
  controller.patch({ draft: selected, authorStepId: 'S', dirty: true });
  return { controller, selected, target, deletes };
}

test('context deletion targets the clicked revision and preserves a different unsaved draft', async () => {
  const { controller, selected, target, deletes } = await fixture();
  let closed = 0;
  await controller.removeDraft(() => closed++, target);
  const state = controller.getSnapshot();
  assert.deepEqual(deletes, [{ specificationId: 'target', expectedRevision: 'rev-target' }]);
  assert.equal(closed, 1);
  assert.equal(state.draft, selected);
  assert.equal(state.dirty, true);
  assert.equal(state.authorStepId, 'S');
  assert.deepEqual(state.listed, [selected]);
});

test('context deletion rejects wrong model, stale, dirty, in-review, published and locally referenced drafts', async () => {
  const { controller, selected, target, deletes } = await fixture();
  const state = controller.getSnapshot();
  assert.match(listedDeletionBlock(state, selected), /保存/);
  assert.match(listedDeletionBlock(state, { ...target, model_id: 'other' }), /刷新/);
  assert.match(listedDeletionBlock(state, { ...target, revision: 'old' }), /刷新/);
  assert.match(listedDeletionBlock({ ...state, listed: [{ ...target, review_status: 'PENDING_REVIEW' }] }, target), /送审/);
  const released = { specification_id: 'target', publication_revision: 1, source_revision: target.revision };
  assert.match(listedDeletionBlock({ ...state, catalogPublications: [released] }, target), /已发布/);
  const step = { ...makeStep('CALL'), payload: { call_specification_id: 'target' } };
  controller.update({ ...selected, steps: [step] });
  await controller.removeDraft(() => assert.fail('should remain open'), target);
  assert.equal(deletes.length, 0);
  assert.match(controller.getSnapshot().error, /引用/);
  controller.update({ ...selected, steps: [{ ...step, payload: { ...step.payload, publication_revision: 2 } }] });
  assert.equal(listedDeletionBlock(controller.getSnapshot(), target), '');
});

test('failed deletion keeps the target in the list and shows the backend reason', async () => {
  const { controller, selected, target } = await fixture('其他细则引用了目标');
  let closed = false;
  await controller.removeDraft(() => { closed = true; }, target);
  assert.equal(closed, false);
  assert.match(controller.getSnapshot().error, /引用/);
  assert.equal(controller.getSnapshot().draft, selected);
  assert.deepEqual(controller.getSnapshot().listed, [selected, target]);
});

test('new draft navigation is still guarded and deleting the open saved draft clears the editor', async () => {
  const { controller, selected } = await fixture();
  controller.newDraft();
  assert.ok(controller.getSnapshot().pendingNavigation);
  assert.equal(controller.getSnapshot().draft, selected);
  controller.patch({ pendingNavigation: undefined, dirty: false });
  await controller.removeDraft(() => {}, selected);
  assert.equal(controller.getSnapshot().draft, undefined);
  assert.equal(controller.getSnapshot().authorStepId, '');
});
