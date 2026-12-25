import test from 'node:test';
import assert from 'node:assert/strict';
import { TestingController, isPublished, explorerVersion } from '../packages/vtsuite-testing-ui/src/controller.js';
import { makeSpecification, makeStep, type Publication } from '../packages/vtsuite-testing-ui/src/model.js';

function fixture(hash = 'reviewed') {
  const draft = { ...makeSpecification('m', '模式确认'), steps: [makeStep('VERDICT')],
    review_status: 'PENDING_REVIEW', revision: 'r1' };
  const publication = { specification_id: draft.specification_id, specification: draft, publication_revision: 1 };
  const releases: Publication[] = [];
  const preflight = { hash: 'reviewed', errors: [], warnings: [], frozen_steps: [] };
  const operations: string[] = [];
  const controller = new TestingController(async (_, method) => {
    if (method === 'test.spec.list') return { specifications: [draft] };
    if (method === 'test.publish.list') return { publications: releases.slice() };
    if (method === 'test.publish.review') return { preflight: { ...preflight, hash }, bindingMessage: 'bound-to-r1' };
    if (method === 'test.spec.diff') return { changes: [] };
    throw new Error(method);
  }, async (id, method, args) => {
    operations.push(method);
    assert.equal(id, 'm');
    assert.equal(args.bindingMessage, 'bound-to-r1');
    assert.equal(args.expectedRevision, draft.revision);
    releases.push({ specification_id: draft.specification_id, publication_revision: 1, source_revision: 'r1' });
    return { publication };
  });
  controller.selectModel('m');
  controller.patch({ draft, preflight, phase: 'review' });
  return { controller, draft, operations };
}

test('one approval publishes the reviewed revision once and refreshes both views without modifying the snapshot', async () => {
  const { controller, draft, operations } = fixture();
  await Promise.all([controller.publish(), controller.publish()]);
  const state = controller.getSnapshot();
  assert.equal(state.error, '');
  assert.deepEqual(operations, ['approvePublication']);
  assert.equal(state.preflight, undefined);
  assert.equal(state.publication?.publication_revision, 1);
  assert.equal(state.publication?.specification?.review_status, 'PENDING_REVIEW');
  assert.ok(isPublished(draft, state.publications));
  assert.ok(isPublished(state.listed[0], state.catalogPublications));
  assert.ok(!isPublished({ ...draft, revision: 'r2' }, state.catalogPublications));
  assert.ok(!isPublished({ ...draft, specification_id: 'other' }, state.catalogPublications));
});

test('live run updates preserve review of another specification and publication leaves the run selected', async () => {
  const { controller, draft, operations } = fixture();
  const run = { runId: 'active', specificationId: 'other', publicationRevision: 3,
    mode: 'EXECUTE' as const, status: 'RUNNING', steps: [], abnormals: [] };
  controller.started(run);
  const pending = controller.publish();
  const updated = { ...run, status: 'WAITING_CONFIRMATION' };
  controller.patch({ liveRuns: [updated] });
  await pending;
  const state = controller.getSnapshot();
  assert.deepEqual(operations, ['approvePublication']);
  assert.equal(state.phase, 'review');
  assert.equal(state.publication?.specification_id, draft.specification_id);
  assert.deepEqual(state.liveRuns, [updated]);
  assert.deepEqual(state.monitorTarget, { kind: 'live', runId: run.runId });
});

test('changed preflight or blocking errors cannot authorize a publication', async () => {
  const { controller, operations } = fixture('new');
  await controller.publish();
  assert.deepEqual(operations, []);
  assert.match(controller.getSnapshot().notice, /变化/);
  controller.patch({ preflight: { hash: 'new', errors: ['未选择遥测'], warnings: [], frozen_steps: [] } });
  await controller.publish();
  assert.deepEqual(operations, []);
});

test('review location preserves the unsaved step and clears when editing resumes', () => {
  const { controller, draft } = fixture();
  controller.patch({ dirty: true, draft: { ...draft, review_status: 'DRAFT' } });
  const stepId = draft.steps[0].step_id;
  controller.locate({ stepId, group: 'expectation', criterionIndex: 0 });
  assert.equal(controller.getSnapshot().phase, 'author');
  assert.equal(controller.getSnapshot().authorStepId, stepId);
  assert.equal(controller.getSnapshot().reviewTarget?.criterionIndex, 0);
  controller.update({ ...draft, name: '修改后' });
  assert.equal(controller.getSnapshot().reviewTarget, undefined);
  assert.equal(controller.getSnapshot().draft?.review_status, 'DRAFT');
});

test('revision from the monitor opens the source draft after fetching, preserving unsaved work until confirmed', async () => {
  const original = makeSpecification('m', '原始引用细则');
  const expanded = { ...original, name: '展开后' };
  const publication = { specification_id: original.specification_id, publication_revision: 2, specification: expanded,
    source_specification: original };
  const controller = new TestingController(async (_, method) => {
    if (method === 'test.publish.get') return { publication };
    if (method === 'test.spec.list') return { specifications: [{ ...original, revision: 'current' }] };
    if (method === 'test.publish.list') return { publications: [publication] };
    throw new Error(method);
  }, async () => { throw new Error('No operator action expected'); });
  controller.selectModel('m');
  controller.newDraft();
  const before = controller.getSnapshot().draft;
  let opened = false;
  await controller.reviseRun(original.specification_id, 2, () => { opened = true; });
  assert.equal(opened, true);
  assert.equal(controller.getSnapshot().draft, before);
  assert.ok(controller.getSnapshot().pendingNavigation);
  controller.getSnapshot().pendingNavigation!();
  const draft = controller.getSnapshot().draft!;
  assert.equal(draft.name, original.name);
  assert.equal(draft.revision, 'current');
  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(controller.getSnapshot().phase, 'author');
  assert.equal(draft.review_status, 'DRAFT');
});

test('explorer shows the matching published revision and separates new edits from it', () => {
  const { draft } = fixture();
  const source = { ...draft, version: '1.0' };
  const releases = [
    { specification_id: source.specification_id, publication_revision: 2, source_revision: source.revision },
    { specification_id: 'other', publication_revision: 3, source_revision: source.revision },
    { specification_id: source.specification_id, publication_revision: 1, source_revision: 'older' },
  ];
  assert.deepEqual(explorerVersion(source, releases, false), { revision: 2, status: 'APPROVED' });
  assert.deepEqual(explorerVersion(source, releases, true), { revision: 2, status: 'DRAFT' });
  assert.deepEqual(explorerVersion({ ...source, revision: 'new' }, releases, false), { revision: 2, status: 'PENDING_REVIEW' });
  assert.equal(explorerVersion(source, [], false).revision, undefined);
});

function pendingFixture(failure?: 'save' | 'refresh' | 'published') {
  const draft = { ...makeSpecification('m', '条件判读'), steps: [makeStep('VERDICT')],
    review_status: 'PENDING_REVIEW', revision: 'pending', folder: '工况A' };
  const old = { specification_id: draft.specification_id, publication_revision: 1,
    source_revision: failure === 'published' ? 'pending' : 'previous' };
  const saves: unknown[] = [], deletes: unknown[] = [];
  let listed = [draft];
  const controller = new TestingController(async (_, method, args) => {
    if (method === 'test.spec.list') {
      if (failure === 'refresh' && saves.length) throw Error('无法刷新');
      return { specifications: listed };
    }
    if (method === 'test.publish.list') return { publications: [old] };
    if (method === 'test.spec.saveDraft') {
      saves.push(args);
      if (failure === 'save') throw Error('版本冲突');
      listed = [{ ...draft, review_status: 'DRAFT', revision: 'back' }];
      return { specification: listed[0] };
    }
    if (method === 'test.spec.delete') {
      deletes.push(args);
      listed = [];
      return { deleted: true };
    }
    throw Error(method);
  }, async () => { throw Error('no operator activity'); });
  controller.selectModel('m');
  controller.patch({ phase: 'review', draft, listed, preflight: { hash: 'checked', errors: [], warnings: [], frozen_steps: [] } });
  return { controller, draft, saves, deletes, old };
}

test('return to author withdraws only the pending revision and allows immediate deletion without another edit', async () => {
  const { controller, draft, saves, deletes, old } = pendingFixture();
  await Promise.all([controller.returnToAuthor(), controller.returnToAuthor()]);
  const state = controller.getSnapshot();
  assert.deepEqual(saves, [{ specification: { ...draft, review_status: 'DRAFT' },
    specificationId: draft.specification_id, expectedRevision: 'pending' }]);
  assert.equal(state.phase, 'author');
  assert.equal(state.dirty, false);
  assert.equal(state.preflight, undefined);
  assert.equal(state.draft?.review_status, 'DRAFT');
  assert.equal(state.listed[0].revision, 'back');
  await controller.removeDraft(() => {}, state.listed[0]);
  assert.deepEqual(deletes, [{ specificationId: draft.specification_id, expectedRevision: 'back' }]);
  assert.deepEqual(controller.getSnapshot().catalogPublications, [old]);
});

test('locating a pending step preserves its editor target even when refreshing the directory fails', async () => {
  const { controller, draft } = pendingFixture('refresh');
  const stepId = draft.steps[0].step_id;
  await controller.locate({ stepId, group: 'expectation', criterionIndex: 0 });
  const state = controller.getSnapshot();
  assert.equal(state.authorStepId, stepId);
  assert.equal(state.reviewTarget?.criterionIndex, 0);
  assert.equal(state.draft?.revision, 'back');
  assert.equal(state.listed[0].review_status, 'DRAFT');
  assert.match(state.error, /无法刷新/);
});

test('failed withdrawal stays in review, and neither pending nor published sources can be directly deleted', async () => {
  for (const outcome of ['save', 'published'] as const) {
    const { controller, draft, saves, deletes } = pendingFixture(outcome);
    await controller.returnToAuthor();
    const state = controller.getSnapshot();
    assert.equal(state.draft, draft);
    assert.equal(state.phase, outcome === 'save' ? 'review' : 'author');
    if (outcome === 'save') assert.match(state.error, /版本冲突/);
    else assert.equal(saves.length, 0);
    await controller.removeDraft(() => assert.fail('should remain open'));
    assert.deepEqual(deletes, []);
    assert.match(controller.getSnapshot().error, outcome === 'save' ? /撤回/ : /发布/);
  }
});
