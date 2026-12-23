import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MonitorController } from '../../vtsuite-monitoring/src/controller.js';
import { DialogErrorContext, ProfileEditor, type Picker } from '../../vtsuite-monitoring/src/editor.js';
import { newProfile, newRule, persistableProfile } from '../../vtsuite-monitoring/src/model.js';
import type { MonitorRule } from './companion-monitoring.js';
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

type Selection = { limit: number; ids: string[]; done(rows: Json[] | null): void; title?: string };

export function ProcessRuleEditor({existing, definitions, validate, commit, close, remoteTelemetry}: {
  remoteTelemetry?: VTSuiteWorkbench['telemetrySelection'];
  existing?: MonitorRule; definitions: Json[]; validate(profile: Json): Promise<void>;
  commit(rule: Json): void; close(): void;
}) {
  // Detached from the monitoring library. Only a validated copy can leave this editor.
  const [controller] = useState(() => {
    const local = new MonitorController(async () => { throw new Error('请在细则中应用当前规则。'); });
    local.open(processDraft(existing));
    return local;
  });
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [selection, setSelection] = useState<Selection>();
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const cancel = () => { active.current = false; close(); };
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
  const apply = () => {
    const current = controller.getSnapshot();
    if (current.busy || current.browsing || current.editor?.criterion || current.editor?.boundary) return;
    const draft = current.editor!.profile;
    void controller.run('正在校验…', async () => {
      const profile = checkedProcessProfile(draft);
      await validate(profile);
      if (!active.current) return;
      if (controller.getSnapshot().editor?.profile !== draft) throw new Error('规则已修改，请重新应用。');
      commit(profile.groups[0].rules[0]);
    });
  };
  return <DialogErrorContext.Provider value={state.error}>
    <ProfileEditor controller={controller} state={state} picker={picker}
      single={{title: existing ? '编辑过程判读规则' : '新建过程判读规则', apply, cancel}}/>
    {selection && <TelemetryBrowser definitions={definitions} limit={selection.limit} title={selection.title}
      initialIds={selection.ids} onSelect={finish} onClose={() => finish(null)}/>}
  </DialogErrorContext.Provider>;
}
