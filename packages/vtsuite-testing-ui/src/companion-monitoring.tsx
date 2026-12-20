import React from 'react';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import type { TelemetryPicker } from './step-editor.js';
import { EditorCard } from './editor-card.js';
import { formatSeconds } from './duration.js';
import { SecondsField } from './seconds-field.js';
import { Dialog, SelectField } from './components.js';
import { asJson, newId, type Json, type Specification, type Step } from './model.js';

export type MonitorRule = {
  id: string;
  label: string;
  name: string;
  groupName: string;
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
  enum_equal: '= 枚举', enum_in: '∈ 枚举',
  counter_delta: 'Δ =', counter_increment: 'Δ =',
};
export const REQ_LABELS: Record<string, string> = {
  HOLD: '持续监视', REACH: '区间达标', SINGLE: '单次判读', RECORD_CHANGES: '仅记录变化',
};
export const ACTION_LABELS: Record<string, string> = {
  ALARM: '告警', ABORT_TEST: '急停', PROMPT: '提示', LOG: '条件记录',
};

export function summarizeCriteriaGroup(group: Json, recordChanges = false): string {
  const criteria = Array.isArray(group.criteria) ? group.criteria.map(asJson) : [];
  if (!criteria.length) return '未配置判据';
  const parts = criteria.map(c => {
    const calc = asJson(c.calculation);
    const calcIds = Array.isArray(calc.telemetry_ids) ? calc.telemetry_ids.map(String) : [];
    const tm = calcIds.length
      ? `${String(calc.method || '计算')}(${calcIds.join(', ')})`
      : String(c.telemetry_name || c.telemetry_id || '未选遥测');
    if (recordChanges || c.content_type === 'CHANGE_EVENT') return tm;
    const op = String(c.op ?? c.operator ?? 'equal');
    const sym = OP_SYMBOLS[op] ?? op;
    if (op === 'in_range' || op === 'between' || op === 'out_of_range' || op === 'outside') {
      const lo = c.value_source === 'RAW' ? (c.raw_lower ?? c.lower ?? '?') : (c.lower ?? c.range_min ?? '?');
      const hi = c.value_source === 'RAW' ? (c.raw_upper ?? c.upper ?? '?') : (c.upper ?? c.range_max ?? '?');
      return `${tm} ${op === 'in_range' || op === 'between' ? '∈' : '∉'} [${lo}, ${hi}]`;
    }
    const val = c.value_source === 'RAW' ? (c.raw_target ?? c.value ?? '待设') : (c.value ?? c.target_value ?? '待设');
    let text = `${tm} ${sym} ${val}`;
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
  const delay = Number(start.entry_window_ms ?? 0) || 0;
  const suffix = delay > 0 ? `（延时 ${formatSeconds(delay)}s）` : '';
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
        sourceName,
        label: [sourceGroup, name].filter(Boolean).join(' / '),
        enabled: rule.enabled !== false,
        report: asJson(reportByRule[rule.rule_id] ?? rule.report),
        summary: summarizeCriteriaGroup(asJson(rule.assertion), req === 'RECORD_CHANGES'),
        intervalText: summarizeInterval(rule),
        timingText: summarizeTiming(rule),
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

export type PickedMonitorRule = {
  rule: Json;
  sourceProfileId: string;
  sourceProfileName: string;
  sourceGroupName: string;
};

export function MonitorRulePickerDialog({
  profiles, existingIds, loading, feedback, onConfirm, onClose,
}: {
  profiles: Json[];
  existingIds: Set<string>;
  loading?: boolean;
  feedback?: string;
  onConfirm(picked: PickedMonitorRule[]): void;
  onClose(): void;
}) {
  const [query, setQuery] = React.useState('');
  const [selectedKeys, setSelectedKeys] = React.useState<Set<string>>(() => new Set());

  const q = query.trim().toLowerCase();
  const catalog = React.useMemo(() => profiles.map(profile => {
    const profileId = String(profile.profile_id || '');
    const profileName = String(profile.name || profileId || '未命名准则');
    const groups = (Array.isArray(profile.groups) ? profile.groups.map(asJson) : []).map(group => {
      const groupId = String(group.group_id || '');
      const groupName = String(group.name || '未分组');
      const rules = (Array.isArray(group.rules) ? group.rules.map(asJson) : [])
        .filter(rule => typeof rule.rule_id === 'string' && rule.rule_id && rule.enabled !== false)
        .map(rule => {
          const id = String(rule.rule_id);
          const name = String(rule.name || id);
          const req = String(asJson(rule.judgement_interval).requirement ?? 'HOLD');
          const action = String(rule.alarm_action ?? 'ALARM');
          const summary = summarizeCriteriaGroup(asJson(rule.assertion), req === 'RECORD_CHANGES');
          const key = `${profileId}::${groupId}::${id}`;
          return { key, id, name, req, action, summary, raw: rule, profileId, profileName, groupName };
        })
        .filter(item => !q || [profileName, groupName, item.name, item.summary].some(s => s.toLowerCase().includes(q)));
      return { groupId, groupName, rules };
    }).filter(g => g.rules.length > 0);
    return { profileId, profileName, groups };
  }).filter(p => p.groups.length > 0), [profiles, q]);

  const flatVisible = catalog.flatMap(p => p.groups.flatMap(g => g.rules));
  const toggleKey = (key: string) => {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };
  const toggleGroup = (keys: string[], checked: boolean) => {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      for (const key of keys) {
        if (checked) next.add(key); else next.delete(key);
      }
      return next;
    });
  };

  const confirm = () => {
    const picked: PickedMonitorRule[] = flatVisible
      .filter(item => selectedKeys.has(item.key))
      .map(item => {
        const cloned = structuredClone(item.raw);
        if (existingIds.has(item.id)) {
          cloned.rule_id = newId('rule');
        }
        return {
          rule: cloned,
          sourceProfileId: item.profileId,
          sourceProfileName: item.profileName,
          sourceGroupName: item.groupName,
        };
      });
    onConfirm(picked);
  };

  return <Dialog title="从「判读」库引用规则" wide close={onClose} actions={<>
    <span className="vt-test-muted" style={{ marginRight: 'auto' }}>已选 {selectedKeys.size} 条规则</span>
    <button type="button" onClick={onClose}>取消</button>
    <button type="button" className="vt-test-primary" disabled={!selectedKeys.size} onClick={confirm}>引入所选规则</button>
  </>}>
    <div className="vt-rule-picker">
      <input className="vt-rule-picker-search" type="search" placeholder="搜索准则名、分组名、规则名或遥测…"
        value={query} onChange={e => setQuery(e.target.value)} autoFocus/>
      {loading && <p className="vt-test-muted">正在读取「判读」库…</p>}
      {!loading && feedback && <p className="vt-test-muted">{feedback}</p>}
      {!loading && !catalog.length && (
        <div className="vt-rule-picker-empty">
          {profiles.length ? '没有匹配的判读规则。' : '当前型号的「判读」库暂无准则，请先在左侧「判读」模块创建。'}
        </div>
      )}
      <div className="vt-rule-picker-list">
        {catalog.map(profile => (
          <section className="vt-rule-picker-profile" key={profile.profileId}>
            <header><strong>{profile.profileName}</strong></header>
            {profile.groups.map(group => {
              const keys = group.rules.map(r => r.key);
              const allChecked = keys.length > 0 && keys.every(k => selectedKeys.has(k));
              return <div className="vt-rule-picker-group" key={`${profile.profileId}-${group.groupId}`}>
                <label className="vt-rule-picker-group-head">
                  <input type="checkbox" checked={allChecked} onChange={e => toggleGroup(keys, e.target.checked)}/>
                  <span>{group.groupName}</span>
                  <small>{group.rules.length} 条</small>
                </label>
                <ul>
                  {group.rules.map(item => {
                    const already = existingIds.has(item.id);
                    return <li key={item.key}>
                      <label className="vt-rule-picker-row">
                        <input type="checkbox" checked={selectedKeys.has(item.key)} onChange={() => toggleKey(item.key)}/>
                        <span className="vt-rule-picker-main">
                          <strong>{item.name}</strong>
                          <small>{item.summary}</small>
                        </span>
                        <span className="vt-rule-picker-meta">
                          {already && <b className="vt-rule-picker-badge">已引用</b>}
                          <small>{REQ_LABELS[item.req] ?? item.req}</small>
                          {item.req !== 'RECORD_CHANGES' && <small>{ACTION_LABELS[item.action] ?? item.action}</small>}
                        </span>
                      </label>
                    </li>;
                  })}
                </ul>
              </div>;
            })}
          </section>
        ))}
      </div>
    </div>
  </Dialog>;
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

export function GlobalMonitoring({
  unplaced, busy, monitoring, steps, warning, open, feedback,
  activeRuleId, onOpenPicker, onUpdateRuleScope, onRemoveRule, updateWarning,
  onClose, children, browse, onReportChange,
}: ReportProps & {
  unplaced: number;
  busy: boolean;
  monitoring: Monitoring;
  steps: Step[];
  warning: Specification['telemetry_interruption_warning'];
  open: boolean;
  feedback: string;
  activeRuleId?: string;
  onOpenPicker(): void;
  onUpdateRuleScope(ruleId: string, startStepId: string, endStepId: string): void;
  onRemoveRule(ruleId: string): void;
  updateWarning(value: NonNullable<Specification['telemetry_interruption_warning']>): void;
  onClose?(): void;
  children?: React.ReactNode;
}) {
  const { rules, guardRecords } = monitoring;
  const timeout = warning?.timeout_ms ?? 3000;

  if (!open) return null;

  const activeIndex = Math.max(0, rules.findIndex(r => r.id === activeRuleId));
  const activeRule = rules[activeIndex];
  const ruleGuard = activeRule ? guardRecords.find(g => g.rule_id === activeRule.id) : undefined;
  const scopeMode = ruleGuard ? 'STAGE' : 'GLOBAL';
  const stepOptions: [string, string][] = steps.map(s => [s.step_id, `${s.sequence}. ${s.step_name || '未命名步骤'}`]);
  const startStepId = String(ruleGuard?.start_step_id ?? steps[0]?.step_id ?? '');
  const endStepId = String(ruleGuard?.end_step_id ?? steps[steps.length - 1]?.step_id ?? '');
  const startIdx = steps.findIndex(s => s.step_id === startStepId);
  const endIdx = steps.findIndex(s => s.step_id === endStepId);

  return <section className="vt-test-inspector" aria-label="过程判读">
    <header>
      <span className="vt-test-step-index">{activeRule ? activeIndex + 1 : '◎'}</span>
      <strong>过程判读</strong>
      {unplaced > 0 && <span role="alert" style={{ color: '#b42318', fontSize: 12, marginLeft: 8 }}>{unplaced} 个阶段需重新定位</span>}
      <span className="vt-test-spacer"/>
      <button type="button" disabled={busy} onClick={onOpenPicker}>+ 引用判读规则…</button>
      {onClose && <button type="button" onClick={onClose}>返回步骤配置</button>}
    </header>
    <div className="vt-test-inspector-body">
      {activeRule ? (
        <>
          <EditorCard title={activeRule.name} className="vt-test-payload" resourceKey={`ref-meta-${activeRule.id}`} open
            note={[activeRule.sourceName, REQ_LABELS[activeRule.requirement] ?? activeRule.requirement].filter(Boolean).join(' · ')}
            tools={<button type="button" className="vt-test-danger" disabled={busy} onClick={() => onRemoveRule(activeRule.id)}>移除引用</button>}>
            <dl className="vt-monitor-detail-grid">
              <div><dt>来源</dt><dd>{[activeRule.sourceName, activeRule.groupName].filter(Boolean).join(' / ') || '判读库引用'}</dd></div>
              <div><dt>判读模式</dt><dd>{REQ_LABELS[activeRule.requirement] ?? activeRule.requirement}</dd></div>
              <div><dt>异常处理</dt><dd>{activeRule.requirement === 'RECORD_CHANGES' ? '仅记录变化' : (ACTION_LABELS[activeRule.action] ?? activeRule.action)}</dd></div>
              <div><dt>时间约束</dt><dd>{activeRule.timingText}</dd></div>
            </dl>
            <div className="vt-monitor-scope-row">
              <SelectField label="生效范围" value={scopeMode}
                options={[['GLOBAL', '全程并行'], ...(steps.length ? [['STAGE', '指定步骤阶段'] as [string, string]] : [])]}
                onChange={mode => {
                  if (mode === 'GLOBAL') onUpdateRuleScope(activeRule.id, '', '');
                  else if (steps.length) onUpdateRuleScope(activeRule.id, steps[0].step_id, steps[steps.length - 1].step_id);
                }}/>
              {scopeMode === 'STAGE' && steps.length > 0 && <>
                <SelectField label="开始步骤" value={startStepId}
                  options={endIdx < 0 ? stepOptions : stepOptions.slice(0, endIdx + 1)}
                  onChange={nextStart => onUpdateRuleScope(activeRule.id, nextStart, endStepId)}/>
                <SelectField label="结束步骤" value={endStepId}
                  options={stepOptions.slice(Math.max(startIdx, 0))}
                  onChange={nextEnd => onUpdateRuleScope(activeRule.id, startStepId, nextEnd)}/>
              </>}
            </div>
          </EditorCard>

          <EditorCard title="判读区间与内容" className="vt-test-verdict" resourceKey={`ref-body-${activeRule.id}`} open
            note={activeRule.intervalText} tools={null}>
            <dl className="vt-monitor-detail-grid is-wide">
              <div><dt>开始条件</dt><dd>{summarizeStart(activeRule.raw)}</dd></div>
              <div><dt>结束条件</dt><dd>{summarizeEnd(activeRule.raw)}</dd></div>
              <div><dt>判读内容</dt><dd>{activeRule.summary}</dd></div>
            </dl>
            <ReportSettings scope={activeRule.id} browse={browse} value={activeRule.report}
              onChange={report => onReportChange(activeRule.id, report)}/>
          </EditorCard>
        </>
      ) : (
        <EditorCard title="尚未引用过程判读规则" className="vt-test-verdict" resourceKey="ref-empty" open
          note="0 条" tools={<button type="button" className="vt-test-primary" disabled={busy} onClick={onOpenPicker}>+ 引用判读规则…</button>}>
          <div className="vt-monitor-empty-row">
            <span>从「判读」模块选择成熟规则或规则组加入本细则。</span>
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
