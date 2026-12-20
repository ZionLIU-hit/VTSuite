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

export function GlobalMonitoring({ addStage, unplaced, monitoring, warning, open, busy, feedback, selectProfile, updateWarning, onAddInlineRule, onRemoveInlineRule, children, browse, onReportChange }: ReportProps & {
  addStage?: React.ReactNode; unplaced: number; monitoring: Monitoring; warning: Specification['telemetry_interruption_warning'];
  open: boolean; busy: boolean; feedback: string;
  selectProfile(id: string): void;
  updateWarning(value: NonNullable<Specification['telemetry_interruption_warning']>): void;
  onAddInlineRule?(input: InlineMonitorRuleInput): void;
  onRemoveInlineRule?(ruleId: string): void;
  children?: React.ReactNode;
}) {
  const { profileValue, profileLabel, profileOptions, profileResolved, globalRules } = monitoring;
  const timeout = warning?.timeout_ms ?? 3000;
  const [addingRule, setAddingRule] = React.useState(false);
  const [ruleName, setRuleName] = React.useState('');
  const [telemetryId, setTelemetryId] = React.useState('');
  const [operator, setOperator] = React.useState('equal');
  const [targetValue, setTargetValue] = React.useState('');
  const [requirement, setRequirement] = React.useState<'HOLD' | 'REACH' | 'SINGLE'>('HOLD');
  const [action, setAction] = React.useState<'ALARM' | 'ABORT_TEST'>('ALARM');
  const isInline = profileValue === '__embedded__';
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
    setRuleName(''); setTelemetryId(''); setTargetValue(''); setAddingRule(false);
  };
  return <section className="vt-test-global-monitoring" aria-label="全局监视" hidden={!open}>
    <header>
      <strong>过程监视</strong>
      {unplaced > 0 && <span role="alert">{unplaced} 个阶段需要重新定位</span>}
      {profileResolved && <span>{globalRules.length} 条全局规则</span>}
    </header>
    <fieldset disabled={busy}>
      <div className="vt-test-global-controls">
        <div className="vt-test-global-profile" title={profileLabel || (!profileOptions.length && !feedback ? '可直接新增内嵌过程监视，或在“状态监视”中保存规则包' : undefined)}>
          <SelectField label="监视规则来源" value={profileValue} options={ [['', '不使用'], ...profileOptions] } onChange={selectProfile}/>
        </div>
        {onAddInlineRule && <button type="button" onClick={() => setAddingRule(v => !v)}>
          {addingRule ? '收起新增' : '+ 新增过程监视'}
        </button>}
        <div className="vt-test-interruption" role="group" aria-label="遥测中断提醒">
          <label className="vt-test-check"><input type="checkbox" checked={!!warning?.enabled}
            onChange={event => updateWarning({ enabled: event.target.checked, timeout_ms: timeout })}/>遥测中断提醒</label>
          {warning?.enabled && <SecondsField label="时限" minimumMs={1} value={timeout}
            onChange={timeout_ms => updateWarning({ enabled: true, timeout_ms })}/>}
        </div>
        {addStage}
      </div>
      {addingRule && onAddInlineRule && <div className="vt-test-form-grid" style={{ marginTop: 8, padding: 8, border: '1px solid var(--border, #444)', borderRadius: 6 }}>
        <label className="vt-test-field"><span>规则名称</span><input value={ruleName} placeholder="如：复位计数监视" onChange={e => setRuleName(e.target.value)}/></label>
        <label className="vt-test-field">
          <span>遥测</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <input value={telemetryId} placeholder="遥测 ID 或代号" onChange={e => setTelemetryId(e.target.value)} style={{ flex: 1 }}/>
            {browse && <button type="button" onClick={() => browse(rows => {
              const first = rows[0];
              const id = String(first?.id ?? first?.telemetry_id ?? '');
              if (id) { setTelemetryId(id); if (!ruleName) setRuleName(String(first?.name ?? id)); }
            }, 1, '选择过程监视遥测')}>选取</button>}
          </div>
        </label>
        <SelectField label="条件" value={operator} options={[
          ['equal', '等于 (==)'], ['not_equal', '不等于 (!=)'],
          ['greater_than', '大于 (>)'], ['greater_or_equal', '大于等于 (>=)'],
          ['less_than', '小于 (<)'], ['less_or_equal', '小于等于 (<=)'],
        ]} onChange={setOperator}/>
        <label className="vt-test-field"><span>目标值</span><input value={targetValue} placeholder="数值" onChange={e => setTargetValue(e.target.value)}/></label>
        <SelectField label="判读方式" value={requirement} options={[
          ['HOLD', '持续监视'], ['REACH', '区间内达标'], ['SINGLE', '单次判读'],
        ]} onChange={v => setRequirement(v as 'HOLD' | 'REACH' | 'SINGLE')}/>
        <SelectField label="违例动作" value={action} options={[
          ['ALARM', '告警（计入失败）'], ['ABORT_TEST', '主动执行时急停'],
        ]} onChange={v => setAction(v as 'ALARM' | 'ABORT_TEST')}/>
        <div style={{ display: 'flex', gap: 6, alignItems: 'end' }}>
          <button type="button" className="vt-test-primary" disabled={!telemetryId.trim() || !targetValue.trim()} onClick={submitRule}>确认添加</button>
          <button type="button" onClick={() => setAddingRule(false)}>取消</button>
        </div>
      </div>}
      {feedback && <p className="vt-test-muted" role="status">{feedback}</p>}
      {profileValue && !profileResolved && !feedback && <p className="vt-test-muted">当前型号找不到此规则包。</p>}
      {profileResolved && globalRules.length > 0 && <ul className="vt-test-monitor-rule-list" aria-label="全局监视规则">
        {globalRules.map(rule => <li key={rule.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>{rule.label}</span>
          {isInline && onRemoveInlineRule && <button type="button" className="vt-test-icon" title="移除此规则" onClick={() => onRemoveInlineRule(rule.id)}>×</button>}
        </li>)}
      </ul>}
      <MonitorReports rules={globalRules} browse={browse} onReportChange={onReportChange}/>
      {children}
    </fieldset>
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
