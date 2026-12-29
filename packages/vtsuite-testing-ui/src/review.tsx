import { atomsOf } from './review-text.js';
import { CriterionLine, ReviewDefinitions, telemetryLabel } from './telemetry-label.js';
import { describeEnd, endTimingText, specificationEnd } from './end-strategy.js';
import { VersionPicker } from './version-picker.js';
import { ReviewHex, ReviewLayouts } from './review-hex.js';
import { reviewFieldLoader, reviewParameters, type ReviewLoader } from './review-fields.js';
import { specialDetails } from './special-commands.js';
import {stepGroups} from './step-groups.js';
import {describePhaseBoundary,describePhaseRuleBinding,isInitialPhase,phaseDisplayName,readPhaseBindings,type TestPhase} from './model.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Empty, Status, frozenInterfaceName } from './components.js';
import { formatDuration } from './duration.js';
import {
  aiItemOf, asJson, describeExpectation, preflightIssue, publicationCommands, stepKinds, summarizeAiProvenance, summarizeDispatch,
  summarizeExpectation, textOf, type Branch, type Expectation, type FrozenCommand, type Json, type Payload,
  type Preflight, type Publication, type Specification, type Step, type VersionNote,
} from './model.js';
import { AiBadge, AiEvidenceCard, AiSummaryPill } from './ai-provenance-ui.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';
import { ClockIcon } from './editor-card.js';
import { hasVerdict, ACTION_LABELS, REQ_LABELS, summarizeCriteriaGroup, summarizeMonitoringRules } from './companion-monitoring.js';

export type Diff = { changes: Json[]; previousRevision?: number };
export type LaunchMode = 'queue' | 'direct' | 'judge';
export type ReviewTarget = {
  stepId: string;
  group?: 'trigger' | 'expectation' | 'branch-trigger' | 'branch-expectation' | 'command';
  branchIndex?: number;
  criterionIndex?: number;
};
type ReviewProps = {
  browsing?: boolean;
  noteError?: string;
  onDeleteVersion?(row: Publication): Promise<void>;
  onSaveNote?(row: Publication, note: VersionNote): Promise<void>;
  onViewingRelease?(value: boolean): void;
  onLocate?(target: ReviewTarget): void;
  specification?: Specification; dirty: boolean; preflight?: Preflight; diff?: Diff; publications: Publication[];
  publication?: Publication; resources?: EditorResources; busy: boolean; onAuthor(): void; onCheck(): void; onApprove(): void;
  onSelectPublication(revision: number): void; onLaunch(mode: LaunchMode): void;
  onRestorePublication?(publication: Publication): void;
  onExportDelivery?(publication: Publication): void;
};
type Issue = {
  subject: string; problem: string; tone: 'bad' | 'warn'; target: ReviewTarget; nested: boolean;
};

export function reviewTarget(
  step: Step | undefined, byId: Map<string, Step>, field: string | undefined, branchIndex: number, index: number, code: unknown,
): ReviewTarget {
  // Expanded steps are read-only. Locate the parent call that is editable in this draft.
  if (!step) return { stepId: '' };
  if (step.call_step_id) {
    let current = step;
    const seen = new Set<string>();
    while (typeof current.call_step_id === 'string' && !seen.has(current.step_id)) {
      seen.add(current.step_id);
      const parent = byId.get(current.call_step_id);
      if (!parent) return { stepId: '' };
      current = parent;
    }
    return { stepId: current.step_id, group: 'command' };
  }
  const branch = branchIndex >= 0;
  const target: ReviewTarget = { stepId: step.step_id };
  if (branch) target.branchIndex = branchIndex;
  if (field === 'expectation') target.group = branch ? 'branch-expectation' : 'expectation';
  else if (field === 'dispatch' || field === 'criteria_group' || code === 'TEST_BRANCH_CRITERION_REQUIRED')
    target.group = branch ? 'branch-trigger' : 'trigger';
  else if (field === 'payload' || field === 'target_step_id' || branch) target.group = 'command';
  if (Number.isInteger(index) && index > 0) target.criterionIndex = index - 1;
  return target;
}

// A review can refer to hundreds of BINs. Build each lookup once per
// immutable resource snapshot instead of scanning the full catalog per row.
const resourceLabels = new WeakMap<ResourceChoice[], Map<string, string>>();
function resourceName(choices: ResourceChoice[] | undefined, id: unknown) {
  if (!choices || typeof id !== 'string') return '';
  let lookup = resourceLabels.get(choices);
  if (!lookup) {
    lookup = new Map();
    for (const item of choices) if (!lookup.has(item.id)) lookup.set(item.id, item.label);
    resourceLabels.set(choices, lookup);
  }
  const label = lookup.get(id);
  return label && label !== id ? label : '';
}
const protocolLabels = new WeakMap<object, Map<string, string>>();
function protocolName(resources: EditorResources | undefined, payload: Payload) {
  const rows = resources?.catalog?.rows;
  if (!rows?.length) return payload.command_id;
  let lookup = protocolLabels.get(rows);
  if (!lookup) {
    lookup = new Map();
    for (const row of rows) {
      const key = JSON.stringify([row.protocolResourceId, row.id]);
      if (!lookup.has(key)) lookup.set(key, row.label);
    }
    protocolLabels.set(rows, lookup);
  }
  return lookup.get(JSON.stringify([payload.protocol_resource_id, payload.command_id])) || payload.command_id;
}

function commandName(payload: Payload, resources?: EditorResources) {
  switch (payload.command_source) {
    case 'bin': case 'bin_artifact': return resourceName(resources?.bins, payload.bin_resource_id) ||
      resources?.binDiagnostics?.byId.get(payload.bin_resource_id ?? '')?.row?.label || 'BIN 指令文件';
    case 'memory_write': case 'firmware_memory': return '内存修改' + (payload.command_id ? ' · ' + payload.command_id : '');
    default: {
      const label = protocolName(resources, payload);
      const kind = payload.special_command?.kind;
      const special = kind === 'parameter_injection' ? '参数注入' : kind === 'telemetry_replacement' ? '遥测替换' : '';
      return [special, label].filter(Boolean).join(' · ') || '未选指令';
    }
  }
}

function branchesOf(step: Step): Branch[] {
  return step.payload?.conditional_branches?.length ? step.payload.conditional_branches
    : Array.isArray(step.conditional_branches) ? step.conditional_branches : [];
}

function action(step: Step, steps: Step[], resources?: EditorResources) {
  if (step.expanded_call || step.step_kind === 'CALL') {
    const call = asJson(step.expanded_call ?? step.payload);
    const name = resourceName(resources?.specifications, call.specification_id ?? call.call_specification_id);
    return (name || '引用细则') + (call.publication_revision ? ' · 第 ' + call.publication_revision + ' 版' : '');
  }
  if (step.step_kind === 'CONDITIONAL_SINGLE' || step.payload?.dispatch_mode === 'CONDITIONAL_SINGLE')
    return branchesOf(step).length + ' 个分支';
  if (step.step_kind === 'COMMAND') return commandName(step.payload ?? {}, resources);
  if (step.step_kind === 'JUMP') {
    const index = steps.findIndex(item => item.step_id === (step.target_step_id ?? step.payload?.target_step_id));
    return index < 0 ? '未选跳转目标' : '转至第 ' + (index + 1) + ' 步';
  }
  return step.step_kind === 'VERDICT' ? '仅判读' : step.description || '说明';
}

function targetLabel(command: FrozenCommand) {
  const endpoint = command.interface_snapshot;
  const channel = frozenInterfaceName(command);
  const address = endpoint?.host && endpoint.port ? endpoint.host + ':' + endpoint.port : endpoint?.host;
  return [channel, address].filter(Boolean).join(' · ');
}

function IssueList({ items, onLocate, busy }: { items: Issue[]; onLocate?: ReviewProps['onLocate']; busy?: boolean }) {
  return <ul className="vt-review-issues">{items.map((item, index) => {
    const label = item.nested ? '定位引用' : item.target.stepId ? '定位修改' : '返回编制';
    return <li key={index} data-severity={item.tone}>
      <b data-tone={item.tone}>{item.tone === 'bad' ? '阻断' : '警告'}</b>
      <span className="vt-review-subject">{item.subject || (item.target.stepId ? '步骤设置' : '细则设置')}</span>
      <span className="vt-review-problem">{item.problem}</span>
      {onLocate && <button type="button" disabled={busy} onClick={() => onLocate(item.target)}
        aria-label={[label, item.subject, item.problem].filter(Boolean).join(' ')}>{label}</button>}
    </li>;
  })}</ul>;
}

function Criteria({ value, title, timing, fallback }: {
  value?: Expectation | null; title?: string; timing?: React.ReactNode; fallback?: string;
}) {
  const lines = describeExpectation(value);
  const atoms = atomsOf(value);
  const multiple = atoms.length > 1;
  if (!title && !lines.length) return null;
  return <>
    {(title || multiple) && <h4>{title}
      {multiple && <span className="vt-review-logic">{value?.logic === 'OR' ? '任一满足' : '全部满足'} · {atoms.length} 条</span>}
      {timing && (typeof timing === 'string' ? <small>{timing}</small> : timing)}
    </h4>}
    {lines.length ? <div className="vt-review-criteria">
      {atoms.map((atom, i) => {
        // describeExpectation prefixes a logic line for groups. The heading already carries it.
        const index = multiple ? i + 1 : i;
        return <div key={i} className="vt-review-criterion" data-formula={atom?.kind === 'FORMULA' || atom?.expression != null || undefined}>
          <CriterionLine group={value} index={index} text={lines[index]}/>
        </div>;
      })}
    </div> : fallback}
  </>;
}

function TimingBadge({ compact, full, subtle }: { compact: string; full: string; subtle?: boolean }) {
  return <span className={'vt-review-timing' + (subtle ? ' is-default' : '')} title={compact !== full ? full : undefined}>
    <ClockIcon /><span>{compact}</span>
  </span>;
}

function ResultCriteria({ value }: { value?: Expectation }) {
  if (!atomsOf(value).length) return null;
  const parts = [
    value?.timeout_ms ? '判读时限 ' + formatDuration(value.timeout_ms) : '不限时',
    !!value?.stable_for_ms && '连续满足 ' + formatDuration(value.stable_for_ms),
    !!value?.start_delay_ms && '开始延迟 ' + formatDuration(value.start_delay_ms),
    !!value?.after_condition_delay_ms && '满足后延时 ' + formatDuration(value.after_condition_delay_ms),
    !!value?.max_age_ms && '有效期 ' + formatDuration(value.max_age_ms),
  ].filter(Boolean) as string[];
  const hasCustom = !!(value?.timeout_ms || value?.stable_for_ms || value?.start_delay_ms || value?.after_condition_delay_ms || value?.max_age_ms);
  const compact = hasCustom ? parts.join(' · ') : '不限时';
  return <section><Criteria title="结果判读" value={value} timing={<TimingBadge compact={compact} full={parts.join(' · ')} subtle={!hasCustom}/>}/></section>;
}

function Parameters({ payload, commands, loader }: { payload: Payload; commands: FrozenCommand[]; loader?: ReviewLoader }) {
  const protocol = payload.protocol_resource_id, id = payload.command_id;
  const version = textOf(asJson(commands[0]?.dependency).protocol_sha256);
  const [description, setDescription] = useState<{ fields: Json[]; message?: string }>();
  useEffect(() => {
    setDescription(undefined);
    if (!loader || !id || !protocol || ['bin', 'bin_artifact'].includes(payload.command_source ?? '')) return;
    let current = true;
    loader.load(protocol, id, version).then(fields => {
      if (current) setDescription({ fields });
    }, error => {
      if (current) setDescription({ fields: [], message: error instanceof Error && error.message.startsWith('协议版本')
        ? error.message : '未读取到协议含义，仅显示原参数值' });
    });
    return () => { current = false; };
  }, [id, protocol, version, loader, payload.command_source]);
  const special = useMemo(() => specialDetails(payload), [payload]);
  const { rows, notes } = reviewParameters(payload, commands, description?.fields ?? [], special?.key);
  if (special) rows.push(...special.rows);
  if (!rows.length && !notes.length && !description?.message) return null;
  return <section className="vt-review-parameter-block">
    <h4>指令参数{notes.length > 0 && <small>{notes.join(' · ')}</small>}</h4>
    {rows.length > 0 && <dl className="vt-review-parameters">{rows.map(({ name, value, hex }, index) =>
      <div key={index}><dt>{name}</dt><dd>{value}{hex && <> (<code>{hex}</code>)</>}</dd></div>)}</dl>}
    {description?.message && <small>{description.message}</small>}
  </section>;
}

export function ReviewBytes({ commands, multipleTargets }: { commands: FrozenCommand[]; multipleTargets: boolean }) {
  return <>{commands.map((command, index) => {
    return <div key={index + '-' + (command.wire_sha256 || command.payload_sha256 || '')}>
      {commands.length > 1 && <b>{command.command_id || '指令 ' + (index + 1)}</b>}
      {multipleTargets && <small>{targetLabel(command)}</small>}
      <ReviewHex command={command}/>
    </div>;
  })}</>;
}

function Metadata({ payload, resources, commands, showTargets }: {
  payload?: Payload; resources?: EditorResources; commands: FrozenCommand[]; showTargets: boolean;
}) {
  const [bytes, setBytes] = useState(false);
  const protocol = resourceName(resources?.protocols, payload?.protocol_resource_id);
  const targets = showTargets ? [...new Set(commands.map(targetLabel).filter(Boolean))] : [];
  if (!commands.length && !protocol) return null;
  return <footer className="vt-review-metadata">
    {protocol && <span>{protocol}</span>}
    {targets.length > 0 && <span>发送至 {targets.map((target, i) => {
      const separator = target.lastIndexOf(' · ');
      const name = separator < 0 ? target : target.slice(0, separator);
      const address = separator < 0 ? '' : target.slice(separator + 3);
      return <React.Fragment key={target}>{i > 0 && '、'}{name}{address && <> · <code>{address}</code></>}</React.Fragment>;
    })}</span>}
    {commands.length > 0 && <button type="button" aria-expanded={bytes} onClick={() => setBytes(open => !open)}>
      {bytes ? '收起' : '查看'}指令字节（HEX）{commands.length > 1 && ' · ' + commands.length + ' 条'}
    </button>}
    {bytes && <div className="vt-review-encoded"><ReviewBytes commands={commands} multipleTargets={targets.length > 1}/></div>}
  </footer>;
}

function CriterionSummary({ group, fallback }: { group?: Expectation | null; fallback?: string }) {
  const count = group?.atoms?.length || (Array.isArray(group?.criteria) ? group.criteria.length : 0);
  if (count > 1) return <span className="vt-review-logic">{group?.logic === 'OR' ? '任一满足' : '全部满足'} · {count} 条判据</span>;
  const summary = summarizeExpectation(group);
  return summary ? <CriterionLine group={group} index={0} text={summary}/> : fallback || <span className="vt-review-na">—</span>;
}

function ActionLabel({ name, payload }: { name: string; payload?: Payload }) {
  const id = payload?.command_id;
  if (!id || !name.includes(id)) return <>{name}</>;
  const index = name.indexOf(id);
  return <>{name.slice(0,index)}<code>{id}</code>{name.slice(index + id.length)}</>;
}

type RowProps = {
  step: Step; index: number; name: string; frozen?: Json; resources?: EditorResources; loader?: ReviewLoader;
  issues: Issue[]; checked: boolean; showTargets: boolean; onLocate?: ReviewProps['onLocate']; busy?: boolean;
  document?: Specification;
};

export function ReviewDetails(props: RowProps) {
  const { step, index, name, frozen, resources, showTargets, loader } = props;
  const dispatch = step.dispatch;
  const branches = branchesOf(step);
  const command = step.step_kind === 'COMMAND' && !branches.length;
  const conditional = dispatch?.mode === 'CONDITION' || !!summarizeExpectation(dispatch?.criteria_group);
  const timed = dispatch?.delay_ms || dispatch?.after_condition_delay_ms || dispatch?.anchor?.startsWith('ANCHOR_');
  const commands = !branches.length && frozen ? publicationCommands([frozen]) : [];
  const masterTrace = !!step.description && /^主控 #\d+\s*·/.test(step.description.trim());
  return <div className="vt-review-detail">
    <AiEvidenceCard spec={props.document} itemKey={step.step_id} subject={`第 ${index + 1} 步`} readOnly/>
    {step.description && step.description !== name && !masterTrace && <p>{step.description}</p>}
    <div className="vt-review-rows">
      {(conditional || timed) && <section>
        <Criteria title="步骤触发" value={conditional ? dispatch?.criteria_group : undefined}
          timing={conditional ? (() => {
            const limitText = '等待上限 ' + (dispatch?.timeout_ms ? formatDuration(dispatch.timeout_ms) : '不限时');
            const extras = [
              !!dispatch?.delay_ms && '开始延迟 ' + formatDuration(dispatch.delay_ms),
              !!dispatch?.criteria_group?.stable_for_ms && '连续满足 ' + formatDuration(dispatch.criteria_group.stable_for_ms),
              !!dispatch?.after_condition_delay_ms && '满足后延时 ' + formatDuration(dispatch.after_condition_delay_ms),
              !!dispatch?.criteria_group?.max_age_ms && '有效期 ' + formatDuration(dispatch.criteria_group.max_age_ms),
            ].filter(Boolean) as string[];
            const full = [limitText, ...extras].join(' · ');
            const hasCustom = !!(dispatch?.timeout_ms || extras.length);
            return <TimingBadge compact={full} full={full} subtle={!hasCustom}/>;
          })() : undefined}
          fallback={conditional ? '未设置触发条件' : undefined}/>
        {!conditional && timed ? <div>{summarizeDispatch(dispatch)}</div> : null}
        {conditional && dispatch?.anchor?.startsWith('ANCHOR_') && <div className="vt-review-anchor">基于 {dispatch.anchor === 'ANCHOR_T0' ? 'T0' : dispatch.anchor === 'ANCHOR_F0' ? 'F0' : dispatch.anchor==='ANCHOR_PHASE'?'本阶段进入':dispatch.anchor}</div>}
      </section>}
      <ResultCriteria value={step.expectation}/>
      {command && <Parameters payload={step.payload ?? {}} commands={commands} loader={loader}/>}
    </div>
    {!branches.length && <Metadata payload={step.payload} resources={resources} commands={commands} showTargets={showTargets}/>}
    {branches.map((branch, index) => {
      const compiled = (frozen?.compiled_branches as Json[] | undefined)?.find(row => row.branch_id === branch.branch_id);
      const physical = compiled ? publicationCommands([compiled]) : [];
      const payload = branch.payload ?? branch;
      return <div className="vt-review-branch" key={branch.branch_id || index}>
        <strong>{branch.name || '分支 ' + (index + 1)}　<ActionLabel name={commandName(payload, resources)} payload={payload}/></strong>
        <div className="vt-review-rows">
          <section><Criteria title="分支触发" value={branch.criteria_group ?? branch.dispatch?.criteria_group} fallback="未设置触发条件"/></section>
          <ResultCriteria value={branch.expectation}/>
          <Parameters payload={payload} commands={physical} loader={loader}/>
        </div>
        <Metadata payload={payload} resources={resources} commands={physical} showTargets={showTargets}/>
      </div>;
    })}
  </div>;
}

function ReviewRow(props: RowProps & { expanded: boolean; toggle(): void }) {
  const { step, index, name, issues, checked, expanded, toggle, document } = props;
  const first = issues[0];
  const kind = step.expanded_call ? 'CALL' : step.step_kind;
  const ai = aiItemOf(document, step.step_id);
  return <>
    <tr className="vt-review-summary" data-grouped={!!step.step_group || undefined}
      data-ai-row={ai ? (ai.reviewed ? 'reviewed' : ai.blocking ? 'blocking' : 'unreviewed') : undefined}
      onClick={toggle} data-open={expanded}>
      <td><button type="button" aria-expanded={expanded} aria-label={(expanded ? '收起' : '展开') + '第 ' + (index + 1) + ' 步'}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>{index + 1}</button></td>
      <td><strong>{step.step_name || '未命名步骤'}</strong>
        <span className="vt-review-kind" data-kind={kind}>{stepKinds[kind]}</span>
        <AiBadge item={ai} compact/>
        {(step.require_manual_confirm || step.establishes_anchor) && <small>
          {[step.require_manual_confirm && '需人工确认', step.establishes_anchor && '建立 ' + step.establishes_anchor].filter(Boolean).join(' · ')}
        </small>}
      </td>
      <td><CriterionSummary group={step.dispatch?.criteria_group} fallback={summarizeDispatch(step.dispatch)}/></td>
      <td><ActionLabel name={name} payload={step.payload}/></td>
      <td><CriterionSummary group={step.expectation}/></td>
      {checked && <td>{first ? <span data-tone={first.tone}>
        <b>{issues.length} 项问题</b>
      </span> : <span data-tone="good">通过</span>}</td>}
    </tr>
    {!!issues.length && <tr><td className="vt-review-findings" colSpan={checked ? 6 : 5}>
      <IssueList items={issues} onLocate={props.onLocate} busy={props.busy}/>
    </td></tr>}
    {expanded && <tr><td className="vt-review-expanded" colSpan={checked ? 6 : 5}><ReviewDetails {...props}/></td></tr>}
  </>;
}

function MoreActions({ children }: { children: React.ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (menu.current && !menu.current.contains(event.target as Node)) menu.current.open = false;
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  return <details className="vt-review-more" ref={menu}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
    onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }}>
    <summary>更多操作</summary>
    <div onClick={() => { if (menu.current) menu.current.open = false; }}>{children}</div>
  </details>;
}

export function Review(props: ReviewProps) {
  const { specification, publication, dirty } = props;
  if (!specification && !publication?.specification)
    return <Empty title="选择待审核的测试细则" actions={<button onClick={props.onAuthor}>返回编制</button>}>保存草稿后，可以核对步骤清单、判据与固化指令。</Empty>;
  return <VersionReview key={[specification?.specification_id ?? publication?.specification_id, specification?.revision, dirty, props.publications[0]?.publication_revision].join('/')} {...props}/>;
}

function VersionReview({
  specification, dirty, preflight, publications, publication, resources, busy, browsing,
  noteError, onSaveNote, onDeleteVersion, onViewingRelease, onAuthor, onCheck, onApprove, onLocate, onSelectPublication, onLaunch, onRestorePublication, onExportDelivery,
}: ReviewProps) {
  // The controller also loads the latest release while reviewing an unpublished draft.
  // Keep the displayed document, validation results, bytes and executable version together.
  const [view, setView] = useState<'draft' | 'release'>();
  const matchesDraft = !dirty && !!specification?.revision && publication?.specification_id === specification.specification_id &&
    (publication.specification?.revision === specification.revision ||
      (!!preflight?.source_spec_sha256 && publication.source_spec_sha256 === preflight.source_spec_sha256));
  const alreadyPublished = matchesDraft || (!dirty && !!preflight?.source_spec_sha256 &&
    publications.some(item => item.source_spec_sha256 === preflight.source_spec_sha256));
  const showRelease = !specification || view === 'release' || (!view && matchesDraft && !preflight?.errors?.length && !preflight?.warnings?.length);
  const release = showRelease ? publication : undefined;
  useEffect(() => { onViewingRelease?.(!!release); }, [!!release]);
  const document = release?.specification ?? specification!;
  const check = !release && !dirty ? preflight : undefined;
  const errors = check?.errors ?? [], warnings = check?.warnings ?? [];
  const steps = Array.isArray(check?.expanded_steps) && check.expanded_steps.length
    ? check.expanded_steps as Step[] : document.steps ?? [];
  const loader = useMemo(() => resources?.readCommand && reviewFieldLoader(resources.readCommand),
    [resources?.readCommand, resources?.fileRevision, check, release]);
  useEffect(() => () => loader?.dispose(), [loader]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const allExpanded = steps.length > 0 && steps.every(step => expanded.has(step.step_id));
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [showMonitor, setShowMonitor] = useState(false);
  const tabId = React.useId();
  const snapshot = release?.monitoring_snapshot ?? document.monitoring_snapshot;
  const end = specificationEnd(document, snapshot);
  const monRules = useMemo(() => summarizeMonitoringRules(asJson(snapshot)), [snapshot]);
  const warning = document.telemetry_interruption_warning;
  useEffect(() => {
    setExpanded(previous => previous.size ? new Set() : previous);
    setOnlyProblems(false);
    setShowMonitor(false);
  }, [release?.publication_revision]);
  const frozen = release?.frozen_steps ?? check?.frozen_steps ?? [];
  const frozenByStep = new Map(frozen.map(entry => [entry.step_id, entry]));
  const commands = publicationCommands(frozen);
  const stepsById = new Map(steps.map(step => [step.step_id, step]));
  const issues = new Map<number, Issue[]>();
  for (const [items, tone] of [[errors, 'bad'], [warnings, 'warn']] as const) {
    for (const item of items) {
      const { stepIndex, subject, problem, field, index, branchIndex } = preflightIssue(item, steps);
      const step = steps[stepIndex];
      const current = issues.get(stepIndex) ?? [];
      current.push({ tone, subject, problem, nested: !!step?.call_step_id,
        target: reviewTarget(step, stepsById, field, branchIndex, index, asJson(item).code) });
      issues.set(stepIndex, current);
    }
  }

  const diagnostics = resources?.binDiagnostics;
  const byStep = release ? diagnostics?.releaseByStep : diagnostics?.byStep;
  let invalidFiles = 0, changedFiles = 0;
  if (byStep?.size) steps.forEach((step, index) => {
    for (const issue of byStep.get(step.step_id) ?? []) {
      const branch = issue.branchId ? branchesOf(step).findIndex(b => b.branch_id === issue.branchId) : -1;
      const rows = issues.get(index) ?? [];
      const changed = issue.kind === 'changed';
      if (changed) changedFiles++; else invalidFiles++;
      const subject = (branch >= 0 ? '分支 ' + (branch + 1) + ' · ' : '') + issue.label;
      rows.push({ tone: changed ? 'warn' : 'bad', subject, problem: issue.message, nested: !!step.call_step_id,
        target: reviewTarget(step, stepsById, 'payload', branch, -1, '') });
      issues.set(index, rows);
    }
  });
  const aiSummary = summarizeAiProvenance(document);
  if (!release && aiSummary.blockingUnreviewed > 0) {
    const stepIndexById = new Map(steps.map((s, i) => [s.step_id, i]));
    const ruleNameById = new Map(monRules.map(r => [r.id, r.name || r.id]));
    for (const key of aiSummary.blockingKeys) {
      const item = aiItemOf(document, key);
      if (!item) continue;
      const stepIdx = stepIndexById.get(key);
      const bucket = stepIdx !== undefined ? stepIdx : -1;
      const rows = issues.get(bucket) ?? [];
      const subject = stepIdx !== undefined
        ? `AI 待复核 · 第 ${steps[stepIdx].sequence} 步`
        : key === '$' ? 'AI 待复核 · 细则总览'
        : key === 'end_strategy' ? 'AI 待复核 · 结束策略'
        : document.phases?.some(p => p.phase_id === key) ? `AI 待复核 · 阶段「${phaseDisplayName(document.phases, key)}」`
        : ruleNameById.has(key) ? `AI 待复核 · 过程判读「${ruleNameById.get(key)}」`
        : `AI 待复核 · ${key}`;
      rows.push({
        tone: 'bad',
        subject,
        problem: item.pending || item.reason || '需人工复核确认后方可批准发布。',
        nested: false,
        target: { stepId: stepIdx !== undefined ? steps[stepIdx].step_id : '' },
      });
      issues.set(bucket, rows);
    }
  }
  const affected = [...issues.keys()].filter(index => index >= 0).length;
  const aiBlocked = !release && aiSummary.blockingUnreviewed > 0;
  const blocked = !!release?.read_only_snapshot || !!invalidFiles || aiBlocked;
  const hasStatus = !!check || !!byStep?.size || aiBlocked;
  const visibleStep = (index: number) => !affected || !onlyProblems || issues.has(index);
  // Filtering to problematic steps may hide a group's first step.
  const headings = new Map<number,string>();
  for (const group of stepGroups(steps)) {
    let first=group.start;
    while (first<=group.end && !visibleStep(first)) first++;
    if (first<=group.end) headings.set(first,group.name);
  }
  if (document.phases?.length) {
    let previous: string | undefined;
    steps.forEach((step,index)=>{
      if (!visibleStep(index)) return;
      const phaseId = step.phase_id ?? '';
      if (phaseId !== previous && phaseId) headings.set(index,phaseDisplayName(document.phases!,phaseId));
      if (previous && !phaseId && !headings.has(index)) headings.set(index,'未分阶段的步骤');
      previous = phaseId;
    });
  }
  return <section className="vt-test-stage vt-test-review" aria-label={browsing ? '细则预览' : '审核固化'} aria-busy={busy}>
    <div className="vt-test-document-bar">
      <div className="vt-test-document-title">
        <h2 title={document.name}>{document.name || '未命名细则'}</h2>
        <Status value={release || alreadyPublished ? 'APPROVED' : dirty ? 'DRAFT' : document.review_status}/>
        <AiSummaryPill spec={document}/>
        {browsing && <span className="vt-test-muted">{dirty && !release ? '只读 · 有未保存修改' : '只读'}</span>}
        {publications.length > 0 && <VersionPicker name={document.name} rows={publications} selected={release?.publication_revision}
          busy={busy} draft={!!specification} published={alreadyPublished} save={onSaveNote} remove={onDeleteVersion} error={noteError} choose={value => {
            if (value === undefined) { setView('draft'); return; }
            setView('release');
            if (value !== publication?.publication_revision) onSelectPublication(value);
          }}/>}
      </div>
      <div className="vt-test-actions">
        {specification && <button onClick={onAuthor} disabled={busy}>{browsing ? '继续编辑' : '返回编制'}</button>}
        {release ? <>
          <button disabled={busy || blocked} onClick={() => onLaunch('queue')}>加入测试序列…</button>
          <button className="vt-test-primary" disabled={busy || blocked} onClick={() => onLaunch('direct')}>直接执行…</button>
          {onExportDelivery && <button disabled={busy || blocked}
            title="导出测试细则、Word、关联 BIN 和接口封装清单" onClick={() => onExportDelivery(release)}>导出交付包…</button>}
          <MoreActions>
            <button disabled={busy || blocked} onClick={() => onLaunch('judge')}>伴随判读…</button>
            {onRestorePublication && <button disabled={busy || dirty} title={dirty ? '请先保存当前草稿' : undefined}
              onClick={() => onRestorePublication(release)}>恢复为草稿</button>}
          </MoreActions>
        </> : !browsing && <>
          <button onClick={onCheck} disabled={busy || dirty || !document.revision}>重新预检</button>
          {!alreadyPublished && <button className="vt-test-primary" onClick={onApprove}
            title={aiBlocked ? `存在 ${aiSummary.blockingUnreviewed} 项未复核的 AI 阻断项，请返回编制页逐项复核后再发布` : undefined}
            disabled={busy || dirty || document.review_status !== 'PENDING_REVIEW' || !check || errors.length > 0 || blocked || !!changedFiles}>
            批准并固化发布
          </button>}
        </>}
      </div>
    </div>

    {release?.read_only_snapshot && <div role="alert" className="vt-test-inline-alert">
      正在查看原发布快照。{release.source_error} 修复后将重新检查，当前不可执行或导出。
      <button type="button" disabled={busy} onClick={() => { diagnostics?.refresh(); onSelectPublication(release.publication_revision); }}>重新检查</button>
    </div>}
    {!!release?.linked_bin_updates?.length && <div className="vt-test-positive-note" role="status">
      已按当前登记文件更新 {release.linked_bin_updates.length} 条指令，导出和下次启动会重新读取。
    </div>}
    <div className="vt-test-review-content">
      <section className="vt-test-review-section">
        {!!document.phases?.length&&<details className="vt-phase-review"><summary>阶段（{document.phases.length}）</summary>
          {document.initial_state_note && !document.phases.some(isInitialPhase) && <p>{document.initial_state_note}</p>}
          {document.phases.map(p=><div key={p.phase_id}><div><strong>{phaseDisplayName(document.phases!,p.phase_id)} <AiBadge item={aiItemOf(document, p.phase_id)} compact/></strong>
              <div>{p.description || (isInitialPhase(p) && document.initial_state_note)}</div></div>
            <span>{describePhaseBoundary(p.enter,'enter',isInitialPhase(p))}</span><span>{describePhaseBoundary(p.exit,'exit',isInitialPhase(p))}</span></div>)}
        </details>}
        <div className="vt-test-section-head">
          <div className="vt-author-left-tabs" role="tablist" aria-label="审核视图" onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const monitor = event.key === 'Home' ? false : event.key === 'End' ? true : !showMonitor;
            setShowMonitor(monitor);
            event.currentTarget.querySelectorAll('button')[monitor ? 1 : 0]?.focus();
          }}>
            <button type="button" role="tab" id={tabId + '-steps'} aria-controls={tabId + '-steps-panel'}
              aria-selected={!showMonitor} tabIndex={showMonitor ? -1 : 0} onClick={() => setShowMonitor(false)}>
              执行步骤 <small>{steps.length}</small>
            </button>
            <button type="button" role="tab" id={tabId + '-monitor'} aria-controls={tabId + '-monitor-panel'}
              aria-selected={showMonitor} tabIndex={showMonitor ? 0 : -1} onClick={() => setShowMonitor(true)}>
              过程判读 <small>{monRules.length}</small>
            </button>
          </div>
          <div className="vt-test-check-pills">

            {check && <>
              <span data-tone={errors.length ? 'bad' : 'good'}><b>{errors.length}</b> 阻断</span>
              <span data-tone={warnings.length ? 'warn' : 'neutral'}><b>{warnings.length}</b> 警告</span>
            </>}
            {!!invalidFiles && <span data-tone="bad">{invalidFiles} 处引用异常</span>}
            {!!changedFiles && <span data-tone="warn">{changedFiles} 处变化</span>}
            {!showMonitor && !!affected && <button type="button" aria-pressed={onlyProblems} onClick={() => setOnlyProblems(value => !value)}>
              {onlyProblems ? '显示全部步骤' : '仅看问题步骤（' + affected + '）'}
            </button>}
            {warning?.enabled && <span>中断提醒 {formatDuration(warning.timeout_ms ?? 3000)}</span>}
            {!showMonitor && !!commands.length && <span><b>{commands.length}</b> 条指令</span>}
            {!showMonitor && steps.length > 0 && <button type="button" className="vt-review-toggle-all"
              onClick={() => setExpanded(allExpanded ? new Set() : new Set(steps.map(step => step.step_id)))}>
              {allExpanded ? '全部收起' : '全部展开'}
            </button>}
          </div>
        </div>
        {!browsing && !release && !check && <p className="vt-test-muted">{dirty ? '草稿有未保存修改，请返回编制页保存后再预检。' : '请重新预检以核对步骤与指令。'}</p>}
        {issues.has(-1) && <IssueList items={issues.get(-1)!} onLocate={release && !matchesDraft ? undefined : onLocate} busy={busy}/>}
        <div role="tabpanel" id={tabId + '-steps-panel'} aria-labelledby={tabId + '-steps'}
          className="vt-test-table-scroll" hidden={showMonitor} tabIndex={0}>
          {!steps.length ? <p className="vt-test-muted">当前细则暂无步骤。</p>
            : <table className="vt-test-table vt-test-review-steps">
              <thead><tr><th>步骤</th><th>名称</th><th>触发时机</th><th>动作 / 指令</th><th>预期判据</th>{hasStatus && <th>{release ? '引用检查' : '预检'}</th>}</tr></thead>
              <ReviewLayouts.Provider value={(release ?? check)?.review_layouts}>
              <tbody key={release?.publication_revision ?? 'draft'}>{steps.map((step, index) =>
                visibleStep(index) && <React.Fragment key={step.step_id || index}>
                {headings.has(index) && <tr className="vt-review-group"><td colSpan={hasStatus ? 6 : 5}><span className="vt-review-group-tag">阶段</span><strong>{headings.get(index)}</strong></td></tr>}
                <ReviewRow step={step} index={index} name={action(step, steps, resources)} document={document}
                  expanded={expanded.has(step.step_id)} toggle={() => setExpanded(previous => {
                    const next = new Set(previous);
                    if (next.has(step.step_id)) next.delete(step.step_id); else next.add(step.step_id);
                    return next;
                  })}
                  resources={resources} loader={loader} frozen={frozenByStep.get(step.step_id)} issues={issues.get(index) ?? []}
                  checked={hasStatus} showTargets={true} onLocate={release && !matchesDraft ? undefined : onLocate} busy={busy}/>
                </React.Fragment>
              )}</tbody>
              </ReviewLayouts.Provider>
            </table>}
          {!onlyProblems && <div className="vt-end-review">
            <div className="vt-end-review-head">
              <strong>结束步</strong>
              <AiBadge item={aiItemOf(document, 'end_strategy')} compact/>
              {end.mode === 'UNTIL_CONDITION' && <span className="vt-end-review-timing">{endTimingText(end)}</span>}
            </div>
            <div className="vt-end-review-body">
              {end.mode === 'UNTIL_CONDITION' ? <Criteria value={end.criteriaGroup}/> : <span>{describeEnd(end)}</span>}
            </div>
          </div>}
        </div>
        <div role="tabpanel" id={tabId + '-monitor-panel'} aria-labelledby={tabId + '-monitor'}
          className="vt-test-table-scroll" hidden={!showMonitor} tabIndex={0}>
          <ReviewMonitoring snapshot={{...asJson(snapshot),phases:document.phases}} monRules={monRules} steps={steps} document={document}/>
        </div>
      </section>
    </div>
  </section>;
}

function ReviewMonitoring({ snapshot, monRules, steps, document }: {
  snapshot: Json; monRules: ReturnType<typeof summarizeMonitoringRules>; steps: Step[]; document?: Specification;
}) {
  if (!monRules.length) return <p className="vt-test-muted">当前细则未配置过程判读规则。</p>;
  const guardMap = new Map<string, Json>();
  if (Array.isArray(snapshot.step_scoped_guards)) {
    for (const g of snapshot.step_scoped_guards.map(asJson)) {
      const rid = String(g.rule_id ?? '');
      if (rid && !guardMap.has(rid)) guardMap.set(rid, g);
    }
  }
  const stepIdx = new Map(steps.map((s, i) => [s.step_id, i]));
  return <table className="vt-test-table vt-review-monitoring">
    <thead><tr><th>#</th><th>规则名称</th><th>模式与动作</th><th>生效区间</th><th>判读内容</th></tr></thead>
    <tbody>{monRules.map((rule, index) => {
      const guard = guardMap.get(rule.id);
      const first = guard ? stepIdx.get(String(guard.start_step_id ?? '')) : undefined;
      const last = guard ? stepIdx.get(String(guard.end_step_id ?? '')) : undefined;
      const binding = readPhaseBindings(snapshot)[rule.id];
      const phases = (snapshot.phases??[]) as TestPhase[];
      const scope = binding ? phaseDisplayName(phases,binding.phase_id)+' · '+describePhaseRuleBinding(binding,phases) : guard
        ? (first !== undefined && last !== undefined
          ? (first === last ? `第 ${steps[first].sequence} 步` : `第 ${steps[first].sequence}–${steps[last].sequence} 步`)
          : '待定位阶段')
        : rule.intervalText;
      const modeAction = [
        rule.requirement === 'CHECK_ONCE' ? '单次判读' : REQ_LABELS[rule.requirement] ?? rule.requirement,
        !hasVerdict(rule.requirement) ? '' : (ACTION_LABELS[rule.action] ?? rule.action),
      ].filter(Boolean).join(' · ');
      const ai = aiItemOf(document, rule.id);
      return <tr key={rule.id || index} data-ai-row={ai ? (ai.reviewed ? 'reviewed' : ai.blocking ? 'blocking' : 'unreviewed') : undefined}>
        <td>{index + 1}</td>
        <td><strong>{rule.name}</strong> <AiBadge item={ai} compact/>{!rule.enabled && '（已禁用）'}
          {rule.sourceName && <small>{rule.sourceName}</small>}</td>
        <td>{modeAction}</td>
        <td>{scope}
          {guard && rule.intervalText !== '全程' && <small>{rule.intervalText}</small>}
          {rule.timingText !== '默认' && <small>{rule.timingText}</small>}</td>
        <td><MonitoringCriteria group={asJson(rule.raw.assertion)} recordOnly={!hasVerdict(rule.requirement)}/></td>
      </tr>;
    })}</tbody>
  </table>;
}

const MONITOR_CRITERIA_PREVIEW = 6;

function MonitoringCriteria({ group, recordOnly }: { group: Json; recordOnly: boolean }) {
  const definitions = React.useContext(ReviewDefinitions);
  const rows = Array.isArray(group.criteria) ? group.criteria.map(asJson) : [];
  if (!rows.length) return <>未配置判据</>;
  const renderItem = (row: Json, i: number) => {
    const calculation = asJson(row.calculation);
    const ids = Array.isArray(calculation.telemetry_ids) ? calculation.telemetry_ids.map(String) : [];
    const labels = ids.length ? ids.map(id => telemetryLabel({ kind: 'STRUCTURED', telemetry_ref: id }, definitions))
      : [telemetryLabel({ ...row, kind: 'STRUCTURED' }, definitions)];
    const display = ids.length
      ? { ...row, calculation: { ...calculation, telemetry_ids: labels.map(item => item.primary) } }
      : { ...row, telemetry_name: labels[0].primary };
    const text = summarizeCriteriaGroup({ criteria: [display] }, recordOnly);
    const detail = labels.map(item => item.secondary).filter(Boolean).join('、');
    const fullTitle = detail ? `${text} ${detail}` : text;
    return <div key={i} className="vt-monitor-criterion-item" title={fullTitle}>
      {i > 0 && !recordOnly && <small className="vt-monitor-logic">{group.logic === 'OR' ? '或' : '且'} </small>}
      <span className="vt-monitor-criterion-text">{text}</span>
      {detail && <small className="vt-criterion-id"> {detail}</small>}
    </div>;
  };
  if (rows.length === 1) return <div className="vt-monitor-criteria">{renderItem(rows[0], 0)}</div>;
  const head = rows.slice(0, MONITOR_CRITERIA_PREVIEW);
  const rest = rows.slice(MONITOR_CRITERIA_PREVIEW);
  return <div className="vt-monitor-criteria" data-many={rest.length > 0 || undefined}>
    <div className="vt-monitor-criteria-grid">{head.map((row, i) => renderItem(row, i))}</div>
    {rest.length > 0 && <details className="vt-monitor-criteria-more">
      <summary>展开其余 {rest.length} 项（共 {rows.length} 项）</summary>
      <div className="vt-monitor-criteria-grid is-scrollable">
        {rest.map((row, i) => renderItem(row, i + MONITOR_CRITERIA_PREVIEW))}
      </div>
    </details>}
  </div>;
}
