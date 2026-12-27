import { asJson, type Json } from './model.js';
import type { MonitorRule } from './companion-monitoring.js';
import { cloneProcessRule } from './process-rule-editor.js';
import { dropRows, moveRows, singleStep, type StepSelection } from './step-selection.js';

export type RuleAction = 'copy' | 'delete' | { direction: -1 | 1 } | { at: number };

export function changeProcessRules(groups: Json[], rules: MonitorRule[], selection: StepSelection,
  action: RuleAction, snapshot: Json, guards: Json[]) {
  const selected = rules.filter(rule => selection.ids.has(rule.id));
  if (!selected.length) return;
  const bindings = {...asJson(snapshot.phaseBindings)};
  const sources = { ...asJson(snapshot.sourceByRule) };
  const reports = { ...asJson(snapshot.reportByRule) };
  const rows: Json[][] = groups.map(g => Array.isArray(g.rules) ? g.rules.slice() : []);
  const positions = new Map<string, number>();
  rows.forEach((group, i) => group.forEach(rule => positions.set(String(rule.rule_id), i)));
  const result = (next: StepSelection, nextGuards = guards) => ({
    groups: groups.map((g, i): Json => ({ ...g, rules: rows[i] })),
    selection: next, guards: nextGuards, sources, reports, bindings,
  });

  if (action === 'delete') {
    const first = rules.indexOf(selected[0]);
    const kept = rules.filter(rule => !selection.ids.has(rule.id));
    rows.forEach((group, i) => { rows[i] = group.filter(rule => !selection.ids.has(String(rule.rule_id))); });
    for (const { id } of selected) { delete sources[id]; delete reports[id]; delete bindings[id]; }
    return result(singleStep(kept[Math.min(first, kept.length - 1)]?.id ?? ''),
      guards.filter(guard => !selection.ids.has(String(guard.rule_id))));
  }

  if (action === 'copy') {
    const names = new Set(rules.map(rule => rule.name.trim()));
    const ids = new Map<string, string>();
    const copies = selected.map(rule => {
      const copy = cloneProcessRule(rule);
      const base = rule.name.trim() + '（副本）';
      copy.name = base;
      for (let n = 2; names.has(copy.name); n++) copy.name = base + ' ' + n;
      names.add(copy.name);
      ids.set(rule.id, copy.rule_id);
      if (bindings[rule.id]) bindings[copy.rule_id] = structuredClone(bindings[rule.id]);
      sources[copy.rule_id] = structuredClone(sources[rule.id] ?? {
        profileId: snapshot.profile_id ?? snapshot.profileId, profileName: rule.sourceName, groupName: rule.groupName,
      });
      reports[copy.rule_id] = structuredClone(rule.report);
      return copy;
    });
    const last = selected[selected.length - 1].id;
    const target = rows[positions.get(last)!];
    target.splice(target.findIndex(r => r.rule_id === last) + 1, 0, ...copies);
    const copiedGuards = guards.flatMap(guard => {
      const id = ids.get(String(guard.rule_id));
      return id ? [{ ...structuredClone(guard), rule_id: id }] : [];
    });
    const active = ids.get(selection.active) ?? copies[0].rule_id;
    return result({ ids: new Set(ids.values()), active, anchor: ids.get(selection.anchor) ?? active },
      [...guards, ...copiedGuards]);
  }

  const key = (rule: MonitorRule) => rule.id;
  const ordered = 'at' in action ? dropRows(rules, selection, action.at, key)
    : moveRows(rules, selection, action.direction, key);
  if (ordered === rules) return;
  // Keep stationary rows in their groups. Only rows crossing a boundary change group.
  const groupOf = (r: MonitorRule) => positions.get(r.id)!;
  const upper = new Array<number>(ordered.length);
  let limit = groups.length - 1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (!selection.ids.has(ordered[i].id)) limit = groupOf(ordered[i]);
    upper[i] = limit;
  }
  rows.forEach(group => { group.length = 0; });
  let lower = 0;
  ordered.forEach((rule, i) => {
    lower = Math.max(lower, Math.min(upper[i], groupOf(rule)));
    rows[lower].push(rule.raw);
  });
  return result(selection);
}
