import React from 'react';
import { SecondsField } from './seconds-field.js';
import { asJson, summarizeExpectation, type Call, type EndStrategy, type Json, type Specification, type QueueItem } from './model.js';

export function hasEnabledMonitoring(snapshot?: Json) {
  const groups = asJson(snapshot?.profile).groups;
  return Array.isArray(groups) && groups.some(group => {
    const rules = asJson(group).rules;
    return Array.isArray(rules) && rules.some(rule => asJson(rule).enabled !== false);
  });
}

export function specificationEnd(spec: Specification, snapshot = spec.monitoring_snapshot, queued?: QueueItem): EndStrategy {
  const pure = !spec.steps?.length && hasEnabledMonitoring(snapshot);
  // A queue item records an independent operator choice. Old items defaulted to immediate.
  const saved = queued ? queued.endStrategy : spec.end_strategy ?? spec.endStrategy;
  if (saved && !(pure && saved.mode === 'IMMEDIATE')) {
    if (saved.mode === 'UNTIL_CONDITION' && !saved.criteriaGroup && saved.criteria_group)
      return {...saved, criteriaGroup:saved.criteria_group};
    return saved;
  }
  return { mode: pure || !queued && hasEnabledMonitoring(snapshot) ? 'MANUAL' : 'IMMEDIATE' };
}

export const durationSeconds = (value: EndStrategy) => value.durationSeconds ?? (value.durationMs ?? 60000) / 1000;
export const endNames = {
  IMMEDIATE:'步骤完成即结束', FIXED_DURATION:'继续监视指定时长', MANUAL:'手动结束监视', UNTIL_CONDITION:'满足条件后结束',
};
export function describeEnd(value: EndStrategy) {
  if (value.mode === 'UNTIL_CONDITION') {
    const timeout = endTimeoutMs(value);
    return (summarizeExpectation(value.criteriaGroup) || '待设置遥测条件') + (timeout ? ' · 上限 ' + timeout / 1000 + ' s' : '');
  }
  return value.mode === 'FIXED_DURATION' ? '继续监视 ' + durationSeconds(value) + ' s' : endNames[value.mode];
}

export function EndStrategyField({value, onChange, disabled, pure, condition}: {
  value: EndStrategy; onChange(value:EndStrategy):void; disabled?:boolean; pure?: boolean; condition?:EndStrategy;
}) {
  return <div className="vt-end-strategy">
    <label>结束方式<select aria-label="结束方式" disabled={disabled} value={value.mode} onChange={event => {
      const mode = event.target.value as EndStrategy['mode'];
      if (mode === 'UNTIL_CONDITION' && condition) onChange(condition);
      else onChange(mode === 'FIXED_DURATION' ? {mode, durationSeconds:60} : {mode});
    }}>
      {!pure && <option value="IMMEDIATE">{endNames.IMMEDIATE}</option>}
      <option value="FIXED_DURATION">{endNames.FIXED_DURATION}</option>
      <option value="MANUAL">{endNames.MANUAL}</option>
      {condition?.mode === 'UNTIL_CONDITION' && <option value="UNTIL_CONDITION">{endNames.UNTIL_CONDITION}</option>}
    </select></label>
    {value.mode === 'FIXED_DURATION' && <fieldset disabled={disabled}>
      <SecondsField label="时长" value={Math.round(durationSeconds(value) * 1000)} minimumMs={1} maximumMs={604800000}
        onChange={ms => onChange({mode:'FIXED_DURATION', durationSeconds:ms / 1000})}/>
    </fieldset>}
  </div>;
}

export const endTimeoutMs = (value:EndStrategy) =>
  value.timeoutSeconds != null ? Math.round(value.timeoutSeconds * 1000) : value.timeoutMs ?? 0;

// End triggers live outside the numbered command plan. The normal step preflight
// doesn't visit them, so validate against the same telemetry service before use.
export async function validateEnd(value:EndStrategy, call:Call) {
  if (value.mode !== 'UNTIL_CONDITION') return;
  const atoms = value.criteriaGroup?.atoms;
  if (!Array.isArray(atoms) || !atoms.length) throw new Error('结束步需要至少一条遥测条件。');
  const limit = endTimeoutMs(value);
  if (!Number.isFinite(limit) || limit < 0 || limit > 604800000) throw new Error('结束步等待上限应为 0 至 604800 秒。');
  for (const [i, criterion] of atoms.entries()) {
    const result = await call<{valid:boolean;error?:string}>('test.spec.validateCriterion', {criterion});
    if (!result.valid) throw new Error('结束步第 ' + (i + 1) + ' 条条件无效。' + (result.error || '请检查遥测标识和目标值。'));
  }
}
