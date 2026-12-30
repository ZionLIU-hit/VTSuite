import React, { useRef, useState, useSyncExternalStore } from 'react';
import { MonitorController } from '../../vtsuite-monitoring/src/controller.js';
import { DialogErrorContext, ProfileEditor, type Picker } from '../../vtsuite-monitoring/src/editor.js';
import { clearModeDrafts, plotReport, independent, newProfile, newRule, inlineCriterion, persistableProfile } from '../../vtsuite-monitoring/src/model.js';
import { summarizeMonitoringRules, type MonitorRule } from './companion-monitoring.js';
import type { Json } from '../../vtsuite-monitoring/src/model.js';
import { usePanelVisible } from '../../vtsuite-library-ui/src/retained-panel.js';
import type { processRuleBrowser } from './authoring-selection.js';

export function processDraft(existing?: MonitorRule) {
  const profile = newProfile();
  const rule = newRule();
  if (existing) {
    const source: Json = structuredClone(existing.raw);
    const interval = source.judgement_interval ?? {};
    const defaults = rule.judgement_interval;
    Object.assign(rule, source, {
      report: structuredClone(existing.report),
      timing: {...rule.timing, ...source.timing},
      assertion: {...rule.assertion, ...source.assertion},
      judgement_interval: {...defaults, ...interval,
        start: {...defaults.start, ...interval.start}, end: {...defaults.end, ...interval.end}},
    });
  }
  profile.groups[0].rules = [rule];
  return profile;
}

export function checkedProcessProfile(profile: Json) {
  const value = persistableProfile(profile);
  const rule = value.groups[0].rules[0];
  rule.name = String(rule.name ?? '').trim();
  if (!rule.name) throw new Error('请填写规则名称。');
  if (!rule.assertion.criteria.length) throw new Error('请在判读内容中新增判据。');
  const assertion = rule.assertion.criteria;
  const bad = assertion.findIndex((row:Json)=>row._editingCondition);
  if (bad>=0) throw new Error('判读内容第 '+(bad+1)+' 项，'+assertion[bad]._editingCondition);
  if (assertion.some((row:Json)=>row.op==='counter_delta') &&
      (assertion.length!==1 || rule.judgement_interval.requirement!=='HOLD'))
    throw new Error('相邻计数变化只支持持续监视下的单项判读。');
  for (const key of ['start','end']) {
    const field = rule.judgement_interval[key];
    const invalid = field.criteria.findIndex((row:Json) => row._editingCondition);
    if (invalid >= 0) {
      const label = key === 'start' ? '开始条件' : '结束条件';
      throw new Error(label + '第 ' + (invalid + 1) + ' 项，' + field.criteria[invalid]._editingCondition);
    }
    if (field.type === 'CONDITION' && !field.criteria.length)
      throw new Error(key === 'start' ? '请配置开始条件。' : '请配置结束条件。');
  }
  return value;
}

// Newly inserted rows need validation even if the user never edits a field.
// Keep this bookkeeping outside the serialized draft and never write to the rule library.
const editedCopies = new WeakSet<Json>();
export function inlineRuleCopy(profile: Json, definitions?: Json[]) {
  const rule = {...profile.groups[0].rules[0]};
  // Keep partial text such as "0." or "0x" editable in the controller.
  // Only touched conditions need normalization. Leave imported criteria intact.
  const record=rule.judgement_interval.requirement==='RECORD_CHANGES';
  rule.assertion={...rule.assertion,criteria:rule.assertion.criteria.map((row:Json)=>inlineCriterion(row,record,definitions))};
  rule.judgement_interval = {...rule.judgement_interval};
  for (const key of ['start','end']) {
    const field = rule.judgement_interval[key];
    const criteria=field.criteria.map((row:Json)=>inlineCriterion(row,false,definitions))
      .filter((row:Json)=>field.type==='CONDITION'||!row._editingCondition);
    rule.judgement_interval[key] = {...field, criteria};
  }
  clearModeDrafts(rule);
  if (rule.judgement_interval.requirement === 'PLOT_ONLY') rule.report = plotReport(rule.report, rule.assertion.criteria);
  editedCopies.add(rule);
  return rule;
}

export function cloneProcessRule(existing: MonitorRule) {
  // Normalize older snapshots before assigning independent rule and criterion IDs.
  const profile = processDraft(existing);
  profile.groups[0].rules[0] = independent(profile.groups[0].rules[0]);
  return inlineRuleCopy(profile);
}

export function insertProcessRule(groups:Json[], anchorId:string, before = false) {
  const rule = inlineRuleCopy(processDraft());
  const names = new Set<string>();
  let groupIndex = 0, at = 0;
  groups.forEach((group, i) => {
    if (!Array.isArray(group.rules)) return;
    group.rules.forEach((row:Json, j:number) => {
      names.add(String(row.name ?? '').trim());
      if (anchorId && row.rule_id === anchorId) { groupIndex = i; at = before ? j : j + 1; }
    });
  });
  const base = rule.name;
  for (let n = 2; names.has(rule.name); n++) rule.name = base + ' ' + n;
  const next = groups.slice();
  const group = next[groupIndex] ?? {group_id:'referenced-rules', name:'过程判读'};
  const rules = Array.isArray(group.rules) ? group.rules.slice() : [];
  rules.splice(at, 0, rule);
  next[groupIndex] = {...group, rules};
  return {groups:next, rule};
}

export async function validateInlineRules(snapshot: Json, validate:(profile:Json)=>Promise<void>) {
  const edited = summarizeMonitoringRules(snapshot).filter(({raw}) =>
    !!snapshot.phaseBindings?.[String(raw.rule_id)] || editedCopies.has(raw) ||
    (raw as Json).assertion?.criteria?.some((row:Json)=>row._editingCondition) || ['start','end'].some(key =>
      (raw as Json).judgement_interval?.[key]?.criteria?.some((row:Json) => row._editingCondition)));
  if (!edited.length) return;
  const profile = newProfile();
  profile.groups[0].rules = edited.map(item => {
    try {
      return checkedProcessProfile(processDraft(item)).groups[0].rules[0];
    } catch (e) {
      throw new Error('过程判读「' + (String(item.raw.name || '').trim() || '未命名规则') + '」' + (e instanceof Error ? e.message : String(e)));
    }
  });
  await validate(profile);
}

export function ProcessRuleEditor({existing, phaseBound, schedule, definitions, commit, browseRule, onSaveDraft, nameRef, offline}: {
  offline?:boolean;
  onSaveDraft():void;
  nameRef?: React.Ref<HTMLInputElement>;
  browseRule?: ReturnType<typeof processRuleBrowser>;
  phaseBound?: boolean;
  schedule?: React.ReactNode;
  existing: MonitorRule; definitions: Json[];
  commit(rule: Json): void;
}) {
  // The controller keeps in-progress field text while the specification holds normalized values.
  const [controller] = useState(() => {
    const local = new MonitorController(async () => { throw new Error('请在细则中保存草稿。'); });
    local.open(processDraft(existing));
    return local;
  });
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const profile = state.editor!.profile;
  const last = useRef(profile);
  React.useLayoutEffect(() => {
    if (last.current === profile) return;
    last.current = profile;
    commit(inlineRuleCopy(profile, offline ? undefined : definitions));
  }, [profile, commit, definitions, offline]);
  // Keep the draft controller mounted while the workbench detaches this panel.
  // Native dialogs can only reopen once the panel is back in the document.
  const visible = usePanelVisible();
  if (!visible) return null;
  const picker: Picker = {
    manual:offline,
    definitions: () => definitions,
    browse: (max, ids, done, title) => {
      controller.patch({error: ''});
      if (!browseRule) {
        done(null);
        controller.patch({error: '请先启用遥测显示。'});
        return;
      }
      const error = browseRule(max, ids, done, title);
      if (error) controller.patch({error});
    },
  };
  return <DialogErrorContext.Provider value={state.error}>
    <ProfileEditor controller={controller} state={state} picker={picker}
      single={{nameRef, onSaveDraft, phaseBound, schedule}}/>
  </DialogErrorContext.Provider>;
}
