import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpecialEditor } from '../packages/vtsuite-testing-ui/src/special-command-editor.js';
import { pendingStep, type PendingItem } from '../packages/vtsuite-telecommand-ui/src/pending.js';
import { checkSpecialCommands, specialPatch, specialDetails, type SpecialCommand } from '../packages/vtsuite-testing-ui/src/special-commands.js';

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
  assert.deepEqual(steps[0].payload, { dispatch_mode: 'FIXED', command_source: 'bin', bin_resource_id: 'resource1', target_type: 'dynamics', interface_id: '' });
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

const injection: SpecialCommand = { kind: 'parameter_injection', revision: 'table-1', items: [{
  field: { row: 1, code: '0F00', type: 'int16', name: '温度', little: true, unit: '℃', description: '',
    symbol: 'T', group: '', variable: '', options: [], initial: '' }, value: '-2',
}] };
const replacement: SpecialCommand = { kind: 'telemetry_replacement', rows: [
  { address: '0x101', length: '4', offset: '-2' }, { address: '0x102', length: '8', offset: '' },
] };

function specialPending(data: SpecialCommand) {
  const { parameters } = specialPatch({ header: 'AA' }, data);
  const item: PendingItem = {
    model: 'A', key: 'K', name: '测试', code: 'T', hash: 'hash', target: 'standard', size: 1, semantics: 'command_payload',
    source: { kind: 'command', protocolResourceId: 'P', protocolVersion: '1', commandId: 'T', parameters },
    specialSnapshot: data.kind === 'parameter_injection' ? { revision: data.revision, items: data.items } : { rows: data.rows, revision: '' },
  };
  return pendingStep(item);
}

test('special commands keep editable rows, automatic offsets and exact TC encoding through pending and JSON', () => {
  const c = controller();
  assert.deepEqual(c.addCommands([specialPending(injection), specialPending(replacement)]), { ok: true, count: 2 });
  const [a, b] = c.getSnapshot().draft!.steps.map(step => JSON.parse(JSON.stringify(step.payload)));
  assert.equal(a.command_source, 'protocol_command');
  assert.deepEqual(a.special_command, injection);
  assert.deepEqual(a.parameters, { header: 'AA', 参数注入数据: '0F00FEFF' });
  assert.deepEqual(specialDetails(a)?.rows, [{ name: '0F00 温度', value: '-2 ℃' }]);
  assert.deepEqual(b.special_command, replacement);
  assert.deepEqual(b.parameters, { header: 'AA', 遥测替换数据: 'E3020000010100000004FFFFFFFE000001020000000800000002' });
  assert.match(specialDetails(b)!.rows[1].value, /偏移 2（自动）/);
  b.special_command.rows[0].length = '6';
  assert.equal(specialDetails(b), undefined);
  assert.match(specialDetails(specialPatch(b.parameters, b.special_command))!.rows[1].value, /偏移 4（自动）/);
  a.special_command.items[0].value = '65536';
  assert.deepEqual(specialPatch(a.parameters, a.special_command).parameters, { header: 'AA', 参数注入数据: '' });
});

test('special snapshot and encoded command disagreements reject the entire transfer', () => {
  const c = controller();
  const result = c.addCommands([specialPending(injection), { ...specialPending(replacement), parameters: { 遥测替换数据: '00' } }]);
  assert.equal(result.ok, false);
  assert.equal(c.getSnapshot().draft, undefined);
});

test('special preflight inspects conditional branch snapshots as well as regular commands', () => {
  const step = makeStep('CONDITIONAL_SINGLE');
  const payload = specialPatch({}, replacement);
  step.payload = { conditional_branches: [{ branch_id: 'B', payload }] };
  assert.doesNotThrow(() => checkSpecialCommands([step]));
  payload.parameters['遥测替换数据'] = 'E300';
  assert.throws(() => checkSpecialCommands([step]), /第 1 步第 1 个分支专用参数与码字不一致/);
});

test('restored editor exposes named injection inputs and editable replacement entries without a live service', () => {
  const render = (data: SpecialCommand) => renderToStaticMarkup(createElement(SpecialEditor, {
    data, kind: data.kind, parameters: specialPatch({}, data).parameters,
    read: async () => { throw new Error('no remote request'); }, change() {},
  }));
  assert.match(render(injection), /温度 本次值/);
  const html = render(replacement);
  assert.match(html, /第 1 条地址/);
  assert.match(html, /自动 2/);
});

test('scene timing follows the frame sequence with a named route and no source target', () => {
  const c = controller();
  const interface_id = 'e57cebfe-fa55-4882-bb8d-664216e5558d';
  const scene_frame = {number:2, total:2, sha256:'b'.repeat(64)};
  assert.ok(c.addCommands([{ ...bin, target_type:undefined, interface_id, scene_frame }]).ok);
  const step = c.getSnapshot().draft!.steps[0];
  assert.equal(step.payload?.interface_id, interface_id);
  assert.equal(step.payload?.target_type, undefined);
  assert.equal(step.dispatch?.delay_ms, 5);
});
