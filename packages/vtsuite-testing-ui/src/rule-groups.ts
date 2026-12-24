import { ungroupedId as ungroupedRuleId } from '../../vtsuite-monitoring/src/model.js';
import type { MonitorRule } from './companion-monitoring.js';
import { asJson, newId, type Json } from './model.js';
import type { StepSelection } from './step-selection.js';

export { ungroupedRuleId };
export type RuleGroupAction =
  | { kind: 'create'; name: string }
  | { kind: 'move'; groupId: string }
  | { kind: 'rename'; groupId: string; name: string }
  | { kind: 'shift'; groupId: string; direction: -1 | 1 }
  | { kind: 'dissolve'; groupId: string };

const rows = (group: Json): Json[] => Array.isArray(group.rules) ? group.rules : [];
function describe(group: Json, index: number) {
  const id = String(group.group_id || 'legacy-group-' + index);
  const name = String(group.name ?? '').trim();
  const grouped = !!name && name !== '未分组' && !id.startsWith(ungroupedRuleId)
    && !(id === 'referenced-rules' && name === '过程判读');
  return { id, name: grouped ? name : '未分组', grouped };
}

// A rule's groupName is its library origin. Only profile.groups owns local membership.
export function processRuleGroups(groups: Json[], rules: MonitorRule[]) {
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  return groups.map((group, index) => ({
    ...describe(group, index),
    rules: rows(group).flatMap(row => byId.get(String(row.rule_id)) ?? []),
  })).filter(group => group.rules.length);
}

export function changeRuleGroups(groups: Json[], rules: MonitorRule[], selection: StepSelection,
  action: RuleGroupAction, snapshot: Json) {
  const info = groups.map(describe);
  const groupId = action.kind === 'create' ? newId('group') : action.groupId;
  const index = info.findIndex(group => group.id === groupId);
  const next: Json[] = groups.map((group, i) => group.group_id && String(group.name ?? '').trim() ? group :
    { ...group, group_id: info[i].id, name: info[i].name });
  const checkedName = (value: string) => {
    const name = value.trim();
    if (!name) throw new Error('请输入分组名称。');
    if (name === '未分组' || info.some((group, i) => i !== index && rows(groups[i]).length && group.name === name))
      throw new Error('分组名称已存在，请使用其他名称。');
    return name;
  };
  const result = (target = groupId) => {
    const sources = { ...asJson(snapshot.sourceByRule) };
    const profileId = snapshot.profile_id ?? snapshot.profileId;
    if (profileId && !snapshot.profile) {
      for (const rule of rules) {
        sources[rule.id] ??= { profileId, profileName: rule.sourceName, groupName: rule.groupName };
      }
    }
    return { groups: next.filter(group => rows(group).length), sources, groupId: target };
  };
  // Separate runs of ungrouped rules can straddle a named group. The runtime
  // requires a distinct nonempty ID and name for every serialized group.
  const loose = (rules: Json[]) => ({
    group_id: next.some(g => g.group_id === ungroupedRuleId) ? newId(ungroupedRuleId) : ungroupedRuleId,
    name: '未分组', rules,
  });

  if (action.kind === 'create' || action.kind === 'move') {
    const release = groupId === ungroupedRuleId;
    if (action.kind === 'move' && index < 0 && !release) return;
    // Keep the original objects: inline validation tracks unsaved rules in a WeakSet.
    const moved: Json[] = [];
    let first = -1, at = 0;
    next.forEach((group, i) => {
      if (i === index || (release && !info[i].grouped)) return;
      const kept: Json[] = [];
      for (const row of rows(group)) {
        if (!selection.ids.has(String(row.rule_id))) { kept.push(row); continue; }
        if (first < 0) { first = i; at = kept.length; }
        moved.push(row);
      }
      if (kept.length !== rows(group).length) next[i] = { ...group, rules: kept };
    });
    if (!moved.length) return;
    if (action.kind === 'move' && !release) {
      next[index] = { ...next[index], rules: [...rows(next[index]), ...moved] };
      return result();
    }
    const created = action.kind === 'create'
      ? { group_id: groupId, name: checkedName(action.name), rules: moved } : loose(moved);
    const rest = rows(next[first]);
    if (!info[first].grouped && at > 0 && at < rest.length) {
      next.splice(first, 1, { ...next[first], rules: rest.slice(0, at) }, created, loose(rest.slice(at)));
    } else {
      next.splice(first + (at ? 1 : 0), 0, created);
    }
    return result(created.group_id);
  }

  if (!info[index]?.grouped) return;
  if (action.kind === 'rename') {
    const name = checkedName(action.name);
    if (info[index].name === name) return;
    next[index] = { ...next[index], name };
  } else if (action.kind === 'shift') {
    let to = index + action.direction;
    while (next[to] && !rows(next[to]).length) to += action.direction;
    if (!next[to]) return;
    [next[index], next[to]] = [next[to], next[index]];
  } else {
    next[index] = { ...next[index], ...loose(rows(next[index])) };
    return result(ungroupedRuleId);
  }
  return result();
}
