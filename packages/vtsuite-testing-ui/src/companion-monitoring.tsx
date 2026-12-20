import React from 'react';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import { ExpectationEditor, RowEditor, useCriterionRowEditor, type TelemetryPicker } from './step-editor.js';
import { EditorCard, GroupOptions, Timing } from './editor-card.js';
import { formatSeconds } from './duration.js';
import { SecondsField } from './seconds-field.js';
import { SelectField, TextField } from './components.js';
import { asJson, newId, telemetryIdentity, type Atom, type Expectation, type Json, type Specification, type Step } from './model.js';

export type MonitorRule = {
  id: string; label: string; name: string; enabled: boolean; report: ReportOptions;
  summary: string; requirement: string; action: string; raw: Json;
};
type Guard = { index: number; ruleId: string; violationAction: string };
type Stage = { start: string; end: string; guards: Guard[] };

const OP_SYMBOLS: Record<string, string> = {
  equal: '=', not_equal: '≠',
  greater: '>', greater_than: '>',
  greater_equal: '≥', greater_or_equal: '≥',
  less: '<', less_than: '<',
  less_equal: '≤', less_or_equal: '≤',
  between: '∈', in_range: '∈',
  outside: '∉', out_of_range: '∉',
  approximately_equal: '≈', approximately_not_equal: '≉',
  enum_equal: '= 枚举', counter_delta: 'Δ =', counter_increment: 'Δ =',
};
export const REQ_LABELS: Record<string, string> = {
  HOLD: '持续监视', REACH: '区间达标', SINGLE: '单次判读', RECORD_CHANGES: '仅记录变化',
};
export const ACTION_LABELS: Record<string, string> = {
  ALARM: '告警', ABORT_TEST: '急停', PROMPT: '提示', LOG: '条件记录',
};

const LEGACY_TO_ATOM_OP: Record<string, string> = {
  greater_than: 'greater',
  greater_or_equal: 'greater_equal',
  less_than: 'less',
  less_or_equal: 'less_equal',
  in_range: 'between',
  out_of_range: 'outside',
  counter_delta: 'counter_increment',
};

function criterionToAtom(c: Json): Atom {
  const rawOp = String(c.op ?? c.operator ?? 'equal');
  const op = LEGACY_TO_ATOM_OP[rawOp] ?? rawOp;
  const valueSource = c.value_source === 'RAW' ? 'RAW' : 'ENGINEERING';
  const telemetryId = String(c.telemetry_id ?? c.telemetry_name ?? '');
  const atom: Atom = {
    kind: 'STRUCTURED',
    telemetry_ref: telemetryId,
    op,
    value_source: valueSource,
    ...(c.criterion_id ? { _criterion_id: String(c.criterion_id) } : {}),
  };
  if (op === 'between' || op === 'outside') {
    const lo = c.lower ?? c.range_min;
    const hi = c.upper ?? c.range_max;
    if (lo !== undefined) atom.lower = lo as number | string;
    if (hi !== undefined) atom.upper = hi as number | string;
    if (c.raw_lower !== undefined) atom.raw_lower = String(c.raw_lower);
    if (c.raw_upper !== undefined) atom.raw_upper = String(c.raw_upper);
  } else if (op === 'counter_increment') {
    const inc = Number(c.value ?? c.target_value ?? 1);
    const val = Number.isFinite(inc) && inc >= 1 ? inc : 1;
    atom.increment = val;
    atom.counter_increment = val;
  } else {
    const val = c.value ?? c.target_value;
    if (val !== undefined) atom.value = val as number | string;
    if (c.raw_target !== undefined) atom.raw_target = String(c.raw_target);
  }
  if (c.tolerance_mode && c.tolerance_mode !== 'none') atom.tolerance_mode = String(c.tolerance_mode);
  if (c.absolute_tolerance !== undefined) atom.absolute_tolerance = Number(c.absolute_tolerance);
  if (c.relative_tolerance !== undefined) atom.relative_tolerance = Number(c.relative_tolerance);
  return atom;
}

function atomToCriterion(atom: Atom, recordChanges = false): Json {
  const ref = telemetryIdentity(atom);
  const criterionId = typeof atom._criterion_id === 'string' && atom._criterion_id ? atom._criterion_id : newId('crit');
  if (recordChanges) {
    return {
      criterion_id: criterionId,
      telemetry_id: ref.telemetryId,
    };
  }
  const rawOp = atom.op ?? 'equal';
  const op = rawOp === 'counter_increment' ? 'counter_delta' : rawOp;
  const valueSource = atom.value_source === 'RAW' ? 'RAW' : 'ENGINEERING';
  const criterion: Json = {
    criterion_id: criterionId,
    telemetry_id: ref.telemetryId,
    op,
    value_source: valueSource,
  };
  if (op === 'between' || op === 'outside') {
    if (valueSource === 'RAW') {
      criterion.raw_lower = String(atom.raw_lower ?? atom.lower ?? '');
      criterion.raw_upper = String(atom.raw_upper ?? atom.upper ?? '');
    } else {
      if (atom.lower !== undefined && atom.lower !== '') {
        const lo = Number(atom.lower);
        criterion.lower = Number.isFinite(lo) ? lo : atom.lower;
      }
      if (atom.upper !== undefined && atom.upper !== '') {
        const hi = Number(atom.upper);
        criterion.upper = Number.isFinite(hi) ? hi : atom.upper;
      }
    }
  } else if (op === 'counter_delta') {
    const inc = Number(atom.increment ?? atom.counter_increment ?? 1);
    criterion.value = Number.isFinite(inc) && inc >= 0 ? inc : 1;
    criterion.delta_operator = 'equal';
    criterion.counter = { reset_policy: 'REBASE', wrap_bits: 0 };
  } else {
    if (valueSource === 'RAW') {
      criterion.raw_target = String(atom.raw_target ?? atom.value ?? '');
    } else if (atom.value !== undefined && atom.value !== '') {
      const num = Number(atom.value);
      criterion.value = Number.isFinite(num) ? num : atom.value;
    }
  }
  if (op === 'approximately_equal') {
    criterion.tolerance_mode = atom.tolerance_mode || 'absolute';
    if (atom.absolute_tolerance !== undefined) criterion.absolute_tolerance = atom.absolute_tolerance;
    if (atom.relative_tolerance !== undefined) criterion.relative_tolerance = atom.relative_tolerance;
  }
  return criterion;
}

function criteriaGroupToExpectation(group: Json, report?: ReportOptions): Expectation {
  const criteria = Array.isArray(group.criteria) ? group.criteria.map(asJson) : [];
  return {
    mode: 'STRUCTURED',
    logic: group.logic === 'OR' ? 'OR' : 'AND',
    atoms: criteria.map(criterionToAtom),
    ...(report ? { report } : {}),
  };
}

function expectationToCriteriaGroup(exp: Expectation, extra?: Json, recordChanges = false): Json {
  return {
    ...extra,
    logic: exp.logic === 'OR' ? 'OR' : 'AND',
    criteria: (exp.atoms ?? []).filter(a => a.kind !== 'FORMULA').map(a => atomToCriterion(a, recordChanges)),
  };
}

function summarizeMonitorRule(rule: Json): string {
  const assertion = asJson(rule.assertion);
  const criteria = Array.isArray(assertion.criteria) ? assertion.criteria.map(asJson) : [];
  if (!criteria.length) return '未配置判据';
  const recordChanges = asJson(rule.judgement_interval).requirement === 'RECORD_CHANGES';
  const parts = criteria.map(c => {
    const tm = String(c.telemetry_name || c.telemetry_id || '未选遥测');
    if (recordChanges) return tm;
    const op = String(c.op ?? c.operator ?? 'equal');
    const sym = OP_SYMBOLS[op] ?? op;
    if (op === 'in_range' || op === 'between' || op === 'out_of_range' || op === 'outside') {
      const lo = c.value_source === 'RAW' ? (c.raw_lower ?? c.lower ?? '?') : (c.lower ?? c.range_min ?? '?');
      const hi = c.value_source === 'RAW' ? (c.raw_upper ?? c.upper ?? '?') : (c.upper ?? c.range_max ?? '?');
      return `${tm} ${op === 'in_range' || op === 'between' ? '∈' : '∉'} [${lo}, ${hi}]`;
    }
    const val = c.value_source === 'RAW' ? (c.raw_target ?? c.value ?? '待设') : (c.value ?? c.target_value ?? '待设');
    return `${tm} ${sym} ${val}`;
  });
  return parts.join(assertion.logic === 'OR' ? ' 或 ' : ' ， ');
}

export function createBlankMonitorRule(index: number): Json {
  return {
    rule_id: newId('rule'),
    name: `过程判读 ${index}`,
    enabled: true,
    severity: 'WARNING',
    alarm_action: 'ALARM',
    alarm_direction: 'WHEN_FALSE',
    judgement_interval: {
      requirement: 'HOLD',
      start: { type: 'IMMEDIATE', entry_window_ms: 0, logic: 'AND', criteria: [] },
      end: { type: 'SESSION_END', logic: 'AND', criteria: [] },
    },
    assertion: {
      logic: 'AND',
      criteria: [],
    },
    timing: {
      start_delay_ms: 0,
      continuous_satisfaction_ms: 0,
      abnormal_confirm_ms: 0,
      recovery_confirm_ms: 0,
    },
  };
}

export function companionMonitoring(spec: Specification, profiles: Json[]) {
  const snapshot = asJson(spec.monitoring_snapshot);
  const embedded = asJson(snapshot.profile);
  const hasEmbedded = Object.keys(embedded).length > 0;
  const profileId = String(snapshot.profile_id ?? snapshot.profileId ?? '');
  const profile = hasEmbedded ? embedded : profiles.find(item => item.profile_id === profileId);
  const profileOptions: [string, string][] = profiles.flatMap(item => typeof item.profile_id === 'string'
    ? [[item.profile_id, String(item.name || item.profile_id)] as [string, string]] : []);
  if (hasEmbedded) profileOptions.unshift(['__embedded__', String(embedded.name || '内嵌过程判读')]);
  const rules: MonitorRule[] = (Array.isArray(profile?.groups) ? profile.groups.map(asJson) : []).flatMap(group =>
    (Array.isArray(group.rules) ? group.rules.map(asJson) : []).flatMap(rule => {
      if (typeof rule.rule_id !== 'string' || !rule.rule_id) return [];
      const req = String(asJson(rule.judgement_interval).requirement ?? 'HOLD');
      const action = String(rule.alarm_action ?? 'ALARM');
      const name = String(rule.name || rule.rule_id);
      return [{
        id: rule.rule_id,
        name,
        label: [group.name, name].filter(Boolean).join(' / '),
        enabled: rule.enabled !== false,
        report: asJson(asJson(snapshot.reportByRule)[rule.rule_id] ?? rule.report),
        summary: summarizeMonitorRule(rule),
        requirement: req,
        action,
        raw: rule,
      }];
    }));
  const guardRecords = Array.isArray(snapshot.step_scoped_guards) ? snapshot.step_scoped_guards.map(asJson) : [];
  const stages = new Map<string, Stage>();
  const scopedRules = new Set<string>();
  guardRecords.forEach((record, index) => {
    const start = String(record.start_step_id ?? '');
    const end = String(record.end_step_id ?? '');
    const ruleId = String(record.rule_id ?? '');
    const key = JSON.stringify([start, end]);
    const stage = stages.get(key) ?? { start, end, guards: [] };
    stage.guards.push({ index, ruleId, violationAction: String(record.violation_action ?? 'ALARM') });
    stages.set(key, stage);
    scopedRules.add(ruleId);
  });
  return {
    snapshot, profileOptions, guardRecords, rules,
    stages: [...stages.values()],
    globalRules: rules.filter(rule => rule.enabled && !scopedRules.has(rule.id)),
    profileValue: hasEmbedded ? '__embedded__' : profileId,
    profileLabel: String(profile?.name || (hasEmbedded ? '内嵌过程判读' : profileId)),
    profileResolved: !!profile,
  };
}

type Monitoring = ReturnType<typeof companionMonitoring>;
type ReportProps = {
  browse?: TelemetryPicker;
  onReportChange(ruleId: string, report: ReportOptions): void;
};

// The same rule can run in several disjoint stages. Its report settings are shared across those cycles.
function MonitorReports({ rules, browse, onReportChange }: ReportProps & { rules: MonitorRule[] }) {
  const [selected, setSelected] = React.useState('');
  const rule = rules.find(r => r.id === selected) ?? rules[0];
  if (!rule) return null;
  return <ReportSettings scope={rule.id} browse={browse} value={rule.report}
    onChange={report => onReportChange(rule.id, report)}>
    {rules.length > 1 && <SelectField label="监视规则" value={rule.id}
      options={rules.map(r => [r.id, r.label])} onChange={setSelected}/>}
  </ReportSettings>;
}

function severityForAction(action: string): string {
  if (action === 'ABORT_TEST') return 'CRITICAL';
  if (action === 'PROMPT' || action === 'LOG') return 'INFO';
  return 'WARNING';
}

export function GlobalMonitoring({
  addStage, unplaced, monitoring, warning, open, busy, feedback, definitions = [],
  activeRuleId, selectProfile, updateWarning, onAddInlineRule, onUpsertInlineRule, onClose, children, browse, onReportChange,
}: ReportProps & {
  addStage?: React.ReactNode; unplaced: number; monitoring: Monitoring; warning: Specification['telemetry_interruption_warning'];
  open: boolean; busy: boolean; feedback: string; definitions?: Json[];
  activeRuleId?: string;
  selectProfile(id: string): void;
  updateWarning(value: NonNullable<Specification['telemetry_interruption_warning']>): void;
  onAddInlineRule?(): void;
  onUpsertInlineRule?(rule: Json): void;
  onClose?(): void;
  children?: React.ReactNode;
}) {
  const { profileValue, profileLabel, profileOptions, profileResolved, globalRules } = monitoring;
  const timeout = warning?.timeout_ms ?? 3000;
  const isInline = profileValue === '__embedded__' || !profileValue;
  const { editing, edit, leaveRow } = useCriterionRowEditor();

  if (!open) return null;

  const activeIndex = isInline ? Math.max(0, globalRules.findIndex(r => r.id === activeRuleId)) : -1;
  const activeRule = isInline ? globalRules[activeIndex] : undefined;

  const patchActiveRule = (updater: (raw: Json) => Json) => {
    if (!activeRule || !onUpsertInlineRule) return;
    onUpsertInlineRule(updater(activeRule.raw));
  };

  const interval = activeRule ? asJson(activeRule.raw.judgement_interval) : {};
  const startCfg = asJson(interval.start);
  const endCfg = asJson(interval.end);
  const timing = activeRule ? asJson(activeRule.raw.timing) : {};
  const startType = String(startCfg.type || 'IMMEDIATE');
  const endType = String(endCfg.type || 'SESSION_END');
  const entryWindowMs = Number(startCfg.entry_window_ms ?? 0) || 0;
  const durationMs = Number(endCfg.duration_ms ?? 30000) || 30000;
  const requirement = String(interval.requirement || 'HOLD');
  const action = String(activeRule?.raw.alarm_action || 'ALARM');
  const alarmDirection = String(activeRule?.raw.alarm_direction || 'WHEN_FALSE');
  const abnormalConfirmMs = Number(timing.abnormal_confirm_ms ?? 0) || 0;
  const recoveryConfirmMs = Number(timing.recovery_confirm_ms ?? 0) || 0;
  const continuousSatisfactionMs = Number(timing.continuous_satisfaction_ms ?? 0) || 0;
  const maxDataAgeMs = timing.maximum_data_age_ms === undefined ? undefined : Number(timing.maximum_data_age_ms);
  const hasMaxDataAge = maxDataAgeMs !== undefined && Number.isFinite(maxDataAgeMs) && maxDataAgeMs > 0;
  const recordChanges = requirement === 'RECORD_CHANGES';

  const startExp = criteriaGroupToExpectation(startCfg);
  const endExp = criteriaGroupToExpectation(endCfg);
  const assertExp = activeRule ? criteriaGroupToExpectation(asJson(activeRule.raw.assertion), activeRule.report) : criteriaGroupToExpectation({});

  const updateStart = (next: Json) => patchActiveRule(raw => ({
    ...raw,
    judgement_interval: { ...asJson(raw.judgement_interval), start: next },
  }));
  const updateEnd = (next: Json) => patchActiveRule(raw => ({
    ...raw,
    judgement_interval: { ...asJson(raw.judgement_interval), end: next },
  }));
  const updateTiming = (patch: Json) => patchActiveRule(raw => {
    const nextTiming: Json = { ...asJson(raw.timing), ...patch };
    if (patch.maximum_data_age_ms === undefined && 'maximum_data_age_ms' in patch) {
      delete nextTiming.maximum_data_age_ms;
    }
    return { ...raw, timing: nextTiming };
  });

  const endOptions: [string, string][] = [
    ['SESSION_END', '试验结束'],
    ['DURATION', '持续时间'],
    ['CONDITION', '遥测条件'],
    ...(startType === 'CONDITION' ? [['START_FALSE', '开始条件不再满足'] as [string, string]] : []),
  ];

  const timingLabel = (() => {
    const parts: string[] = [];
    if (requirement === 'HOLD') {
      parts.push(`确认 ${formatSeconds(abnormalConfirmMs)}s`);
      if (recoveryConfirmMs > 0) parts.push(`恢复 ${formatSeconds(recoveryConfirmMs)}s`);
      if (alarmDirection === 'WHEN_TRUE') parts.push('满足触发');
    } else if (requirement === 'REACH') {
      parts.push(`持续 ${formatSeconds(continuousSatisfactionMs)}s`);
    }
    if (hasMaxDataAge) parts.push(`有效 ${formatSeconds(maxDataAgeMs!)}s`);
    return parts.length ? parts.join(' · ') : '时间约束';
  })();

  return <RowEditor.Provider value={{ editing, edit, definitions }}>
    <section className="vt-test-inspector" aria-label="过程判读配置" onFocusCapture={leaveRow} onClick={leaveRow}>
      <header>
        <span className="vt-test-step-index">{activeRule ? activeIndex + 1 : '◎'}</span>
        <strong>过程判读配置</strong>
        {unplaced > 0 && <span role="alert" style={{ color: '#b42318', fontSize: 12, marginLeft: 8 }}>{unplaced} 个阶段需重新定位</span>}
        <span className="vt-test-spacer"/>
        {onClose && <button type="button" onClick={onClose}>返回步骤配置</button>}
      </header>
      <div className="vt-test-inspector-body">
        {isInline && activeRule && (
          <>
            <div className="vt-monitor-identity" data-record={recordChanges || undefined}>
              <TextField label="规则名称" value={activeRule.name}
                onChange={name => patchActiveRule(raw => ({ ...raw, name }))}/>
              <SelectField label="判读模式" value={requirement}
                options={[['HOLD', '持续监视'], ['REACH', '区间达标'], ['SINGLE', '单次判读'], ['RECORD_CHANGES', '仅记录变化']]}
                onChange={req => patchActiveRule(raw => {
                  const nextAssertion = req === 'RECORD_CHANGES'
                    ? expectationToCriteriaGroup(assertExp, undefined, true)
                    : asJson(raw.assertion);
                  return {
                    ...raw,
                    judgement_interval: { ...asJson(raw.judgement_interval), requirement: req },
                    assertion: nextAssertion,
                  };
                })}/>
              {!recordChanges && (
                <SelectField label="异常处理" value={action}
                  options={[['ALARM', '告警'], ['ABORT_TEST', '急停'], ['PROMPT', '提示'], ['LOG', '条件记录']]}
                  onChange={act => patchActiveRule(raw => ({
                    ...raw,
                    severity: severityForAction(act),
                    alarm_action: act,
                  }))}/>
              )}
            </div>

            <EditorCard title="开始条件" group="monitor-start" className="vt-test-trigger"
              resourceKey={`monitor-start-${activeRule.id}`}
              open={startType === 'CONDITION'}
              note={startType === 'CONDITION'
                ? (startExp.atoms.length ? `${startExp.atoms.length} 条条件` : '待配置')
                : (entryWindowMs > 0 ? `延时 ${formatSeconds(entryWindowMs)}s` : '试验开始')}
              tools={<>
                <SelectField label="开始方式" value={startType}
                  options={[['IMMEDIATE', '试验开始'], ['CONDITION', '遥测条件']]}
                  onChange={type => patchActiveRule(raw => {
                    const prevInterval = asJson(raw.judgement_interval);
                    const prevEnd = asJson(prevInterval.end);
                    const nextEnd = type !== 'CONDITION' && prevEnd.type === 'START_FALSE'
                      ? { ...prevEnd, type: 'SESSION_END' }
                      : prevEnd;
                    return {
                      ...raw,
                      judgement_interval: {
                        ...prevInterval,
                        start: {
                          type,
                          entry_window_ms: entryWindowMs,
                          logic: startExp.logic ?? 'AND',
                          criteria: type === 'CONDITION' ? (Array.isArray(startCfg.criteria) ? startCfg.criteria : []) : [],
                        },
                        end: nextEnd,
                      },
                    };
                  })}/>
                {startType === 'CONDITION' && (
                  <GroupOptions value={startExp} timing={false}
                    update={next => updateStart(expectationToCriteriaGroup(next, { type: 'CONDITION', entry_window_ms: entryWindowMs }))}/>
                )}
                <Timing label={`延时 ${formatSeconds(entryWindowMs)}s`}>
                  <SecondsField label="进入延时" minimumMs={0} value={entryWindowMs}
                    onChange={val => updateStart({ ...startCfg, type: startType, entry_window_ms: val ?? 0 })}/>
                </Timing>
              </>}>
              {startType === 'CONDITION' && (
                <ExpectationEditor groupKey={`monitor-start-${activeRule.id}`}
                  expectation={startExp}
                  update={next => updateStart(expectationToCriteriaGroup(next, { type: 'CONDITION', entry_window_ms: entryWindowMs }))}
                  definitions={definitions} browse={browse} criteriaOnly allowFormula={false}/>
              )}
            </EditorCard>

            <EditorCard title="结束条件" group="monitor-end" className="vt-test-trigger"
              resourceKey={`monitor-end-${activeRule.id}`}
              open={endType === 'CONDITION'}
              note={endType === 'CONDITION'
                ? (endExp.atoms.length ? `${endExp.atoms.length} 条条件` : '待配置')
                : endType === 'DURATION'
                  ? `持续 ${formatSeconds(durationMs)}s`
                  : endType === 'START_FALSE' ? '随开始失效' : '试验结束'}
              tools={<>
                <SelectField label="结束方式" value={endType}
                  options={endOptions}
                  onChange={type => updateEnd({
                    type,
                    logic: endExp.logic ?? 'AND',
                    criteria: type === 'CONDITION' ? (Array.isArray(endCfg.criteria) ? endCfg.criteria : []) : [],
                    ...(type === 'DURATION' ? { duration_ms: durationMs } : {}),
                  })}/>
                {endType === 'DURATION' && (
                  <Timing label={`持续 ${formatSeconds(durationMs)}s`}>
                    <SecondsField label="持续时长" minimumMs={1000} value={durationMs}
                      onChange={val => updateEnd({ ...endCfg, type: 'DURATION', duration_ms: val ?? 30000 })}/>
                  </Timing>
                )}
                {endType === 'CONDITION' && (
                  <GroupOptions value={endExp} timing={false}
                    update={next => updateEnd(expectationToCriteriaGroup(next, { type: 'CONDITION' }))}/>
                )}
              </>}>
              {endType === 'CONDITION' && (
                <ExpectationEditor groupKey={`monitor-end-${activeRule.id}`}
                  expectation={endExp}
                  update={next => updateEnd(expectationToCriteriaGroup(next, { type: 'CONDITION' }))}
                  definitions={definitions} browse={browse} criteriaOnly allowFormula={false}/>
              )}
            </EditorCard>

            <EditorCard title="判读内容" group="monitor-assert" className="vt-test-verdict"
              resourceKey={`monitor-assert-${activeRule.id}`}
              open
              note={assertExp.atoms.length ? `${assertExp.atoms.length} 条判据` : '未配置'}
              tools={!recordChanges ? <>
                <GroupOptions value={assertExp} timing={false}
                  update={next => patchActiveRule(raw => ({ ...raw, assertion: expectationToCriteriaGroup(next, undefined, false) }))}/>
                <Timing label={timingLabel}>
                  {requirement === 'HOLD' && <>
                    <SecondsField label="异常确认" minimumMs={0} value={abnormalConfirmMs}
                      onChange={val => updateTiming({ abnormal_confirm_ms: val ?? 0 })}/>
                    <SecondsField label="恢复确认" minimumMs={0} value={recoveryConfirmMs}
                      onChange={val => updateTiming({ recovery_confirm_ms: val ?? 0 })}/>
                    <SelectField label="触发方向" value={alarmDirection}
                      options={[['WHEN_FALSE', '判据不满足时'], ['WHEN_TRUE', '判据满足时']]}
                      onChange={dir => patchActiveRule(raw => ({ ...raw, alarm_direction: dir }))}/>
                  </>}
                  {requirement === 'REACH' && (
                    <SecondsField label="连续满足" minimumMs={0} value={continuousSatisfactionMs}
                      onChange={val => updateTiming({ continuous_satisfaction_ms: val ?? 0 })}/>
                  )}
                  <label className="vt-test-check" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <input type="checkbox" checked={hasMaxDataAge}
                      onChange={e => updateTiming({ maximum_data_age_ms: e.target.checked ? (maxDataAgeMs && maxDataAgeMs > 0 ? maxDataAgeMs : 5000) : undefined })}/>
                    启用数据有效期
                  </label>
                  {hasMaxDataAge && (
                    <SecondsField label="数据有效期" minimumMs={100} value={maxDataAgeMs}
                      onChange={val => updateTiming({ maximum_data_age_ms: val ?? 5000 })}/>
                  )}
                </Timing>
              </> : null}>
              <ExpectationEditor groupKey={`monitor-assert-${activeRule.id}`}
                expectation={assertExp}
                update={next => {
                  patchActiveRule(raw => ({ ...raw, assertion: expectationToCriteriaGroup(next, undefined, recordChanges) }));
                  if (next.report !== assertExp.report && next.report) {
                    onReportChange(activeRule.id, next.report);
                  }
                }}
                definitions={definitions} browse={browse} allowFormula={false}/>
            </EditorCard>
          </>
        )}

        {isInline && !activeRule && (
          <div className="vt-test-empty-list" style={{ minHeight: 160, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {onAddInlineRule && (
              <button type="button" className="vt-test-primary" disabled={busy} onClick={onAddInlineRule}>+ 新增规则</button>
            )}
          </div>
        )}

        {!isInline && (
          <EditorCard title="已引用规则包内容" className="vt-test-verdict" resourceKey="monitor-external" open
            note={`${globalRules.length} 条规则`} tools={null}>
            {globalRules.length ? (
              <div className="vt-rule-rows">
                {globalRules.map(rule => (
                  <div key={rule.id} className="vt-test-criterion" style={{ padding: '6px 8px' }}>
                    <strong>{rule.name}</strong>
                    <span style={{ marginLeft: 8 }}>{rule.summary}</span>
                    <small className="vt-test-muted" style={{ marginLeft: 'auto' }}>{REQ_LABELS[rule.requirement] ?? rule.requirement}</small>
                  </div>
                ))}
              </div>
            ) : <p className="vt-test-muted">该规则包暂无全程规则。</p>}
            {globalRules.length > 0 && <MonitorReports rules={globalRules} browse={browse} onReportChange={onReportChange}/>}
          </EditorCard>
        )}

        <EditorCard title="引用「判读」规则包与中断提醒" className="vt-test-payload" resourceKey="monitor-profile"
          open={!!profileValue && !isInline}
          note={!isInline && profileLabel ? profileLabel : (warning?.enabled ? `中断 ${formatSeconds(timeout)}s` : '未引用')}
          tools={null}>
          <div className="vt-monitor-profile-rows">
            <div className="vt-monitor-profile-row">
              <SelectField label="规则包" value={profileValue} options={[['', '不使用'], ...profileOptions]} onChange={selectProfile}/>
              {addStage}
            </div>
            <div className="vt-monitor-profile-row">
              <label className="vt-test-check vt-monitor-interrupt-check">
                <input type="checkbox" checked={!!warning?.enabled}
                  onChange={event => updateWarning({ enabled: event.target.checked, timeout_ms: timeout })}/>
                <span>遥测中断提醒</span>
              </label>
              {warning?.enabled && <SecondsField label="时限" minimumMs={1} value={timeout}
                onChange={timeout_ms => updateWarning({ enabled: true, timeout_ms })}/>}
            </div>
          </div>
          {feedback && <p className="vt-test-muted" role="status">{feedback}</p>}
          {profileValue && !profileResolved && !feedback && <p className="vt-test-muted">当前型号找不到此规则包。</p>}
        </EditorCard>
        {children}
      </div>
    </section>
  </RowEditor.Provider>;
}

export function StageMonitoring({ stage, steps, monitoring, onChange, browse, onReportChange }: ReportProps & {
  stage: Stage; steps: Step[]; monitoring: Monitoring; onChange(records: Json[]): void;
}) {
  const { guardRecords, rules } = monitoring;
  const first = steps.findIndex(step => step.step_id === stage.start);
  const last = steps.findIndex(step => step.step_id === stage.end);
  const valid = first >= 0 && last >= first;
  const label = (step: Step) => `${step.sequence}. ${step.step_name || '未命名步骤'}`;
  const stepOptions: [string, string][] = steps.map(step => [step.step_id, label(step)]);
  const ruleOptions: [string, string][] = rules.filter(rule => rule.enabled).map(rule => [rule.id, rule.label]);
  const pending = stage.guards.some(guard => !guard.ruleId);
  const [open, setOpen] = React.useState(pending);
  React.useEffect(() => { if (pending) setOpen(true); }, [pending]);
  const unusedRule = rules.find(rule => rule.enabled && !stage.guards.some(guard => guard.ruleId === rule.id));
  const stageIndexes = new Set(stage.guards.map(guard => guard.index));
  const updateStage = (fields: Json) => onChange(guardRecords.map((record, index) =>
    stageIndexes.has(index) ? { ...record, ...fields } : record));
  const updateGuard = (target: number, fields: Json) => onChange(guardRecords.map((record, index) =>
    index === target ? { ...record, ...fields } : record));
  return <details className="vt-test-stage-monitoring" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <strong>{valid ? '阶段监视' : '待定位的阶段监视'}</strong>
      <span>{valid && (first === last ? `第 ${steps[first].sequence} 步 · ` : `第 ${steps[first].sequence}–${steps[last].sequence} 步 · `)}
        {stage.guards.length} 条规则</span>
    </summary>
    <div className="vt-test-stage-monitoring-body">
      <div className="vt-test-stage-monitoring-fields">
        <SelectField label="开始步骤" value={stage.start} options={last === -1 ? stepOptions : stepOptions.slice(0, last + 1)}
          onChange={start_step_id => updateStage({ start_step_id })}/>
        <SelectField label="结束步骤" value={stage.end} options={stepOptions.slice(Math.max(first, 0))}
          onChange={end_step_id => updateStage({ end_step_id })}/>
      </div>
      {stage.guards.map(guard => <div className="vt-test-stage-monitoring-fields" key={guard.index}>
        <SelectField label="监视规则" value={guard.ruleId}
          options={ [['', '请选择监视规则'], ...ruleOptions.filter(([id]) => id === guard.ruleId || !stage.guards.some(item => item.ruleId === id))] }
          onChange={rule_id => updateGuard(guard.index, { rule_id })}/>
        <SelectField label="违例动作" value={guard.violationAction}
          options={ [['ALARM', '告警'], ['ABORT_TEST', '主动执行时中止']] }
          onChange={violation_action => updateGuard(guard.index, { violation_action })}/>
        <button type="button" onClick={() => onChange(guardRecords.filter((_, index) => index !== guard.index))}>移除规则</button>
      </div>)}
      <button type="button" disabled={!unusedRule || pending} onClick={() => {
        if (unusedRule) onChange([...guardRecords, { rule_id: '', start_step_id: stage.start, end_step_id: stage.end, violation_action: 'ALARM' }]);
      }}>添加阶段规则</button>
      <MonitorReports rules={rules.filter(rule => rule.enabled && stage.guards.some(guard => guard.ruleId === rule.id))}
        browse={browse} onReportChange={onReportChange}/>
    </div>
  </details>;
}
