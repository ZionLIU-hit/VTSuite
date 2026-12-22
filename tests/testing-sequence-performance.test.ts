import test from 'node:test';
import assert from 'node:assert/strict';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { bindTestingAgent } from '../packages/vtsuite-testing-ui/src/agent-context.js';
import { activeCommandSource } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { makeSpecification, makeStep } from '../packages/vtsuite-testing-ui/src/model.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const draft = { ...makeSpecification('A', '离线模拟'), steps: [makeStep('COMMAND')] };
const check = { hash: 'preflight-1', errors: [], warnings: [], frozen_steps: [] };

test('sending a dirty sequence for review runs one preflight and never blocks on a second directory scan', async () => {
  const methods: string[] = [];
  let hold = false;
  let release!: () => void;
  const ctl = new TestingController(async (_, method, args) => {
    methods.push(method);
    if (method === 'test.spec.list') {
      if (hold) await new Promise<void>(resolve => { release = resolve; });
      return { specifications: [] };
    }
    if (method === 'test.publish.list') return { publications: [] };
    if (method === 'test.spec.saveDraft') return { specification: { ...draft, revision: 'saved' } };
    if (method === 'test.spec.submitReview') {
      assert.equal(args.expectedRevision, 'saved');
      return { specification: { ...draft, revision: 'submitted', review_status: 'PENDING_REVIEW' } };
    }
    if (method === 'test.spec.preflight') {
      assert.equal(args.expectedRevision, 'submitted');
      return { preflight: check };
    }
    throw Error('unexpected request ' + method);
  }, async () => { throw Error('no operator actions'); });
  ctl.selectModel('A');
  await tick();
  methods.length = 0;
  hold = true;
  ctl.patch({ draft, dirty: true });
  const submitted = ctl.sendReview();
  await tick();
  try {
    assert.equal(ctl.getSnapshot().busy, false);
    assert.equal(ctl.getSnapshot().phase, 'review');
    assert.equal(ctl.getSnapshot().preflight, check);
    assert.equal(ctl.getSnapshot().error, '');
  } finally { release?.(); }
  await submitted;
  await tick();
  // An empty response from the delayed catalog scan cannot close the review.
  assert.equal(ctl.getSnapshot().draft?.revision, 'submitted');
  assert.equal(ctl.getSnapshot().preflight, check);
  assert.deepEqual(methods, ['test.spec.saveDraft', 'test.spec.submitReview', 'test.spec.preflight', 'test.spec.list', 'test.publish.list']);
});

test('review first renders with the submitted preflight and retries never flash an unchecked table', async () => {
  let finish!: (response: object) => void;
  const submitted = { ...draft, revision: 'rev', review_status: 'PENDING_REVIEW' };
  const ctl = new TestingController(async (_, method) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    if (method === 'test.spec.submitReview') return { specification: submitted };
    if (method === 'test.spec.preflight') return new Promise<object>(resolve => { finish = resolve; });
    throw Error('unexpected request ' + method);
  }, async () => { throw Error('no operator actions'); });
  ctl.selectModel('A');
  ctl.patch({ phase: 'author', draft: { ...draft, revision: 'saved' } });
  const seen: (string | undefined)[] = [];
  const locks: boolean[] = [];
  ctl.subscribe(() => {
    const state = ctl.getSnapshot();
    if (state.phase === 'review') {
      seen.push(state.preflight?.hash);
      locks.push(state.busy);
    }
  });
  const review = ctl.sendReview();
  await tick();
  assert.equal(ctl.getSnapshot().phase, 'author');
  assert.equal(ctl.getSnapshot().draft?.revision, 'saved');
  assert.ok(ctl.getSnapshot().authorEntry);
  assert.equal(ctl.getSnapshot().busy, true);
  finish({ preflight: check });
  await review;
  assert.equal(locks[0], false, 'review must first appear with its controls enabled');
  assert.equal(ctl.getSnapshot().draft, submitted);
  const retry = ctl.check();
  await tick();
  assert.equal(ctl.getSnapshot().busy, true);
  assert.equal(ctl.getSnapshot().preflight, check);
  finish({ preflight: { ...check, hash: 'updated' } });
  await retry;
  assert.deepEqual([...new Set(seen)], [check.hash, 'updated']);
  assert.equal(locks[seen.indexOf('updated')], false);
});

test('failed preflight keeps the submitted revision for retry and invalidates old checks', async () => {
  const submitted = { ...draft, revision: 'rev', review_status: 'PENDING_REVIEW' };
  let attempts = 0;
  const ctl = new TestingController(async (_, method, args) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    if (method === 'test.spec.submitReview') return { specification: submitted };
    if (method === 'test.spec.preflight') {
      assert.equal(args.expectedRevision, 'rev');
      if (!attempts++) throw Error('预检失败');
      return { preflight: check };
    }
    throw Error('unexpected request ' + method);
  }, async () => { throw Error('no operator actions'); });
  ctl.selectModel('A');
  ctl.patch({ phase: 'author', draft: { ...draft, revision: 'saved' }, preflight: check });
  await ctl.sendReview();
  const state = ctl.getSnapshot();
  assert.equal(state.phase, 'review');
  assert.equal(state.draft, submitted);
  assert.equal(state.busy, false);
  assert.equal(state.preflight, undefined);
  assert.equal(state.error, '预检失败');
  await ctl.check();
  assert.equal(ctl.getSnapshot().preflight, check);
});

test('only an attached Agent requests the diff and stale results cannot appear against an edited sequence', async t => {
  let resolve!: (result: object) => void;
  let reads = 0;
  const ctl = new TestingController(async (_, method, args) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    if (method === 'test.ui.context') return {};
    if (method === 'test.spec.diff') {
      assert.equal(args.expectedRevision, 'r1');
      reads++;
      return new Promise<object>(done => { resolve = done; });
    }
    throw Error(method);
  }, async () => { throw Error('no operator actions'); });
  ctl.selectModel('A');
  ctl.patch({ phase: 'review', draft: { ...draft, revision: 'r1' }, preflight: check });
  assert.equal(reads, 0);
  t.after(bindTestingAgent(ctl, 'A', 'session'));
  ctl.patch({ notice: 'updated' });
  assert.equal(reads, 1);
  ctl.update({ ...draft, name: '修改后' });
  resolve({ changes: [{ path: 'old' }] });
  await tick();
  assert.equal(ctl.getSnapshot().diff, undefined);
});

test('repeated selection snapshots avoid rescanning 5000 BIN ids but still track protocol and catalog changes', () => {
  let reads = 0;
  const bins = Array.from({ length: 5000 }, (_, id) => ({ get resourceId() { reads++; return String(id); } }));
  const state = { modelId: 'A', protocol: { resourceId: 'P', version: 'v1', file: { name: 'P.json' } }, bins, binTotal: bins.length };
  const selection = { subscribe: () => () => {}, getSnapshot: () => state };
  const first = activeCommandSource(selection, 'A');
  for (let i = 0; i < 100; i++) assert.equal(activeCommandSource(selection, 'A'), first);
  assert.equal(reads, 5000);
  state.protocol.version = 'v2';
  const second = activeCommandSource(selection, 'A');
  assert.notEqual(second, first);
  state.bins = [{ resourceId: 'replacement' }, ...bins.slice(1)];
  assert.notEqual(activeCommandSource(selection, 'A'), second);
  assert.equal(activeCommandSource(selection, 'B'), '');
});
