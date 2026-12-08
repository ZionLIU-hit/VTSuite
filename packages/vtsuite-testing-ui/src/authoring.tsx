import React, { useEffect, useState } from 'react';
import { Empty, NumberField, SelectField, Status } from './components.js';
import { StepEditor, type EditorResources, type TelemetryPicker } from './step-editor.js';
import { asJson, changeStepKind, makeStep, move, newId, stepKinds, summarizeDispatch, summarizeExpectation, withSteps, type Json, type Specification, type Step, type StepKind } from './model.js';

export function Authoring({ specification, dirty, busy, onUpdate, onSave, onNew, onImport, onReview, onRemove, definitions, resources, browse, selection, select, loadMonitoringProfiles }: {
  specification?: Specification; dirty: boolean; busy: boolean;
  onUpdate(spec: Specification): void; onSave(): void; onNew(): void; onImport(): void; onReview(): void; onRemove(): void;
  definitions: Json[]; resources: EditorResources; browse?: TelemetryPicker; selection?: string; select?(id: string): void;
  loadMonitoringProfiles(): Promise<Json[]>;
}) {
  const [fallbackId, setFallbackId] = useState('');
  const selectedId = selection ?? fallbackId;
  const setSelectedId = select ?? setFallbackId;
  const [draggedRow, setDraggedRow] = useState('');
  const [mode, setMode] = useState<'table' | 'detail'>('table');
  const [showMonitor, setShowMonitor] = useState(false);
  const [monitorProfiles, setMonitorProfiles] = useState<Json[]>([]);
  const [monitorFeedback, setMonitorFeedback] = useState('');
  useEffect(() => { setFallbackId(''); setShowMonitor(false); }, [specification?.specification_id]);
  useEffect(() => {
    if (!showMonitor) return;
    let active = true;
    setMonitorFeedback('正在读取状态监视准则…');
    loadMonitoringProfiles().then(profiles => {
      if (!active) return;
      setMonitorProfiles(profiles);
      setMonitorFeedback(profiles.length ? '' : '当前型号还没有保存状态监视准则。');
    }).catch(error => {
      if (active) setMonitorFeedback(error instanceof Error ? error.message : String(error));
    });
    return () => { active = false; };
  }, [showMonitor, loadMonitoringProfiles]);
  if (!specification) return <Empty title="开始编制测试细则" actions={<>
    <button className="vt-test-primary" onClick={onNew}>新建细则</button><button onClick={onImport}>导入 Excel…</button>
  </>}>从资源管理器打开已有细则，或编制一份新细则。</Empty>;
  const spec = specification;
  const steps = spec.steps ?? [];
  const selectedIndex = steps.findIndex(step => step.step_id === selectedId);
  const selected = steps[selectedIndex];
  const edit = (step: Step) => onUpdate(withSteps(spec, steps.map(item => item.step_id === step.step_id ? step : item)));
  const insert = (kind: StepKind = 'TEXT') => {
    const step = makeStep(kind);
    const at = selectedIndex < 0 ? steps.length : selectedIndex + 1;
    onUpdate(withSteps(spec, [...steps.slice(0, at), step, ...steps.slice(at)]));
    setSelectedId(step.step_id);
  };
  const duplicate = () => {
    if (!selected) return;
    const step = { ...structuredClone(selected), step_id: newId('step') };
    onUpdate(withSteps(spec, [...steps.slice(0, selectedIndex + 1), step, ...steps.slice(selectedIndex + 1)]));
    setSelectedId(step.step_id);
  };
  const remove = () => {
    const updated = steps.filter(step => step.step_id !== selectedId);
    onUpdate(withSteps(spec, updated));
    setSelectedId(updated[Math.min(selectedIndex, updated.length - 1)]?.step_id ?? '');
  };
  const reorder = (from: number, to: number) => {
    const reordered = move(steps, from, to);
    if (reordered !== steps) onUpdate(withSteps(spec, reordered));
  };
  const patch = (change: Partial<Specification>) => onUpdate({ ...spec, ...change });
  const monitoring = asJson(spec.monitoring_snapshot);
  const embeddedProfile = asJson(monitoring.profile);
  const hasEmbeddedProfile = Object.keys(embeddedProfile).length > 0;
  const profileId = String(monitoring.profile_id ?? monitoring.profileId ?? '');
  const activeProfile = hasEmbeddedProfile ? embeddedProfile : monitorProfiles.find(profile => profile.profile_id === profileId);
  const profiles: [string, string][] = monitorProfiles.map(profile => [String(profile.profile_id), String(profile.name || profile.profile_id)]);
  const availableRules: [string, string][] = (Array.isArray(activeProfile?.groups) ? activeProfile.groups.map(asJson) : []).flatMap(group =>
    (Array.isArray(group.rules) ? group.rules.map(asJson) : []).map(rule => [String(rule.rule_id), [group.name, rule.name || rule.rule_id].filter(Boolean).join(' / ')] as [string, string]));
  const guards = Array.isArray(monitoring.step_scoped_guards) ? monitoring.step_scoped_guards as Json[] : [];
  return <section className="vt-test-stage" aria-label="细则编制" aria-busy={busy}>
    <div className="vt-test-document-bar">
      <div className="vt-test-document-title">
        <label><span className="vt-test-sr">细则名称</span><input aria-label="细则名称" placeholder="输入细则名称" value={spec.name} disabled={busy} onChange={event => patch({ name: event.target.value })}/></label>
        <span><Status value={dirty ? 'DRAFT' : spec.review_status}/>{dirty && <small>有未保存的修改</small>}</span>
      </div>
      <label className="vt-test-version">版本 <input aria-label="细则版本" value={spec.version} disabled={busy} onChange={event => patch({ version: event.target.value })}/></label>
      <div className="vt-test-actions">
        <button onClick={onSave} disabled={busy || (!dirty && !!spec.revision) || !spec.name.trim()}>保存草稿</button>
        <button className="vt-test-primary" onClick={onReview} disabled={busy || !spec.name.trim() || !steps.length}>送审</button>
      </div>
    </div>
    <div className="vt-test-toolbar">
      <div className="vt-test-segment" aria-label="编制视图">
        <button aria-pressed={mode === 'table'} onClick={() => setMode('table')}>表格速编</button>
        <button aria-pressed={mode === 'detail'} onClick={() => { setMode('detail'); if (!selected && steps[0]) setSelectedId(steps[0].step_id); }}>结构化精编</button>
      </div>
      <div className="vt-test-actions">
        <button disabled={busy} onClick={() => insert()}>插入步骤</button>
        <button disabled={busy || !selected} onClick={duplicate}>复制</button>
        <button disabled={busy || !selected} onClick={remove}>删除</button>
        <button disabled={busy || selectedIndex < 1} aria-label="上移步骤" title="上移步骤" onClick={() => reorder(selectedIndex, selectedIndex - 1)}>↑</button>
        <button disabled={busy || !selected || selectedIndex === steps.length - 1} aria-label="下移步骤" title="下移步骤" onClick={() => reorder(selectedIndex, selectedIndex + 1)}>↓</button>
      </div>
      <span className="vt-test-spacer"/>
      <button onClick={() => setShowMonitor(value => !value)} aria-expanded={showMonitor}>过程监视</button>
      <button disabled={busy} onClick={onImport}>导入 Excel…</button>
      <button disabled={busy} onClick={onRemove}>删除草稿…</button>
    </div>
    {showMonitor && <fieldset className="vt-test-process" disabled={busy}><legend>过程监视</legend>
      <div className="vt-test-form-grid">
        <SelectField label="状态监视准则" value={hasEmbeddedProfile ? '__embedded__' : profileId}
          options={ [['', '不使用'], ...(hasEmbeddedProfile ? [['__embedded__', String(embeddedProfile.name ?? '内嵌准则')] as [string, string]] : []), ...profiles] }
          onChange={profile_id => patch({ monitoring_snapshot: { ...monitoring, profile: undefined, profileId: undefined, profile_id } })}/>
        <label className="vt-test-check"><input type="checkbox" checked={!!spec.telemetry_interruption_warning?.enabled}
          onChange={event => patch({ telemetry_interruption_warning: { enabled: event.target.checked, timeout_ms: spec.telemetry_interruption_warning?.timeout_ms ?? 3000 } })}/>遥测中断提醒</label>
        {spec.telemetry_interruption_warning?.enabled && <NumberField label="中断时限（ms）" minimum={1} value={spec.telemetry_interruption_warning.timeout_ms}
          onChange={timeout_ms => patch({ telemetry_interruption_warning: { enabled: true, timeout_ms: timeout_ms ?? 3000 } })}/>}
      </div>
      {monitorFeedback && <p className="vt-test-muted" role="status">{monitorFeedback}</p>}
      {guards.map((guard, index) => {
        const opts = [['', '请选择'], ...steps.map(step => [step.step_id, step.step_name || '步骤 ' + step.sequence])] as [string, string][];
        const patchGuard = (change: Json) => patch({ monitoring_snapshot: { ...monitoring, step_scoped_guards: guards.map((item, n) => n === index ? { ...guard, ...change } : item) } });
        return <div key={index} className="vt-test-guard-row">
          <SelectField label="规则" value={String(guard.rule_id ?? '')} options={ [['', '请选择'], ...availableRules] }
            onChange={rule_id => patchGuard({ rule_id })}/>
          <label className="vt-test-field"><span>开始步骤</span><select value={String(guard.start_step_id ?? '')} onChange={event => patchGuard({ start_step_id: event.target.value })}>{opts.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
          <label className="vt-test-field"><span>结束步骤</span><select value={String(guard.end_step_id ?? '')} onChange={event => patchGuard({ end_step_id: event.target.value })}>{opts.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
          <label className="vt-test-field"><span>违例动作</span><select value={String(guard.violation_action ?? 'ALARM')} onChange={event => patchGuard({ violation_action: event.target.value })}>
            <option value="ALARM">告警</option><option value="ABORT_TEST">主动执行时中止</option>
          </select></label>
          <button onClick={() => patch({ monitoring_snapshot: { ...monitoring, step_scoped_guards: guards.filter((_, n) => n !== index) } })}>移除</button>
        </div>;
      })}
      <button disabled={!availableRules.length || !steps.length} onClick={() => patch({ monitoring_snapshot: { ...monitoring, step_scoped_guards: [...guards, { rule_id: '', start_step_id: '', end_step_id: '', violation_action: 'ALARM' }] } })}>添加步骤区间规则</button>
    </fieldset>}
    <fieldset className={'vt-test-edit-layout' + (mode === 'detail' ? ' vt-test-detail-layout' : '')} disabled={busy}>
      {steps.length ? mode === 'table' ? <div className="vt-test-table-scroll vt-test-steps"><table className="vt-test-table">
        <thead><tr><th>序号</th><th>步型</th><th>步骤 / 说明</th><th>指令摘要</th><th>触发</th><th>预期判据</th><th>超时</th><th>标志</th><th>状态</th></tr></thead>
        <tbody>{steps.map((step, index) => <tr key={step.step_id} data-selected={selectedId === step.step_id}
          onDragOver={event => { if (draggedRow) event.preventDefault(); }}
          onDrop={event => { event.preventDefault(); reorder(steps.findIndex(item => item.step_id === draggedRow), index); setDraggedRow(''); }}>
          <td><button className="vt-test-row-select" draggable onDragStart={event => {
            event.dataTransfer.setData('text/plain', step.step_id); event.dataTransfer.effectAllowed = 'move'; setDraggedRow(step.step_id);
          }} onDragEnd={() => setDraggedRow('')} onClick={() => setSelectedId(step.step_id)} aria-label={'配置步骤 ' + step.sequence}>{step.sequence}</button></td>
          <td><select aria-label={'步骤 ' + step.sequence + ' 步型'} value={step.step_kind} onChange={event => { setSelectedId(step.step_id); edit(changeStepKind(step, event.target.value as StepKind)); }}>
            {Object.entries(stepKinds).map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select></td>
          <td className="vt-test-step-title"><input aria-label={'步骤 ' + step.sequence + ' 名称'} placeholder="输入步骤名称" value={step.step_name}
            onChange={event => edit({ ...step, step_name: event.target.value })}/>
            {!!step.description && <small title={step.description}>{step.description}</small>}</td>
          <td><button className="vt-test-cell-action" type="button" onClick={() => setSelectedId(step.step_id)}>{step.payload?.command_id || (step.step_kind === 'COMMAND' ? '配置指令' : '—')}</button></td>
          <td className="vt-test-number">{summarizeDispatch(step.dispatch)}</td>
          <td className="vt-test-criterion-cell" title={summarizeExpectation(step.expectation)}>{summarizeExpectation(step.expectation) || '—'}</td>
          <td className="vt-test-number">{step.expectation?.timeout_ms ? step.expectation.timeout_ms + ' ms' : '—'}</td>
          <td><span className="vt-test-flag">{[step.establishes_anchor === 'T0' ? 'T0' : '', step.require_manual_confirm ? '确认' : ''].filter(Boolean).join(' / ') || '—'}</span></td>
          <td><Status value={step.step_name.trim() ? undefined : 'WARNING'}/></td>
        </tr>)}</tbody>
      </table></div> : <ol className="vt-test-step-list" aria-label="步骤列表">{steps.map(step => (
        <li key={step.step_id}><button data-selected={step.step_id === selectedId} onClick={() => setSelectedId(step.step_id)}>
          <span className="vt-test-step-index">{step.sequence}</span><span><strong>{step.step_name || '未命名步骤'}</strong><small>{stepKinds[step.step_kind]}</small></span>
        </button></li>
      ))}</ol> : <Empty title="细则还没有步骤" actions={<button onClick={() => insert('VERDICT')}>添加判读步骤</button>}>插入说明、指令或判读步骤来编排测试流程。</Empty>}
      {selected && <StepEditor key={selected.step_id} step={selected} update={edit} resources={{ ...resources, stepTargets: steps.slice(selectedIndex + 1).map(step => ({ id: step.step_id, label: step.sequence + '. ' + (step.step_name || stepKinds[step.step_kind]) })) }} definitions={definitions}
        browse={browse} close={mode === 'table' ? () => setSelectedId('') : undefined}/>}
    </fieldset>
    <footer className="vt-test-footer">{steps.length} 个步骤 <span>{steps.filter(step => step.require_manual_confirm).length} 个需人工确认</span></footer>
  </section>;
}
