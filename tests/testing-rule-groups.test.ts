import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeMonitoringRules } from '../packages/vtsuite-testing-ui/src/companion-monitoring.js';
import { insertProcessRule, validateInlineRules } from '../packages/vtsuite-testing-ui/src/process-rule-editor.js';
import { changeRuleGroups, processRuleGroups, ungroupedRuleId, type RuleGroupAction } from '../packages/vtsuite-testing-ui/src/rule-groups.js';
import type { Json } from '../packages/vtsuite-testing-ui/src/model.js';

const group = (group_id: string, name: string, ids: string) => ({
  group_id, name, rules: [...ids].map(rule_id => ({
    rule_id, name: rule_id, assertion: { criteria: [{ telemetry_id: 't-' + rule_id, criterion_id: 'c-' + rule_id }] },
  })),
});
const ids = (groups: Json[]) => summarizeMonitoringRules({ profile: { groups } }).map(r => r.id).join('');
const view = (groups: Json[]) => processRuleGroups(groups, summarizeMonitoringRules({ profile: { groups } }));
const change = (groups: Json[], action: RuleGroupAction, selected = '') => {
  const snapshot = { profile: { groups } };
  const selection = { ids: new Set(selected), active: selected[0] || '', anchor: selected.at(-1) || '' };
  return changeRuleGroups(groups, summarizeMonitoringRules(snapshot), selection, action, snapshot);
};

test('a group uses local membership in display order while retaining library sources, guards and reports', () => {
  const groups = [group('A', '供电', 'ABC'), group('B', '温控', 'DEF')];
  const source = { profileName: '另一准则', groupName: '原始分组', extra: true };
  const snapshot = {
    profile_id: 'linked', sourceByRule: { B: source }, reportByRule: { B: { plot: 'always' } },
    step_scoped_guards: [{ rule_id: 'D', start_step_id: 's1', end_step_id: 's2' }],
  };
  const original = structuredClone({ groups, snapshot });
  const rules = summarizeMonitoringRules(snapshot, [{ profile_id: 'linked', name: '原准则', groups }]);
  const selection = { ids: new Set(['D', 'B']), active: 'D', anchor: 'B' };
  const next = changeRuleGroups(groups, rules, selection, { kind: 'create', name: '  联合监视  ' }, snapshot)!;
  const after = summarizeMonitoringRules({ ...snapshot, sourceByRule: next.sources, profile: { groups: next.groups } });
  const created = processRuleGroups(next.groups, after).find(g => g.id === next.groupId)!;
  assert.equal(created.name, '联合监视');
  assert.deepEqual(created.rules.map(r => r.id), ['B', 'D']);
  assert.equal(created.rules[0].raw, groups[0].rules[1]);
  assert.equal(created.rules[1].raw, groups[1].rules[0]);
  assert.equal(created.rules[0].report.plot, 'always');
  assert.deepEqual(next.sources.B, source);
  assert.deepEqual(next.sources.D, { profileId: 'linked', profileName: '原准则', groupName: '温控' });
  assert.equal(created.rules[1].id, snapshot.step_scoped_guards[0].rule_id);
  assert.deepEqual({ groups, snapshot }, original);
});

test('grouping the middle of a default list and dissolving it preserve order without visible placeholder groups', () => {
  const groups = [group('referenced-rules', '过程判读', 'ABCDEF')];
  assert.equal(view(groups)[0].grouped, false);
  const made = change(groups, { kind: 'create', name: '记录' }, 'DCB')!;
  assert.equal(ids(made.groups), 'ABCDEF');
  assert.deepEqual(view(made.groups).map(g => g.grouped), [false, true, false]);
  const renamed = change(made.groups, { kind: 'rename', groupId: made.groupId, name: '供电' })!;
  assert.equal(view(renamed.groups)[1].name, '供电');
  const released = change(renamed.groups, { kind: 'dissolve', groupId: made.groupId })!;
  assert.equal(ids(released.groups), 'ABCDEF');
  assert.ok(view(released.groups).every(g => !g.grouped));
  assert.equal(new Set(released.groups.map(g => g.group_id)).size, released.groups.length);
  assert.ok(released.groups.every(g => g.group_id && g.name));
});

test('whole groups shift as blocks, explicit moves append in display order and leave existing members in place', () => {
  const groups = [group('a', '供电', 'ABC'), group('b', '温控', 'DE'), group('c', '姿态', 'FG')];
  const up = change(groups, { kind: 'shift', direction: -1, groupId: 'b' })!;
  assert.equal(ids(up.groups), 'DEABCFG');
  const down = change(up.groups, { kind: 'shift', direction: 1, groupId: 'b' })!;
  assert.deepEqual(down.groups, groups);
  const moved = change(groups, { kind: 'move', groupId: 'b' }, 'FDB')!;
  assert.equal(ids(moved.groups), 'ACDEBFG');
  assert.deepEqual(view(moved.groups)[1].rules.map(r => r.id), ['D','E','B','F']);
  const loose = change(moved.groups, { kind: 'move', groupId: ungroupedRuleId }, 'FB')!;
  assert.deepEqual(view(loose.groups).filter(g => !g.grouped).flatMap(g => g.rules.map(r => r.id)), ['B','F']);
  assert.equal(ids(groups), 'ABCDEFG');
});

test('invalid or stale actions never detach rules and unsaved rule validation remains active', async () => {
  const groups = [group('a', '供电', 'AB'), group('b', '温控', 'C')];
  assert.equal(change(groups, { kind: 'move', groupId: 'missing' }, 'B'), undefined);
  assert.equal(change(groups, { kind: 'move', groupId: 'a' }, 'AB'), undefined);
  assert.equal(change(groups, { kind: 'shift', direction: -1, groupId: 'a' }), undefined);
  assert.equal(change(groups, { kind: 'shift', direction: 1, groupId: 'b' }), undefined);
  assert.equal(change(groups, { kind: 'dissolve', groupId: 'missing' }), undefined);
  assert.throws(() => change(groups, { kind: 'rename', groupId: 'a', name: ' 温控 ' }), /已存在/);
  assert.throws(() => change(groups, { kind: 'create', name: '  ' }, 'AB'), /名称/);
  const inserted = insertProcessRule(groups, 'B');
  const moved = changeRuleGroups(inserted.groups, summarizeMonitoringRules({ profile: { groups: inserted.groups } }),
    { ids: new Set([inserted.rule.rule_id]), active: inserted.rule.rule_id, anchor: inserted.rule.rule_id },
    { kind: 'move', groupId: 'b' }, {})!;
  await assert.rejects(validateInlineRules({ profile: { groups: moved.groups } }, async () => {}), /新增判据/);
});

test('empty groups left by row deletions do not consume a group movement or block reusing a name', () => {
  const groups = [group('a', '供电', 'AB'), group('empty', '姿态', ''), group('b', '温控', 'C')];
  assert.deepEqual(view(groups).map(g => g.id), ['a', 'b']);
  const shifted = change(groups, { kind: 'shift', groupId: 'a', direction: 1 })!;
  assert.equal(ids(shifted.groups), 'CAB');
  const renamed = change(groups, { kind: 'rename', groupId: 'a', name: '姿态' })!;
  assert.deepEqual(view(renamed.groups).map(g => g.name), ['姿态', '温控']);
});
