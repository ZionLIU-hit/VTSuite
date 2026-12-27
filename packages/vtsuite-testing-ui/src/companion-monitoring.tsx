import React from 'react';
import { methods } from '../../vtsuite-monitoring/src/model.js';
import { counterSummary } from '../../vtsuite-monitoring/src/counter.js';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import type { TelemetryPicker } from './step-editor.js';
import { EditorCard } from './editor-card.js';
import { formatSeconds } from './duration.js';
import { SecondsField } from './seconds-field.js';
import { SelectField } from './components.js';
import { asJson, type Json, type Specification, type Step } from './model.js';

export type MonitorRule = {
  id: string;
  label: string;
  name: string;
  groupName: string;
  localGroup?: string;
  sourceName: string;
  enabled: boolean;
  report: ReportOptions;
  summary: string;
  intervalText: string;
  timingText: string;
  requirement: string;
  action: string;
  alarmDirection: string;
  raw: Json;
};
type Guard = { index: number; ruleId: string; violationAction: string; start: string; end: string };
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
  enum_equal: '=', enum_in: '∈',
  counter_delta: 'Δ =', counter_increment: 'Δ =',
};
export const REQ_LABELS: Record<string, string> = {
  HOLD: '持续监视', REACH: '区间达标', SINGLE: '单次判读', CHECK_ONCE: '单次判读', RECORD_CHANGES: '仅记录变化', PLOT_ONLY: '仅绘图',
};
export const ACTION_LABELS: Record<string, string> = {
  ALARM: '告警', ABORT_TEST: '急停', PROMPT: '提示', LOG: '条件记录',
};

export function hasVerdict(requirement: string) {
  return requirement !== 'RECORD_CHANGES' && requirement !== 'PLOT_ONLY';
}

export function summarizeCriteriaGroup(group: Json, recordChanges = false): string {
  const criteria = Array.isArray(group.criteria) ? group.criteria.map(asJson) : [];
  if (!criteria.length) return '未配置判据';
  const parts = criteria.map(c => {
    const calc = asJson(c.calculation);
    const calcIds = Array.isArray(calc.telemetry_ids) ? calc.telemetry_ids.map(String) : [];
    const tm = calcIds.length
      ? `${methods.find(([k])=>k===calc.method)?.[1] || String(calc.method || '计算')}(${calcIds.join(', ')})`
      : String(c.telemetry_name || c.telemetry_id || '未选遥测');
    if (recordChanges || c.content_type === 'CHANGE_EVENT' || c.content_type === 'PLOT_ONLY') return tm;
    const op = String(c.op ?? c.operator ?? 'equal');
    const sym = OP_SYMBOLS[op] ?? op;
    if (op === 'in_range' || op === 'between' || op === 'out_of_range' || op === 'outside') {
      const lo = c.value_source === 'RAW' ? (c.raw_lower ?? c.lower ?? '?') : (c.lower ?? c.range_min ?? '?');
      const hi = c.value_source === 'RAW' ? (c.raw_upper ?? c.upper ?? '?') : (c.upper ?? c.range_max ?? '?');
      return `${tm} ${op === 'in_range' || op === 'between' ? '∈' : '∉'} [${lo}, ${hi}]`;
    }
    const val = c.value_source === 'RAW' ? (c.raw_target ?? c.value ?? '待设') : (c.value ?? c.target_value ?? '待设');
    if (op === 'counter_delta') return `${tm} 相邻计数变化 ${OP_SYMBOLS[String(c.delta_operator ?? 'less_equal')] ?? '≤'} ${val}`;
    if (op === 'counter_increment') return tm + ' ' + counterSummary(c.increment_mode, c.increment ?? c.counter_increment ?? c.value ?? 1);
    let text = `${tm} ${sym} ${val}`;
    if (op === 'enum_equal' && c.enum_label) text += ' · ' + String(c.enum_label);
    if (op === 'approximately_equal' || op === 'approximately_not_equal') {
      if (c.tolerance_mode === 'percentage' && c.relative_tolerance !== undefined) {
        text += ` (±${Number(c.relative_tolerance) * 100}%)`;
      } else if (c.absolute_tolerance !== undefined) {
        text += ` (±${c.absolute_tolerance})`;
      }
    }
    return text;
  });
  return parts.join(group.logic === 'OR' ? ' 或 ' : ' ， ');
}

export function summarizeStart(rule: Json): string {
  const start = asJson(asJson(rule.judgement_interval).start);
  const type = String(start.type || 'IMMEDIATE');
  const windowMs = Number(start.entry_window_ms ?? 0) || 0;
  const suffix = windowMs > 0 ? `（进入窗口 ${formatSeconds(windowMs)} s）` : '';
  if (type === 'CONDITION') return `${summarizeCriteriaGroup(start)}${suffix}`;
  return `试验开始${suffix}`;
}

export function summarizeEnd(rule: Json): string {
  const end = asJson(asJson(rule.judgement_interval).end);
  const type = String(end.type || 'SESSION_END');
  if (type === 'CONDITION') return summarizeCriteriaGroup(end);
  if (type === 'DURATION') return `持续 ${formatSeconds(Number(end.duration_ms ?? 0) || 0)}s`;
  if (type === 'START_FALSE') return '开始条件不再满足';
  return '试验结束';
}

export function summarizeInterval(rule: Json): string {
  const start = asJson(asJson(rule.judgement_interval).start);
  const end = asJson(asJson(rule.judgement_interval).end);
  const startType = String(start.type || 'IMMEDIATE');
  const endType = String(end.type || 'SESSION_END');
  if (startType === 'IMMEDIATE' && endType === 'SESSION_END' && !(Number(start.entry_window_ms ?? 0) > 0)) {
    return '全程';
  }
  return `${summarizeStart(rule)} → ${summarizeEnd(rule)}`;
}

function summarizeTiming(rule: Json): string {
  const requirement = String(asJson(rule.judgement_interval).requirement ?? 'HOLD');
  const timing = asJson(rule.timing);
  const parts: string[] = [];
  if (requirement === 'HOLD') {
    const abn = Number(timing.abnormal_confirm_ms ?? 0) || 0;
    const rec = Number(timing.recovery_confirm_ms ?? 0) || 0;
    if (abn > 0) parts.push(`异常确认 ${formatSeconds(abn)}s`);
    if (rec > 0) parts.push(`恢复确认 ${formatSeconds(rec)}s`);
    if (rule.alarm_direction === 'WHEN_TRUE') parts.push('满足时触发');
  } else if (requirement === 'REACH') {
    const cont = Number(timing.continuous_satisfaction_ms ?? 0) || 0;
    if (cont > 0) parts.push(`连续满足 ${formatSeconds(cont)}s`);
  }
  const age = timing.maximum_data_age_ms;
  if (typeof age === 'number' && Number.isFinite(age) && age > 0) {
    parts.push(`数据有效期 ${formatSeconds(age)}s`);
  }
  return parts.length ? parts.join(' · ') : '默认';
}

export function summarizeMonitoringRules(snapshot: Json, profiles: Json[] = []): MonitorRule[] {
  const embedded = asJson(snapshot.profile);
  const hasEmbedded = Object.keys(embedded).length > 0;
  const profileId = String(snapshot.profile_id ?? snapshot.profileId ?? '');
  const profile = hasEmbedded ? embedded : profiles.find(item => item.profile_id === profileId);
  const sourcesByRule = asJson(snapshot.sourceByRule);
  const reportByRule = asJson(snapshot.reportByRule);
  const groups = Array.isArray(profile?.groups) ? profile.groups.map(asJson) : [];
  return groups.flatMap(group =>
    (Array.isArray(group.rules) ? group.rules.map(asJson) : []).flatMap(rule => {
      if (typeof rule.rule_id !== 'string' || !rule.rule_id) return [];
      const req = String(asJson(rule.judgement_interval).requirement ?? 'HOLD');
      const action = String(rule.alarm_action ?? 'ALARM');
      const name = String(rule.name || rule.rule_id);
      const groupName = String(group.name || '');
      const sourceMeta = asJson(sourcesByRule[rule.rule_id]);
      const sourceName = String(sourceMeta.profileName || (!hasEmbedded ? profile?.name : '') || '');
      const sourceGroup = String(sourceMeta.groupName || groupName || '');
      return [{
        id: rule.rule_id,
        name,
        groupName: sourceGroup,
        localGroup: groupName && groupName!=='未分组' && !(group.group_id==='referenced-rules' && groupName==='过程判读') ? groupName : undefined,
        sourceName,
        label: [sourceGroup, name].filter(Boolean).join(' / '),
        enabled: rule.enabled !== false,
        report: asJson(reportByRule[rule.rule_id] ?? rule.report),
        summary: summarizeCriteriaGroup(asJson(rule.assertion), !hasVerdict(req)),
        intervalText: summarizeInterval(rule),
        timingText: req==='PLOT_ONLY' ? '默认' : summarizeTiming(rule),
        requirement: req,
        action,
        alarmDirection: String(rule.alarm_direction ?? 'WHEN_FALSE'),
        raw: rule,
      }];
    }));
}

export function companionMonitoring(spec: Specification, profiles: Json[]) {
  const snapshot = asJson(spec.monitoring_snapshot);
  const embedded = asJson(snapshot.profile);
  const hasEmbedded = Object.keys(embedded).length > 0;
  const profileId = String(snapshot.profile_id ?? snapshot.profileId ?? '');
  const profile = hasEmbedded ? embedded : profiles.find(item => item.profile_id === profileId);
  const rules = summarizeMonitoringRules(snapshot, profiles);
  const guardRecords = Array.isArray(snapshot.step_scoped_guards) ? snapshot.step_scoped_guards.map(asJson) : [];
  const stages = new Map<string, Stage>();
  const scopedRules = new Set<string>();
  const guardByRule = new Map<string, Guard>();
  guardRecords.forEach((record, index) => {
    const start = String(record.start_step_id ?? '');
    const end = String(record.end_step_id ?? '');
    const ruleId = String(record.rule_id ?? '');
    const key = JSON.stringify([start, end]);
    const stage = stages.get(key) ?? { start, end, guards: [] };
    const guard: Guard = { index, ruleId, violationAction: String(record.violation_action ?? 'ALARM'), start, end };
    stage.guards.push(guard);
    stages.set(key, stage);
    scopedRules.add(ruleId);
    if (!guardByRule.has(ruleId)) guardByRule.set(ruleId, guard);
  });
  return {
    snapshot, guardRecords, guardByRule, rules,
    stages: [...stages.values()],
    globalRules: rules.filter(rule => rule.enabled && !scopedRules.has(rule.id)),
    profileValue: hasEmbedded ? '__embedded__' : profileId,
    profileLabel: String(profile?.name || (hasEmbedded ? '已引用规则' : profileId)),
    profileResolved: !!profile,
  };
}

type Monitoring = ReturnType<typeof companionMonitoring>;
type ReportProps = {
  browse?: TelemetryPicker;
  onReportChange(ruleId: string, report: ReportOptions): void;
};

// The same rule can run in several disjoint stages. Its report settings are shared across those cycles.
function calculated(rule: MonitorRule) {
  const criteria=asJson(rule.raw.assertion).criteria;
  return Array.isArray(criteria) && criteria.some(c=>asJson(c).calculation);
}
function MonitorReports({ rules, browse, onReportChange }: ReportProps & { rules: MonitorRule[] }) {
  const [selected, setSelected] = React.useState('');
  const rule = rules.find(r => r.id === selected) ?? rules[0];
  if (!rule) return null;
  if (rule.requirement==='PLOT_ONLY') return <div>
    {rules.length>1 && <SelectField label="监视规则" value={rule.id}
      options={rules.map(r => [r.id, r.label])} onChange={setSelected}/>}
    <small>仅绘图 · {rule.report.plotLayout==='overlay'?'同图显示':'分图显示'}，在过程判读中配置绘图变量。</small>
  </div>;
  return <ReportSettings processRule={rule.requirement!=='RECORD_CHANGES'} scope={rule.id} calculated={calculated(rule)} browse={browse} value={rule.report}
    onChange={report => onReportChange(rule.id, report)}>
    {rules.length > 1 && <SelectField label="监视规则" value={rule.id}
      options={rules.map(r => [r.id, r.label])} onChange={setSelected}/>}
  </ReportSettings>;
}

function RuleSummary({rule, mode}: {rule: MonitorRule; mode: string}) {
  const assertion = asJson(rule.raw.assertion);
  const criteria = Array.isArray(assertion.criteria) ? assertion.criteria : [];
  const source = [rule.sourceName, rule.groupName].filter(Boolean).join(' / ');
  return <dl className="vt-monitor-detail-grid">
    <div className="vt-monitor-expression">
      <dt>{rule.requirement==='PLOT_ONLY'?'绘图变量':'判读内容'}</dt>
      <dd>{criteria.length <= 1 || rule.requirement==='PLOT_ONLY' ? rule.summary : criteria.map((criterion, i) =>
        <span key={i}>{i > 0 && <small>{assertion.logic === 'OR' ? '或' : '且'}</small>}
          {summarizeCriteriaGroup({criteria:[criterion]}, rule.requirement === 'RECORD_CHANGES')}
        </span>)}</dd>
    </div>
    <div><dt>判读模式</dt><dd>{mode}</dd></div>
    <div><dt>来源</dt><dd>{source || '判读库'}</dd></div>
    <div><dt>开始条件</dt><dd>{summarizeStart(rule.raw)}</dd></div>
    <div><dt>结束条件</dt><dd>{summarizeEnd(rule.raw)}</dd></div>
    <div className="vt-monitor-timing"><dt>时间约束</dt><dd>{rule.timingText}</dd></div>
  </dl>;
}

export function GlobalMonitoring({
  unplaced, busy, monitoring, warning, open, feedback, phaseName, onCopyRule,
  activeRuleId, onOpenPicker, onCreateRule, canReference = true, onRemoveRule, updateWarning,
  onClose, children, browse, onReportChange,
}: ReportProps & {
  unplaced: number;
  phaseName?: string;
  onCopyRule?():void;
  busy: boolean;
  monitoring: Monitoring;
  warning: Specification['telemetry_interruption_warning'];
  open: boolean;
  feedback: string;
  activeRuleId?: string;
  onOpenPicker(): void;
  onCreateRule?(): void;
  canReference?: boolean;
  onRemoveRule(ruleId: string): void;
  updateWarning(value: NonNullable<Specification['telemetry_interruption_warning']>): void;
  onClose?(): void;
  children?: React.ReactNode;
}) {
  const { rules } = monitoring;
  const timeout = warning?.timeout_ms ?? 3000;

  if (!open) return null;

  const activeIndex = Math.max(0, rules.findIndex(r => r.id === activeRuleId));
  const activeRule = rules[activeIndex];
  const modeAction = activeRule
    ? [REQ_LABELS[activeRule.requirement] ?? activeRule.requirement,
       hasVerdict(activeRule.requirement) ? (ACTION_LABELS[activeRule.action] ?? activeRule.action) : ''].filter(Boolean).join(' · ')
    : '';

  return <section className="vt-test-inspector vt-process-inspector" aria-label="过程判读">
    <header className="vt-process-head">
      <span className="vt-test-step-index">{activeRule ? activeIndex + 1 : '◎'}</span>
      <strong>过程判读</strong>
      {phaseName && <span className="vt-process-phase" title={phaseName}>{phaseName}</span>}
      {unplaced > 0 && <span role="alert">{unplaced} 个阶段需重新定位</span>}
      <div className="vt-process-actions">
        {activeRule && children && <>
          <button type="button" disabled={busy||!canReference} onClick={onOpenPicker}>从判读库引用</button>
          {onCopyRule&&<button type="button" disabled={busy} onClick={onCopyRule}>复制规则</button>}
          <button type="button" disabled={busy} onClick={()=>onRemoveRule(activeRule.id)}>删除规则</button>
        </>}
        {onClose && <button type="button" onClick={onClose}>返回步骤配置</button>}
      </div>
    </header>
    <div className="vt-test-inspector-body">
      {activeRule ? children ?? (
        <EditorCard title={activeRule.name} className="vt-monitor-detail" resourceKey={`ref-rule-${activeRule.id}`} open
          note={modeAction}
          tools={<button type="button" className="vt-monitor-remove-btn" disabled={busy} onClick={() => onRemoveRule(activeRule.id)}>移除</button>}>
          <RuleSummary rule={activeRule} mode={modeAction}/>
          {activeRule.requirement!=='PLOT_ONLY' && <ReportSettings processRule={activeRule.requirement!=='RECORD_CHANGES'} scope={activeRule.id} calculated={calculated(activeRule)} browse={browse} value={activeRule.report}
            onChange={report => onReportChange(activeRule.id, report)}/> }
        </EditorCard>
      ) : (
        <EditorCard title="添加过程判读规则" className="vt-test-verdict" resourceKey="ref-empty" open
          tools={<>
            {onCreateRule && <button type="button" className="vt-test-primary" disabled={busy} onClick={onCreateRule}>新建规则</button>}
            <button type="button" disabled={busy || !canReference} onClick={onOpenPicker}>从判读库引用…</button>
          </>}>
          <div className="vt-monitor-empty-row">
            <span>可直接配置判读条件和时间约束。编辑引用的规则只会修改本细则。</span>
          </div>
        </EditorCard>
      )}

      <div className="vt-monitor-interrupt-bar">
        <label className="vt-monitor-interrupt-check">
          <input type="checkbox" checked={!!warning?.enabled}
            onChange={event => updateWarning({ enabled: event.target.checked, timeout_ms: timeout })}/>
          <span>遥测中断提醒</span>
        </label>
        {warning?.enabled && (
          <SecondsField label="时限" minimumMs={1} value={timeout}
            onChange={timeout_ms => updateWarning({ enabled: true, timeout_ms })}/>
        )}
        {feedback && <span className="vt-test-muted" role="status">{feedback}</span>}
      </div>
    </div>
  </section>;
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
        {rules.some(r=>r.id===guard.ruleId && r.requirement==='PLOT_ONLY') ? <span>仅绘图</span> : <SelectField label="违例动作" value={guard.violationAction}
          options={ [['ALARM', '告警'], ['ABORT_TEST', '主动执行时中止']] }
          onChange={violation_action => updateGuard(guard.index, { violation_action })}/> }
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
