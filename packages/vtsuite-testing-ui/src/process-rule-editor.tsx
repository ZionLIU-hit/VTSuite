import React, { useRef, useState, useSyncExternalStore } from 'react';
import { MonitorController } from '../../vtsuite-monitoring/src/controller.js';
import { DialogErrorContext, ProfileEditor, type Picker } from '../../vtsuite-monitoring/src/editor.js';
import { independent, newProfile, newRule, persistableProfile } from '../../vtsuite-monitoring/src/model.js';
import { summarizeMonitoringRules, type MonitorRule } from './companion-monitoring.js';
import type { Json } from '../../vtsuite-monitoring/src/model.js';
import type { VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';
import { TelemetryBrowser } from './telemetry-browser.js';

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
  for (const key of ['start','end']) {
    const field = rule.judgement_interval[key];
    if (field.type === 'CONDITION' && !field.criteria.length)
      throw new Error(key === 'start' ? '请配置开始条件。' : '请配置结束条件。');
  }
  return value;
}

// Newly inserted rows need validation even if the user never edits a field.
// Keep this bookkeeping outside the serialized draft and never write to the rule library.
const editedCopies = new WeakSet<Json>();
export function inlineRuleCopy(profile: Json) {
  const rule = {...profile.groups[0].rules[0]};
  delete rule._comparison;
  delete rule._changes;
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
  const edited = summarizeMonitoringRules(snapshot).filter(item => editedCopies.has(item.raw));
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

type Selection = { limit: number; ids: string[]; done(rows: Json[] | null): void; title?: string };

export function ProcessRuleEditor({existing, definitions, commit, remoteTelemetry, onSaveDraft, nameRef}: {
  onSaveDraft():void;
  nameRef?: React.Ref<HTMLInputElement>;
  remoteTelemetry?: VTSuiteWorkbench['telemetrySelection'];
  existing: MonitorRule; definitions: Json[];
  commit(rule: Json): void;
}) {
  // Nested condition dialogs keep their own drafts until the user confirms.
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
    commit(inlineRuleCopy(profile));
  }, [profile, commit]);
  const [selection, setSelection] = useState<Selection>();
  const picker: Picker = {
    definitions: () => definitions,
    browse: (limit, ids, done, title) => {
      if (remoteTelemetry?.remote) {
        const error = remoteTelemetry.browse({max:limit, ids, title: title || '选择监视遥测', allowEmpty: !title,
          completed: done, cancelled: () => done(null)});
        if (error) { done(null); controller.patch({error}); }
      } else if (!definitions.length) {
        done(null);
        controller.patch({error:'请先在遥测显示中加载协议。'});
      } else setSelection({limit, ids, done, title});
    },
  };
  const finish = (rows: Json[] | null) => {
    setSelection(undefined);
    selection?.done(rows);
  };
  return <DialogErrorContext.Provider value={state.error}>
    <ProfileEditor controller={controller} state={state} picker={picker}
      single={{nameRef, onSaveDraft}}/>
    {selection && <TelemetryBrowser definitions={definitions} limit={selection.limit} title={selection.title}
      initialIds={selection.ids} onSelect={finish} onClose={() => finish(null)}/>}
  </DialogErrorContext.Provider>;
}
