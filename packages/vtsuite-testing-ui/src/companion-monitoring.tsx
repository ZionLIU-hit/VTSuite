import React from 'react';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import type { TelemetryPicker } from './step-editor.js';
import { SecondsField } from './seconds-field.js';
import { SelectField } from './components.js';
import { asJson, type Json, type Specification, type Step } from './model.js';

type MonitorRule = { id: string; label: string; enabled: boolean; report: ReportOptions };
type Guard = { index: number; ruleId: string; violationAction: string };
type Stage = { start: string; end: string; guards: Guard[] };

export function companionMonitoring(spec: Specification, profiles: Json[]) {
  const snapshot = asJson(spec.monitoring_snapshot);
  const embedded = asJson(snapshot.profile);
  const hasEmbedded = Object.keys(embedded).length > 0;
  const profileId = String(snapshot.profile_id ?? snapshot.profileId ?? '');
  const profile = hasEmbedded ? embedded : profiles.find(item => item.profile_id === profileId);
  const profileOptions: [string, string][] = profiles.flatMap(item => typeof item.profile_id === 'string'
    ? [[item.profile_id, String(item.name || item.profile_id)] as [string, string]] : []);
  if (hasEmbedded) profileOptions.unshift(['__embedded__', String(embedded.name || '内嵌监视规则包')]);
  const rules: MonitorRule[] = (Array.isArray(profile?.groups) ? profile.groups.map(asJson) : []).flatMap(group =>
    (Array.isArray(group.rules) ? group.rules.map(asJson) : []).flatMap(rule => typeof rule.rule_id === 'string' && rule.rule_id
      ? [{ id: rule.rule_id, label: [group.name, rule.name || rule.rule_id].filter(Boolean).join(' / '), enabled: rule.enabled !== false,
        report: asJson(asJson(snapshot.reportByRule)[rule.rule_id] ?? rule.report) }]
      : []));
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
    profileLabel: String(profile?.name || (hasEmbedded ? '内嵌监视规则包' : profileId)),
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

export type InlineMonitorRuleInput = {
  name: string;
  telemetryId: string;
  operator: string;
  targetValue: string;
  requirement: 'HOLD' | 'REACH' | 'SINGLE';
  action: 'ALARM' | 'ABORT_TEST';
};

export function GlobalMonitoring({ addStage, unplaced, monitoring, warning, open, busy, feedback, selectProfile, updateWarning, onAddInlineRule, onRemoveInlineRule, onClose, children, browse, onReportChange }: ReportProps & {
  addStage?: React.ReactNode; unplaced: number; monitoring: Monitoring; warning: Specification['telemetry_interruption_warning'];
  open: boolean; busy: boolean; feedback: string;
  selectProfile(id: string): void;
  updateWarning(value: NonNullable<Specification['telemetry_interruption_warning']>): void;
  onAddInlineRule?(input: InlineMonitorRuleInput): void;
  onRemoveInlineRule?(ruleId: string): void;
  onClose?(): void;
  children?: React.ReactNode;
}) {
  const { profileValue, profileLabel, profileOptions, profileResolved, globalRules } = monitoring;
  const timeout = warning?.timeout_ms ?? 3000;
  const [ruleName, setRuleName] = React.useState('');
  const [telemetryId, setTelemetryId] = React.useState('');
  const [operator, setOperator] = React.useState('equal');
  const [targetValue, setTargetValue] = React.useState('');
  const [requirement, setRequirement] = React.useState<'HOLD' | 'REACH' | 'SINGLE'>('HOLD');
  const [action, setAction] = React.useState<'ALARM' | 'ABORT_TEST'>('ALARM');
  const isInline = profileValue === '__embedded__';
  if (!open) return null;
  const submitRule = () => {
    if (!onAddInlineRule || !telemetryId.trim() || !targetValue.trim()) return;
    onAddInlineRule({
      name: ruleName.trim() || telemetryId.trim(),
      telemetryId: telemetryId.trim(),
      operator,
      targetValue: targetValue.trim(),
      requirement,
      action,
    });
    setRuleName(''); setTelemetryId(''); setTargetValue('');
  };
  return <section className="vt-test-inspector" aria-label="过程判读配置" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
    <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingBottom: 8, borderBottom: '1px solid var(--border, #e5e7eb)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <strong style={{ fontSize: 15 }}>过程判读配置</strong>
        {profileResolved && <small className="vt-test-muted">{globalRules.length} 条全程规则</small>}
        {unplaced > 0 && <span role="alert" style={{ color: '#b42318', fontSize: 12 }}>{unplaced} 个阶段需重新定位</span>}
      </div>
      {onClose && <button type="button" onClick={onClose}>返回步骤配置</button>}
    </header>

    <details className="vt-step-group" open>
      <summary style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <strong>规则来源与中断提醒</strong>
        <small className="vt-test-muted">{profileLabel || '未引用规则包'}</small>
      </summary>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: '8px 0' }}>
        <SelectField label="引用判读规则包" value={profileValue} options={[['', '不使用（或仅用下方内嵌规则）'], ...profileOptions]} onChange={selectProfile}/>
        <label className="vt-test-check" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <input type="checkbox" checked={!!warning?.enabled}
            onChange={event => updateWarning({ enabled: event.target.checked, timeout_ms: timeout })}/>
          遥测中断提醒
        </label>
        {warning?.enabled && <SecondsField label="时限" minimumMs={1} value={timeout}
          onChange={timeout_ms => updateWarning({ enabled: true, timeout_ms })}/>}
        {addStage}
      </div>
      {feedback && <p className="vt-test-muted" role="status">{feedback}</p>}
      {profileValue && !profileResolved && !feedback && <p className="vt-test-muted">当前型号找不到此规则包。</p>}
    </details>

    <details className="vt-step-group" open>
      <summary style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <strong>全程判读规则</strong>
        <small className="vt-test-muted">{globalRules.length} 条</small>
      </summary>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 0' }}>
        {globalRules.length > 0 ? globalRules.map(rule => (
          <div key={rule.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px', borderRadius: 6, background: 'var(--bg-subtle, rgba(127,127,127,0.06))' }}>
            <span style={{ fontSize: 13 }}>{rule.label}</span>
            {isInline && onRemoveInlineRule && (
              <button type="button" className="vt-test-icon" title="移除此规则" onClick={() => onRemoveInlineRule(rule.id)}>×</button>
            )}
          </div>
        )) : <p className="vt-test-muted" style={{ margin: '4px 0' }}>暂无全程判读规则，可在下方直接添加一条，或从上方引用「判读」模块中的规则包。</p>}

        {onAddInlineRule && (
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingTop: 8, marginTop: 4, borderTop: '1px dashed var(--border, #e5e7eb)' }}>
            <input aria-label="规则名称" value={ruleName} placeholder="规则名（可选）" onChange={e => setRuleName(e.target.value)} style={{ width: 120 }}/>
            <input aria-label="遥测" value={telemetryId} placeholder="遥测 ID" onChange={e => setTelemetryId(e.target.value)} style={{ width: 120 }}/>
            {browse && <button type="button" onClick={() => browse(rows => {
              const first = rows[0];
              const id = String(first?.id ?? first?.telemetry_id ?? '');
              if (id) { setTelemetryId(id); if (!ruleName) setRuleName(String(first?.name ?? id)); }
            }, 1, '选择过程判读遥测')}>浏览遥测…</button>}
            <select aria-label="条件" value={operator} onChange={e => setOperator(e.target.value)} style={{ width: 64 }}>
              <option value="equal">=</option>
              <option value="not_equal">≠</option>
              <option value="greater_than">&gt;</option>
              <option value="greater_or_equal">≥</option>
              <option value="less_than">&lt;</option>
              <option value="less_or_equal">≤</option>
            </select>
            <input aria-label="目标值" value={targetValue} placeholder="目标值" onChange={e => setTargetValue(e.target.value)} style={{ width: 88 }}
              onKeyDown={e => { if (e.key === 'Enter') submitRule(); }}/>
            <select aria-label="判读方式" value={requirement} onChange={e => setRequirement(e.target.value as 'HOLD' | 'REACH' | 'SINGLE')}>
              <option value="HOLD">持续监视</option>
              <option value="REACH">区间达标</option>
              <option value="SINGLE">单次判读</option>
            </select>
            <select aria-label="违例动作" value={action} onChange={e => setAction(e.target.value as 'ALARM' | 'ABORT_TEST')}>
              <option value="ALARM">告警</option>
              <option value="ABORT_TEST">急停</option>
            </select>
            <button type="button" className="vt-test-primary" disabled={busy || !telemetryId.trim() || !targetValue.trim()} onClick={submitRule}>+ 添加</button>
          </div>
        )}
      </div>
      <MonitorReports rules={globalRules} browse={browse} onReportChange={onReportChange}/>
    </details>
    {children}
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
