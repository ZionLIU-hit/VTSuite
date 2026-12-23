import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { Running } from '../packages/vtsuite-testing-ui/src/running.js';
import { makeSpecification, makeStep, type Run } from '../packages/vtsuite-testing-ui/src/model.js';

test('missing publication restores only an unsaved draft and never reinserts a release', async () => {
  const original = { ...makeSpecification('m', '归档原始细则'), steps: [makeStep('VERDICT')], review_status: 'DRAFT' };
  const latest = { specification_id: original.specification_id, publication_revision: 3 };
  const calls: string[] = [];
  const controller = new TestingController(async (_, method, args) => {
    if (method === 'test.spec.list') return { specifications: [{ ...original, revision: 'current' }] };
    if (method === 'test.publish.list') return { publications: [latest] };
    calls.push(method);
    assert.equal(method, 'test.record.draft');
    assert.deepEqual(args, { runId: 'old-run', specificationId: original.specification_id, publicationRevision: 2 });
    return { draft: original };
  }, async () => { throw Error('no operator action'); });
  controller.selectModel('m');
  await controller.list('m');
  controller.newDraft();
  const before = controller.getSnapshot().draft;
  let opened = false;
  await controller.reviseRun(original.specification_id, 2, () => { opened = true; }, 'old-run');
  assert.equal(opened, true);
  assert.equal(controller.getSnapshot().draft, before);
  controller.getSnapshot().pendingNavigation!();
  const state = controller.getSnapshot();
  assert.equal(state.draft?.name, original.name);
  assert.equal(state.draft?.revision, 'current');
  assert.equal(state.draft?.review_status, 'DRAFT');
  assert.equal(state.dirty, true);
  assert.equal(state.preflight, undefined);
  assert.equal(state.publication, undefined);
  assert.deepEqual(state.publications, [latest]);
  assert.deepEqual(calls, ['test.record.draft']);
});

test('an archived run enables revision but cannot launch a removed version', () => {
  const initialRun: Run = { runId: 'old-run', status: 'FAIL', name: '示例', specificationId: 'spec', publicationRevision: 2,
    mode: 'EXECUTE', abnormals: [], steps: [{ stepId: 'step', name: '检查', status: 'FAIL', phase: 'DISPATCH' }] };
  const render = (version: number) => renderToStaticMarkup(React.createElement(Running, {
    initialRun, catalog: [{ specification_id: 'spec', publication_revision: version }], modelId: 'demo',
    call: async () => { throw Error('unexpected call'); }, confirmStep: async () => { throw Error('unexpected confirmation'); },
    onReviseSpec() {}, onLaunchPublication() {},
  }));
  const removed = render(3);
  assert.match(removed, /发布版本已不存在/);
  assert.match(removed, /value="revise">修订细则/);
  assert.match(removed, /value="full" disabled=""/);
  assert.match(removed, /value="failed" disabled=""/);
  const present = render(2);
  assert.doesNotMatch(present, /发布版本已不存在/);
  assert.match(present, /value="full">同版本全量回归/);
  assert.match(present, /value="failed">仅复测失败步骤/);
});
