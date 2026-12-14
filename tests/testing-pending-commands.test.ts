import assert from 'node:assert/strict';
import test from 'node:test';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { makeSpecification, makeStep, withSteps } from '../packages/vtsuite-testing-ui/src/model.js';

const controller = () => {
  const c = new TestingController(async (_model, method) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    throw new Error('Unexpected request ' + method);
  }, async () => { throw new Error('Unexpected authorization'); });
  c.selectModel('A');
  return c;
};
const bin = { model_id: 'A', display_name: '甲', command_source: 'bin', bin_resource_id: 'resource1', target_type: 'dynamics' };
const command = { model_id: 'A', display_name: '乙', command_source: 'protocol_command',
  protocol_resource_id: 'resource2', command_id: 'CMD-2', parameters: { value: [1, 2] } };

test('a pending list makes one draft edit, retaining order, duplicates and only authoring fields', () => {
  const c = controller();
  assert.deepEqual(c.commandDestination(), { modelId: 'A', newDraft: true, name: '指令测试细则', stepCount: 0 });
  let edits = 0;
  const off = c.subscribe(() => edits++);
  const row = structuredClone(command);
  const result = c.addCommands([{ ...bin, arbitrary: 'ignored' }, row, bin, row]);
  off();
  assert.equal(edits, 1);
  assert.deepEqual(result, { ok: true, count: 4 });
  const { draft, authorStepId, dirty, phase } = c.getSnapshot();
  assert.ok(draft && dirty);
  assert.equal(phase, 'author');
  const { steps } = draft;
  assert.equal(authorStepId, steps[0].step_id);
  assert.deepEqual(steps.map(s => s.step_name), ['甲', '乙', '甲', '乙']);
  assert.deepEqual(steps.map(s => s.sequence), [1, 2, 3, 4]);
  assert.equal(new Set(steps.map(s => s.step_id)).size, 4);
  assert.deepEqual(steps[0].payload, { dispatch_mode: 'FIXED', command_source: 'bin', bin_resource_id: 'resource1', target_type: 'dynamics' });
  row.parameters.value[0] = 9;
  assert.deepEqual(steps[1].payload?.parameters, { value: [1, 2] });
  assert.notEqual(steps[1].payload?.parameters?.value, steps[3].payload?.parameters?.value);
  c.undoCommands();
  assert.equal(c.getSnapshot().draft, undefined);
  assert.equal(c.getSnapshot().dirty, false);
});

test('append to a dirty draft, select the first added step, undo together and prevent undo after editing', () => {
  const c = controller();
  const old = withSteps(makeSpecification('A', '未保存草稿'), [makeStep('TEXT')]);
  c.patch({ draft: old, dirty: true, authorStepId: old.steps[0].step_id });
  assert.deepEqual(c.commandDestination(), { modelId: 'A', draftId: old.specification_id, newDraft: false, name: '未保存草稿', stepCount: 1 });
  assert.ok(c.addCommands([bin, command]).ok);
  assert.equal(c.getSnapshot().authorStepId, c.getSnapshot().draft!.steps[1].step_id);
  assert.deepEqual(c.getSnapshot().draft!.steps[0], old.steps[0]);
  c.undoCommands();
  assert.equal(c.getSnapshot().draft, old);
  assert.equal(c.getSnapshot().dirty, true);
  assert.equal(c.getSnapshot().authorStepId, old.steps[0].step_id);
  c.addCommands([bin, bin]);
  c.update({ ...c.getSnapshot().draft!, name: '编辑后' });
  c.undoCommands();
  assert.equal(c.getSnapshot().draft?.name, '编辑后');
  assert.equal(c.getSnapshot().draft?.steps.length, 3);
});

test('refuse entire batch on wrong model, bad reference, invalid target, blocked navigation or busy editor', () => {
  const c = controller();
  c.newDraft();
  const original = c.getSnapshot();
  for (const bad of [
    { ...bin, model_id: 'B' }, { ...bin, command_source: 'unknown' }, { ...bin, target_type: 'unknown' },
    { ...bin, bin_resource_id: ' ' }, { ...command, command_id: '' }, { ...command, protocol_resource_id: '' },
    { ...command, parameters: [] },
  ]) {
    const result = c.addCommands([bin, bad, command]);
    assert.ok(!result.ok);
    assert.match(result.error, /第 2 条/);
    assert.equal(c.getSnapshot(), original);
  }
  assert.equal(c.addCommands([]).ok, false);
  c.patch({ busy: true });
  assert.equal(c.addCommands([bin]).ok, false);
  c.patch({ busy: false, pendingNavigation() {} });
  assert.equal(c.addCommands([bin]).ok, false);
  assert.equal(c.getSnapshot().draft, original.draft);
});

test('release-only view is restored by undo and a model switch isolates the undo token', () => {
  const c = controller();
  const publication = { specification_id: 'old', publication_revision: 5 };
  c.patch({ publication, publications: [publication], phase: 'review', viewingRelease: true });
  assert.ok(c.addCommands([bin]).ok);
  assert.equal(c.getSnapshot().publication, undefined);
  c.selectModel('B');
  c.newDraft();
  const untouched = c.getSnapshot();
  c.undoCommands();
  assert.equal(c.getSnapshot(), untouched);
  c.selectModel('A');
  c.undoCommands();
  assert.equal(c.getSnapshot().phase, 'review');
  assert.equal(c.getSnapshot().publication, publication);
  assert.equal(c.getSnapshot().viewingRelease, true);
});

test('pending commands keep named interfaces without copying mutable addresses or falling back to a builtin', () => {
  const c = controller();
  const route = { interface_id: 'e57cebfe-fa55-4882-bb8d-664216e5558d', interface_name: '工位 B' };
  assert.ok(c.addCommands([{ ...bin, ...route, host: 'localhost', port: 3 }]).ok);
  const draft = c.getSnapshot().draft!;
  assert.deepEqual(draft.steps[0].payload, { dispatch_mode: 'FIXED', command_source: 'bin',
    bin_resource_id: 'resource1', target_type: 'dynamics', ...route });
  assert.ok(!c.addCommands([{ ...bin, ...route, interface_id: '' }]).ok);
  assert.equal(c.getSnapshot().draft, draft);
});
