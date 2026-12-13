import React, { useEffect, useRef, useState } from 'react';
import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import { hasCommandDrag, readCommandDrag, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import type { ReviewTarget } from './review.js';
import { CommandShelf, commandStep } from './command-shelf.js';
import { loadCommands } from './command-options.js';
import { Empty, Status } from './components.js';
import { companionMonitoring, GlobalMonitoring, StageMonitoring } from './companion-monitoring.js';
import { StepEditor, type EditorResources, type TelemetryPicker } from './step-editor.js';
import { asJson, makeStep, move, newId, stepKinds, withSteps, type Json, type Specification, type Step, type StepKind } from './model.js';

export function Authoring({ specification, published, target, dirty, busy, onUpdate, onSave, onNew, onImport, onReview, onRemove, definitions, resources, browse, selection, select, loadMonitoringProfiles }: {
  specification?: Specification; published?: boolean; target?: ReviewTarget; dirty: boolean; busy: boolean;
  onUpdate(spec: Specification): void; onSave(): void; onNew(): void; onImport(): void; onReview(): void; onRemove(): void;
  definitions: Json[]; resources: EditorResources; browse?: TelemetryPicker; selection?: string; select?(id: string): void;
  loadMonitoringProfiles(): Promise<Json[]>;
}) {
  const editor = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = editor.current;
    if (!target || !root || target.stepId !== selection) return;
    if (!target.stepId) {
      root.querySelector<HTMLInputElement>('input[aria-label="细则名称"]')?.focus();
      return;
    }
    const inspector = root.querySelector<HTMLElement>('.vt-test-inspector');
    if (!inspector) return;
    const branch = target.branchIndex == null ? null : inspector.querySelector<HTMLElement>(`[data-branch-index="${target.branchIndex}"]`);
    const parent = branch ?? inspector;
    const group = target.group === 'command' ? parent.querySelector<HTMLElement>('.vt-test-payload, .vt-test-action')
      : target.group && parent.querySelector<HTMLElement>(`[data-criterion-group="${target.group}"]`);
    const row = group && target.criterionIndex != null
      ? group.querySelector<HTMLElement>(`[data-criterion-index="${target.criterionIndex}"]`) : null;
    const match = row ?? group ?? parent;
    for (let node: HTMLElement | null = match; node && node !== root; node = node.parentElement)
      if (node instanceof HTMLDetailsElement) node.open = true;
    root.querySelector('.vt-test-step-select[aria-current="step"]')?.scrollIntoView({ block: 'nearest' });
    match.scrollIntoView({ block: 'center', inline: 'nearest' });
    const field = match.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      match.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled])');
    field?.focus({ preventScroll: true });
    match.classList.add('vt-review-located');
    const timer = window.setTimeout(() => match.classList.remove('vt-review-located'), 3200);
    return () => { window.clearTimeout(timer); match.classList.remove('vt-review-located'); };
  }, [target, selection]);
  const [fallbackId, setFallbackId] = useState('');
  const setSelectedId = select ?? setFallbackId;
  const [draggedStepId, setDraggedStepId] = useState('');
  const [shelf, showShelf] = useState(false);
  const [dropAt, setDropAt] = useState<number>();
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState('');
  const pending = useRef<AbortController>();
  const latest = useRef(specification);
  latest.current = specification;
  useEffect(() => {
    setAdding(false); setProblem(''); setDropAt(undefined);
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [specification?.specification_id]);
  const [showMonitor, setShowMonitor] = useState(false);
  const [monitorProfiles, setMonitorProfiles] = useState<Json[]>([]);
  const [monitorFeedback, setMonitorFeedback] = useState('');
  const snapshot = asJson(specification?.monitoring_snapshot);
  const loadMonitor = showMonitor || !!(snapshot.profile_id ?? snapshot.profileId);
  useEffect(() => { setMonitorProfiles([]); }, [loadMonitoringProfiles]);
  useEffect(() => { setFallbackId(''); setShowMonitor(false); }, [specification?.specification_id]);
  useEffect(() => {
    if (!loadMonitor) return;
    let active = true;
    setMonitorFeedback('正在读取状态监视规则包…');
    loadMonitoringProfiles().then(profiles => {
      if (!active) return;
      setMonitorProfiles(profiles);
      setMonitorFeedback(profiles.length ? '' : '当前型号还没有保存状态监视规则包。');
    }).catch(error => {
      if (active) setMonitorFeedback(error instanceof Error ? error.message : String(error));
    });
    return () => { active = false; };
  }, [loadMonitor, showMonitor, loadMonitoringProfiles]);
  if (!specification) return <Empty title="开始编制测试细则" actions={<>
    <button className="vt-test-primary" onClick={onNew}>新建细则</button><button onClick={onImport}>导入 Excel…</button>
  </>}>从资源管理器打开已有细则，或编制一份新细则。</Empty>;
  const spec = specification;
  const steps = spec.steps ?? [];
  const requestedIndex = steps.findIndex(step => step.step_id === (selection ?? fallbackId));
  const selectedIndex = steps.length ? Math.max(requestedIndex, 0) : -1;
  const selected = steps[selectedIndex];
  const edit = (step: Step) => onUpdate(withSteps(spec, steps.map(item => item.step_id === step.step_id ? step : item)));
  const insert = (kind: StepKind = 'TEXT') => {
    const step = makeStep(kind);
    const at = selectedIndex < 0 ? steps.length : selectedIndex + 1;
    onUpdate(withSteps(spec, [...steps.slice(0, at), step, ...steps.slice(at)]));
    setSelectedId(step.step_id);
  };
  const addResource = async (item: CommandDrag, at = selectedIndex + 1) => {
    if (busy || pending.current || item.modelId !== spec.model_id) return;
    const request = new AbortController();
    pending.current = request;
    setAdding(true);
    setProblem('');
    try {
      const read = resources.readCommand;
      if (!read || resources.fileError) throw new Error(resources.fileError || '请先启用遥控插件。');
      const files = item.kind === 'bin' ? resources.bins : resources.protocols;
      if (!files.some(row => row.id === item.resourceId)) throw new Error('请刷新遥控资源后重试。');
      const commands = item.kind === 'command' ? await loadCommands(read, item.resourceId, request.signal) : [];
      const step = commandStep(item, resources, commands);
      if (item.kind === 'bin') {
        const result = await read('tc.bin.describe', { resourceId: item.resourceId }, request.signal);
        const type = asJson(result.metadata).targetType;
        if (type === 'standard' || type === 'dynamics') step.payload!.target_type = type;
      }
      if (request.signal.aborted) return;
      if (latest.current !== spec) throw new Error('细则已变化，请重新选择插入位置。');
      onUpdate(withSteps(spec, [...steps.slice(0, at), step, ...steps.slice(at)]));
      setSelectedId(step.step_id);
    } catch (error) {
      if (!request.signal.aborted) setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      if (pending.current === request) { pending.current = undefined; setAdding(false); }
    }
  };
  const dropIndex = (event: React.DragEvent) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-insert-index]');
    if (!row) return steps.length;
    const rect = row.getBoundingClientRect();
    return Number(row.dataset.insertIndex) + Number(event.clientY >= rect.top + rect.height / 2);
  };
  const duplicate = () => {
    if (!selected) return;
    const step = { ...structuredClone(selected), step_id: newId('step') };
    onUpdate(withSteps(spec, [...steps.slice(0, selectedIndex + 1), step, ...steps.slice(selectedIndex + 1)]));
    setSelectedId(step.step_id);
  };
  const remove = () => {
    if (!selected) return;
    const updated = steps.filter(step => step.step_id !== selected.step_id);
    onUpdate(withSteps(spec, updated));
    setSelectedId(updated[Math.min(selectedIndex, updated.length - 1)]?.step_id ?? '');
  };
  const reorder = (from: number, to: number) => {
    const reordered = move(steps, from, to);
    if (reordered !== steps) onUpdate(withSteps(spec, reordered));
  };
  const patch = (change: Partial<Specification>) => onUpdate({ ...spec, ...change });
  const monitoring = companionMonitoring(spec, monitorProfiles);
  const updateReport = (ruleId: string, report: ReportOptions) => patch({ monitoring_snapshot: {
    ...snapshot, reportByRule: { ...asJson(snapshot.reportByRule), [ruleId]: report },
  } });
  const updateGuards = (records: Json[]) => patch({ monitoring_snapshot: { ...snapshot, step_scoped_guards: records } });
  const stepIndexes = new Map(steps.map((step, index) => [step.step_id, index]));
  const stagesByStep = new Map<string, typeof monitoring.stages>();
  const unplacedStages: typeof monitoring.stages = [];
  const selectedStageRules = new Set<string>();
  for (const stage of monitoring.stages) {
    const first = stepIndexes.get(stage.start);
    const last = stepIndexes.get(stage.end);
    if (first === undefined || last === undefined || first > last) {
      unplacedStages.push(stage);
      continue;
    }
    const stages = stagesByStep.get(stage.start) ?? [];
    stages.push(stage);
    stagesByStep.set(stage.start, stages);
    if (first <= selectedIndex && selectedIndex <= last) {
      stage.guards.forEach(guard => selectedStageRules.add(guard.ruleId));
    }
  }
  const nextStageRule = monitoring.rules.find(rule => rule.enabled && !selectedStageRules.has(rule.id));
  const stageEditor = (stage: (typeof monitoring.stages)[number]) => <StageMonitoring
    key={stage.guards[0].index} stage={stage} steps={steps} monitoring={monitoring} onChange={updateGuards}
    browse={browse} onReportChange={updateReport}/>;
  return <section ref={editor} className="vt-test-stage" aria-label="细则编制" aria-busy={busy}>
    <div className="vt-test-document-bar">
      <div className="vt-test-document-title">
        <label><span className="vt-test-sr">细则名称</span><input aria-label="细则名称" placeholder="输入细则名称" value={spec.name} disabled={busy} onChange={event => patch({ name: event.target.value })}/></label>
        <span><Status value={dirty ? 'DRAFT' : published ? 'APPROVED' : spec.review_status}/>{dirty && <small>有未保存的修改</small>}</span>
      </div>
      <label className="vt-test-version">版本 <input aria-label="细则版本" value={spec.version} disabled={busy} onChange={event => patch({ version: event.target.value })}/></label>
      <div className="vt-test-actions">
        <button onClick={onSave} disabled={busy || (!dirty && !!spec.revision) || !spec.name.trim()}>保存草稿</button>
        <button className="vt-test-primary" onClick={onReview} disabled={busy || !spec.name.trim() || !steps.length}>{published && !dirty ? '查看发布版' : '送审'}</button>
      </div>
    </div>
    <div className="vt-test-toolbar">
      <div className="vt-test-actions">
        <button aria-expanded={shelf} disabled={busy} onClick={() => showShelf(!shelf)}>遥控资源</button>
        <button disabled={busy} onClick={() => insert()}>插入步骤</button>
        <button disabled={busy || !selected} onClick={duplicate}>复制</button>
        <button disabled={busy || !selected} onClick={remove}>删除</button>
        <button disabled={busy || selectedIndex < 1} aria-label="上移步骤" title="上移步骤" onClick={() => reorder(selectedIndex, selectedIndex - 1)}>↑</button>
        <button disabled={busy || !selected || selectedIndex === steps.length - 1} aria-label="下移步骤" title="下移步骤" onClick={() => reorder(selectedIndex, selectedIndex + 1)}>↓</button>
        <button disabled={busy || !selected || !nextStageRule || selectedStageRules.has('')}
          title={monitoring.profileValue ? '以选中步骤为起点' : '请先选择状态监视规则包'}
          onClick={() => {
            if (!selected || !nextStageRule) return;
            updateGuards([...monitoring.guardRecords, { rule_id: '', start_step_id: selected.step_id, end_step_id: selected.step_id, violation_action: 'ALARM' }]);
          }}>添加阶段监视</button>
      </div>
      <span className="vt-test-spacer"/>
      <button disabled={busy} onClick={onImport}>导入 Excel…</button>
      <button disabled={busy} onClick={onRemove}>删除草稿…</button>
    </div>
    <GlobalMonitoring unplaced={unplacedStages.length} busy={busy} monitoring={monitoring} warning={spec.telemetry_interruption_warning}
      browse={browse} onReportChange={updateReport} open={showMonitor} setOpen={setShowMonitor} feedback={monitorFeedback}
      selectProfile={profile_id => {
        if (profile_id === monitoring.profileValue) return;
        patch({ monitoring_snapshot: { ...snapshot, profile: undefined, profileId: undefined, profile_id, reportByRule: undefined,
          step_scoped_guards: profile_id ? monitoring.guardRecords : [] } });
      }} updateWarning={telemetry_interruption_warning => patch({ telemetry_interruption_warning })}>
      {unplacedStages.map(stageEditor)}
    </GlobalMonitoring>
    {shelf && <CommandShelf modelId={spec.model_id} resources={resources} busy={busy || adding} insert={item => void addResource(item)}/>}
    {problem && <p role="alert" className="vt-test-inline-alert">{problem}</p>}
    <fieldset className="vt-test-edit-layout" disabled={busy || adding}
      data-dropping={dropAt !== undefined} data-append={dropAt === steps.length}
      onDragOver={event => {
        if (busy || adding || !hasCommandDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDropAt(dropIndex(event));
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropAt(undefined);
      }}
      onDrop={event => {
        setDropAt(undefined);
        if (!hasCommandDrag(event.dataTransfer)) return;
        event.preventDefault();
        const item = readCommandDrag(event.dataTransfer, spec.model_id);
        if (!item) return setProblem('请拖入当前型号下的遥控协议、指令或 BIN 文件。');
        void addResource(item, dropIndex(event));
      }}>
      {steps.length ? <ol className="vt-test-step-list" aria-label="步骤列表">{steps.map((step, index) => (
        <li key={step.step_id} data-insert-index={index} data-insert={dropAt === index} onDragOver={event => { if (draggedStepId) event.preventDefault(); }}
          onDrop={event => {
            if (!draggedStepId) return;
            event.preventDefault();
            reorder(steps.findIndex(item => item.step_id === draggedStepId), index);
            setDraggedStepId('');
          }}>
          {stagesByStep.get(step.step_id)?.map(stageEditor)}
          <button className="vt-test-step-select" data-selected={index === selectedIndex} aria-current={index === selectedIndex ? 'step' : undefined}
          draggable={!busy} onDragStart={event => {
            event.dataTransfer.setData('text/plain', step.step_id);
            event.dataTransfer.effectAllowed = 'move';
            setDraggedStepId(step.step_id);
          }} onDragEnd={() => setDraggedStepId('')} onClick={() => setSelectedId(step.step_id)}>
          <span className="vt-test-step-index">{step.sequence}</span><span><strong>{step.step_name || '未命名步骤'}</strong><small>{stepKinds[step.step_kind]}</small></span>
        </button></li>
      ))}</ol> : <Empty title="细则还没有步骤" actions={<><button onClick={() => showShelf(true)}>选择遥控指令</button><button onClick={() => insert('VERDICT')}>添加判读步骤</button></>}>可将遥控协议、单条指令或 BIN 文件拖到这里。</Empty>}
      {selected && <StepEditor key={selected.step_id} step={selected} update={edit} resources={{ ...resources, stepTargets: steps.slice(selectedIndex + 1).map(step => ({ id: step.step_id, label: step.sequence + '. ' + (step.step_name || stepKinds[step.step_kind]) })) }} definitions={definitions}
        browse={browse}/>}
    </fieldset>
    <footer className="vt-test-footer">{adding && <span role="status">正在读取指令… </span>}{steps.length} 个步骤 <span>{steps.filter(step => step.require_manual_confirm).length} 个需人工确认</span></footer>
  </section>;
}
