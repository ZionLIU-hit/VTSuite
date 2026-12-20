import React from 'react';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import type { TelemetryPicker } from './step-editor.js';
import { EditorCard } from './editor-card.js';
import { SecondsField } from './seconds-field.js';
import { SelectField } from './components.js';
import { asJson, type Json, type Specification, type Step } from './model.js';

type MonitorRule = {
  id: string; label: string; name: string; enabled: boolean; report: ReportOptions;
  summary: string; requirement: string; action: string;
  telemetryId: string; operator: string; targetValue: string;
};
type Guard = { index: number; ruleId: string; violationAction: string };
type Stage = { start: string; end: string; guards: Guard[] };

const OP_SYMBOLS: Record<string, string> = {
  equal: '=', not_equal: '≠', greater_than: '>', greater_or_equal: '≥',
  less_than: '<', less_or_equal: '≤', in_range: '∈', out_of_range: '∉',
  approximately_equal: '≈', approximately_not_equal: '≉',
};
const REQ_LABELS: Record<string, string> = {
  HOLD: '持续监视', REACH: '区间达标', SINGLE: '单次判读', RECORD_CHANGES: '仅记录变化',
};

function summarizeMonitorRule(rule: Json): { summary: string; telemetryId: string; operator: string; targetValue: string } {
  const assertion = asJson(rule.assertion);
  const criteria = Array.isArray(assertion.criteria) ? assertion.criteria.map(asJson) : [];
  if (!criteria.length) return { summary: '未配置判据', telemetryId: '', operator: 'equal', targetValue: '' };
  const first = criteria[0];
  const telemetryId = String(first.telemetry_id ?? first.telemetry_name ?? '');
  const operator = String(first.operator ?? first.op ?? 'equal');
  const targetValue = first.target_value != null ? String(first.target_value)
    : first.value != null ? String(first.value) : '';
  const parts = criteria.map(c => {
    const tm = String(c.telemetry_name || c.telemetry_id || '未选遥测');
    const op = String(c.operator ?? c.op ?? 'equal');
    const sym = OP_SYMBOLS[op] ?? op;
    if (op === 'in_range' || op === 'between' || op === 'out_of_range' || op === 'outside') {
      const lo = c.range_min ?? c.lower ?? '?';
      const hi = c.range_max ?? c.upper ?? '?';
      return `${tm} ${op === 'in_range' || op === 'between' ? '∈' : '∉'} [${lo}, ${hi}]`;
    }
    const val = c.target_value ?? c.value ?? '待设';
    return `${tm} ${sym} ${val}`;
  });
  return { summary: parts.join(assertion.logic === 'OR' ? ' 或 ' : ' ， '), telemetryId, operator, targetValue };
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
      const info = summarizeMonitorRule(rule);
      const req = String(asJson(rule.judgement_interval).requirement ?? 'HOLD');
      const action = String(rule.alarm_action ?? 'ALARM');
      const name = String(rule.name || rule.rule_id);
      return [{
        id: rule.rule_id,
        name,
        label: [group.name, name].filter(Boolean).join(' / '),
        enabled: rule.enabled !== false,
        report: asJson(asJson(snapshot.reportByRule)[rule.rule_id] ?? rule.report),
        summary: info.summary,
        requirement: req,
        action,
        telemetryId: info.telemetryId,
        operator: info.operator,
        targetValue: info.targetValue,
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

export function GlobalMonitoring({ addStage, unplaced, monitoring, warning, open, busy, feedback, definitions = [], selectProfile, updateWarning, onAddInlineRule, onUpdateInlineRule, onRemoveInlineRule, onClose, children, browse, onReportChange }: ReportProps & {
  addStage?: React.ReactNode; unplaced: number; monitoring: Monitoring; warning: Specification['telemetry_interruption_warning'];
  open: boolean; busy: boolean; feedback: string; definitions?: Json[];
  selectProfile(id: string): void;
  updateWarning(value: NonNullable<Specification['telemetry_interruption_warning']>): void;
  onAddInlineRule?(input: InlineMonitorRuleInput): void;
  onUpdateInlineRule?(ruleId: string, input: InlineMonitorRuleInput): void;
  onRemoveInlineRule?(ruleId: string): void;
  onClose?(): void;
  children?: React.ReactNode;
}) {
  const { profileValue, profileLabel, profileOptions, profileResolved, globalRules } = monitoring;
  const timeout = warning?.timeout_ms ?? 3000;
  const [editingId, setEditingId] = React.useState('');
  const [ruleName, setRuleName] = React.useState('');
  const [telemetryId, setTelemetryId] = React.useState('');
  const [operator, setOperator] = React.useState('equal');
  const [targetValue, setTargetValue] = React.useState('');
  const [requirement, setRequirement] = React.useState<'HOLD' | 'REACH' | 'SINGLE'>('HOLD');
  const [action, setAction] = React.useState<'ALARM' | 'ABORT_TEST'>('ALARM');
  const [adding, setAdding] = React.useState(false);
  const isInline = profileValue === '__embedded__';
  const datalistId = React.useId();
  if (!open) return null;

  const startEdit = (rule: MonitorRule) => {
    setAdding(false);
    setEditingId(rule.id);
    setRuleName(rule.name);
    setTelemetryId(rule.telemetryId);
    setOperator(rule.operator || 'equal');
    setTargetValue(rule.targetValue);
    setRequirement((['HOLD', 'REACH', 'SINGLE'].includes(rule.requirement) ? rule.requirement : 'HOLD') as 'HOLD' | 'REACH' | 'SINGLE');
    setAction(rule.action === 'ABORT_TEST' ? 'ABORT_TEST' : 'ALARM');
  };
  const startNew = () => {
    setEditingId('');
    setRuleName('');
    setTelemetryId('');
    setOperator('equal');
    setTargetValue('');
    setRequirement('HOLD');
    setAction('ALARM');
    setAdding(true);
  };
  const cancelEdit = () => { setEditingId(''); setAdding(false); };
  const commitEdit = () => {
    if (!telemetryId.trim() || !targetValue.trim()) return;
    const payload: InlineMonitorRuleInput = {
      name: ruleName.trim() || telemetryId.trim(),
      telemetryId: telemetryId.trim(),
      operator,
      targetValue: targetValue.trim(),
      requirement,
      action,
    };
    if (editingId && onUpdateInlineRule) {
      onUpdateInlineRule(editingId, payload);
      setEditingId('');
    } else if (onAddInlineRule) {
      onAddInlineRule(payload);
      setAdding(false);
      setRuleName(''); setTelemetryId(''); setTargetValue('');
    }
  };
  const pickTelemetry = () => {
    if (!browse) return;
    browse(rows => {
      const first = rows[0];
      const id = String(first?.id ?? first?.telemetry_id ?? '');
      if (!id) return;
      const name = String(first?.name || id);
      if (editingId && onUpdateInlineRule) {
        onUpdateInlineRule(editingId, {
          name: ruleName.trim() || name,
          telemetryId: id,
          operator,
          targetValue: targetValue.trim() || '0',
          requirement,
          action,
        });
      } else if (onAddInlineRule) {
        onAddInlineRule({
          name,
          telemetryId: id,
          operator: 'equal',
          targetValue: '0',
          requirement: 'HOLD',
          action: 'ALARM',
        });
      }
    }, 1, '选择过程判读遥测（选中后自动添加，可点行修改目标值）');
  };

  const inlineEditor = (submitLabel: string) => (
    <div className="vt-test-criterion is-editing" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '6px 8px' }}>
      <input aria-label="规则名称" value={ruleName} placeholder="规则名" onChange={e => setRuleName(e.target.value)} style={{ width: 112 }}/>
      <input aria-label="遥测" list={datalistId} value={telemetryId} placeholder="搜索或输入遥测" onChange={e => setTelemetryId(e.target.value)} style={{ width: 132 }}/>
      <select aria-label="条件" value={operator} onChange={e => setOperator(e.target.value)} style={{ width: 60 }}>
        <option value="equal">=</option>
        <option value="not_equal">≠</option>
        <option value="greater_than">&gt;</option>
        <option value="greater_or_equal">≥</option>
        <option value="less_than">&lt;</option>
        <option value="less_or_equal">≤</option>
      </select>
      <input aria-label="目标值" value={targetValue} placeholder="目标值" onChange={e => setTargetValue(e.target.value)} style={{ width: 84 }}
        onKeyDown={e => { if (e.key === 'Enter') commitEdit(); else if (e.key === 'Escape') cancelEdit(); }}/>
      <select aria-label="判读方式" value={requirement} onChange={e => setRequirement(e.target.value as 'HOLD' | 'REACH' | 'SINGLE')}>
        <option value="HOLD">持续监视</option>
        <option value="REACH">区间达标</option>
        <option value="SINGLE">单次判读</option>
      </select>
      <select aria-label="违例动作" value={action} onChange={e => setAction(e.target.value as 'ALARM' | 'ABORT_TEST')}>
        <option value="ALARM">告警</option>
        <option value="ABORT_TEST">急停</option>
      </select>
      <button type="button" className="vt-test-primary" disabled={busy || !telemetryId.trim() || !targetValue.trim()} onClick={commitEdit}>{submitLabel}</button>
      <button type="button" onClick={cancelEdit}>取消</button>
    </div>
  );

  return <section className="vt-test-inspector" aria-label="过程判读配置">
    <datalist id={datalistId}>
      {definitions.slice(0, 300).map(d => {
        const id = String(d.id ?? d.telemetry_id ?? '');
        const label = String(d.name ?? '');
        return id ? <option key={id} value={id}>{label && label !== id ? `${id} · ${label}` : id}</option> : null;
      })}
    </datalist>
    <header>
      <span className="vt-test-step-index">◎</span>
      <strong>过程判读配置</strong>
      {unplaced > 0 && <span role="alert" style={{ color: '#b42318', fontSize: 12, marginLeft: 8 }}>{unplaced} 个阶段需重新定位</span>}
      <span className="vt-test-spacer"/>
      {onClose && <button type="button" onClick={onClose}>返回步骤配置</button>}
    </header>
    <div className="vt-test-inspector-body">
      <EditorCard title="全程判读规则" resourceKey="monitor-rules" className="vt-card-expectation" open
        note={`${globalRules.length} 条`}
        tools={<small className="vt-test-muted">{globalRules.length} 条规则</small>}>
        <div className="vt-rule-rows">
          {globalRules.map(rule => (
            editingId === rule.id ? <React.Fragment key={rule.id}>{inlineEditor('完成')}</React.Fragment> :
            <div key={rule.id} className="vt-test-criterion"
              onClick={() => { if (isInline && onUpdateInlineRule) startEdit(rule); }}
              title={isInline ? '点击行内编辑判据' : '来自已引用判读规则包'}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '6px 8px', cursor: isInline ? 'pointer' : 'default' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', minWidth: 0 }}>
                <strong>{rule.name}</strong>
                <span>{rule.summary}</span>
                <small className="vt-test-muted">{REQ_LABELS[rule.requirement] ?? rule.requirement}</small>
                <small style={{ color: rule.action === 'ABORT_TEST' ? '#b42318' : undefined }} className={rule.action === 'ABORT_TEST' ? undefined : 'vt-test-muted'}>
                  {rule.action === 'ABORT_TEST' ? '急停' : '告警'}
                </small>
              </div>
              {isInline && onRemoveInlineRule && (
                <button type="button" className="vt-test-icon" title="移除此规则" onClick={e => { e.stopPropagation(); onRemoveInlineRule(rule.id); }}>×</button>
              )}
            </div>
          ))}
          {adding && inlineEditor('确定')}
        </div>
        {onAddInlineRule && !adding && !editingId && (
          <div className="vt-rule-add">
            <button type="button" onClick={startNew}>+ 单参</button>
            {browse && <button type="button" onClick={pickTelemetry}>浏览遥测…</button>}
          </div>
        )}
        {globalRules.length > 0 && <MonitorReports rules={globalRules} browse={browse} onReportChange={onReportChange}/>}
      </EditorCard>

      <EditorCard title="引用判读规则包" resourceKey="monitor-profile" className="vt-card-command"
        open={!!profileValue && !isInline}
        note={!isInline && profileLabel ? profileLabel : '未引用'}
        tools={addStage}>
        <div className="vt-test-step-identity" style={{ alignItems: 'center' }}>
          <SelectField label="规则包" value={profileValue} options={[['', '不使用'], ...profileOptions]} onChange={selectProfile}/>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <label className="vt-test-check" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={!!warning?.enabled}
                onChange={event => updateWarning({ enabled: event.target.checked, timeout_ms: timeout })}/>
              遥测中断提醒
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
