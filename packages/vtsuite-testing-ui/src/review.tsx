import { specialDetails } from './special-commands.js';
import React, { useEffect, useRef, useState } from 'react';
import { Empty, Status } from './components.js';
import { formatDuration } from './duration.js';
import {
  asJson, describeExpectation, localTime, preflightIssue, publicationCommands, stepKinds, summarizeDispatch,
  summarizeExpectation, textOf, type Branch, type Expectation, type FrozenCommand, type Json, type Payload,
  type Preflight, type Publication, type Specification, type Step,
} from './model.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';

export type Diff = { changes: Json[]; previousRevision?: number };
export type LaunchMode = 'queue' | 'direct' | 'judge';
export type ReviewTarget = {
  stepId: string;
  group?: 'trigger' | 'expectation' | 'branch-trigger' | 'branch-expectation' | 'command';
  branchIndex?: number;
  criterionIndex?: number;
};
type ReviewProps = {
  onViewingRelease?(value: boolean): void;
  onLocate?(target: ReviewTarget): void;
  specification?: Specification; dirty: boolean; preflight?: Preflight; diff?: Diff; publications: Publication[];
  publication?: Publication; resources?: EditorResources; busy: boolean; onAuthor(): void; onCheck(): void; onApprove(): void;
  onSelectPublication(revision: number): void; onLaunch(mode: LaunchMode): void;
  onRestorePublication?(publication: Publication): void;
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

function resourceName(choices: ResourceChoice[] | undefined, id: unknown) {
  const label = choices?.find(item => item.id === id)?.label;
  return label && label !== id ? label : '';
}

function commandName(payload: Payload, resources?: EditorResources) {
  switch (payload.command_source) {
    case 'bin': case 'bin_artifact': return resourceName(resources?.bins, payload.bin_resource_id) || 'BIN 指令文件';
    case 'memory_write': case 'firmware_memory': return '内存修改' + (payload.command_id ? ' · ' + payload.command_id : '');
    default: {
      const command = resources?.catalog?.rows.find(row =>
        row.protocolResourceId === payload.protocol_resource_id && row.id === payload.command_id);
      const label = command?.label || payload.command_id;
      return [specialDetails(payload)?.label, label].filter(Boolean).join(' · ') || '未选指令';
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
  const channel = typeof endpoint?.interfaceName === 'string' ? endpoint.interfaceName :
      command.target_type === 'standard' ? '标准通道' : command.target_type === 'dynamics' ? '动力学通道' : command.target_type;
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

function Criteria({ value, result, fallback }: { value?: Expectation | null; result?: boolean; fallback?: string }) {
  const lines = describeExpectation(value);
  if (!lines.length) return fallback ?? null;
  return <>
    {lines.map((line, index) => <div className="vt-review-criterion" key={index}>{line}</div>)}
    {result && value && !!lines.length && <small>
      {value.timeout_ms != null && '判读时限 ' + formatDuration(value.timeout_ms)}
      {!!value.stable_for_ms && '　连续满足 ' + formatDuration(value.stable_for_ms)}
    </small>}
  </>;
}

function Parameters({ payload, resources }: { payload: Payload; resources?: EditorResources }) {
  const binary = ['bin', 'bin_artifact'].includes(payload.command_source ?? '');
  const protocol = !binary && resourceName(resources?.protocols, payload.protocol_resource_id);
  const memory = ['memory_write', 'firmware_memory'].includes(payload.command_source ?? '');
  const special = specialDetails(payload);
  const parameters = binary ? [] : Object.entries(asJson(memory ? payload.header_parameters : payload.parameters))
    .filter(([key]) => key !== special?.key)
    .map(([name, value]) => ({ name, value: textOf(value) || '未填写' }));
  if (special) parameters.push(...special.rows);
  return <>
    <span>{commandName(payload, resources)}{protocol && <small>　{protocol}</small>}</span>
    {parameters.length > 0 && <dl className="vt-review-parameters">{parameters.map(({ name, value }, index) =>
      <div key={index}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>}
    {memory && payload.memory_writes?.map((write, index) => <div key={index}>{textOf(write.qualifiedName)}　{textOf(write.value)}</div>)}
  </>;
}

function reviewHex(hex?: string) {
  return hex?.replace(/\s/g, '').replace(/(..)(?=.)/g, '$1 ');
}

function EncodedCommands({ commands, showTargets }: { commands: FrozenCommand[]; showTargets: boolean }) {
  if (!commands.length) return null;
  const targets = showTargets ? [...new Set(commands.map(targetLabel).filter(Boolean))] : [];
  return <>
    {targets.length > 0 && <small>发送至 {targets.join('、')}</small>}
    <details className="vt-review-encoded">
      <summary>查看指令字节（HEX）{commands.length > 1 && ' · ' + commands.length + ' 条'}</summary>
      {commands.map((command, index) => {
        const wire = reviewHex(command.wire_hex), payload = reviewHex(command.command_payload_hex);
        return <div key={index}>
          {commands.length > 1 && <b>{command.command_id || '指令 ' + (index + 1)}</b>}
          {targets.length > 1 && <small>{targetLabel(command)}</small>}
          <code>{wire || payload || '暂无字节'}</code>
          {wire && payload && wire.toLowerCase() !== payload.toLowerCase() && <small>载荷 <code>{payload}</code></small>}
        </div>;
      })}
    </details>
  </>;
}

type RowProps = {
  step: Step; index: number; name: string; frozen?: Json; resources?: EditorResources;
  issues: Issue[]; checked: boolean; showTargets: boolean; onLocate?: ReviewProps['onLocate']; busy?: boolean;
};

export function ReviewDetails({ step, name, frozen, resources, showTargets }: RowProps) {
  const dispatch = step.dispatch;
  const branches = branchesOf(step);
  const command = step.step_kind === 'COMMAND' && !branches.length;
  const conditional = dispatch?.mode === 'CONDITION' || !!dispatch?.criteria_group;
  return <div className="vt-review-detail">
    {step.description && <p>{step.description}</p>}
    <div className="vt-review-rows">
      <section><h4>步骤触发</h4>
        {(!conditional || dispatch?.delay_ms || dispatch?.after_condition_delay_ms || dispatch?.anchor?.startsWith('ANCHOR_'))
          ? <div>{summarizeDispatch(dispatch)}</div> : null}
        {conditional && <>
          <Criteria value={dispatch?.criteria_group} fallback="未设置触发条件"/>
          {dispatch?.timeout_ms != null && <small>等待上限 {formatDuration(dispatch.timeout_ms)}</small>}
        </>}
        {step.require_manual_confirm && <small>执行前需人工确认</small>}
        {step.establishes_anchor && <small>建立 {step.establishes_anchor}</small>}
      </section>
      <section><h4>{command ? '指令内容' : '步骤动作'}</h4>
        {command ? <div className="vt-review-command"><Parameters payload={step.payload ?? {}} resources={resources}/></div> : <div>{name}</div>}
        {!branches.length && frozen && <EncodedCommands commands={publicationCommands([frozen])} showTargets={showTargets}/>}
      </section>
      {(!branches.length || step.expectation) && <section><h4>结果判读</h4>
        <Criteria result value={step.expectation} fallback="未设置"/>
      </section>}
    </div>
    {branches.map((branch, index) => {
      const compiled = (frozen?.compiled_branches as Json[] | undefined)?.find(row => row.branch_id === branch.branch_id);
      return <div className="vt-review-rows vt-review-branch" key={branch.branch_id || index}>
        <strong>{branch.name || '分支 ' + (index + 1)}</strong>
        <section><h4>分支触发</h4><Criteria value={branch.criteria_group ?? branch.dispatch?.criteria_group} fallback="未设置触发条件"/></section>
        <section><h4>分支指令</h4><div className="vt-review-command"><Parameters payload={branch.payload ?? branch} resources={resources}/></div>
          {compiled && <EncodedCommands commands={publicationCommands([compiled])} showTargets={showTargets}/>}</section>
        <section><h4>结果判读</h4><Criteria result value={branch.expectation} fallback="未设置"/></section>
      </div>;
    })}
  </div>;
}

function ReviewRow(props: RowProps) {
  const { step, index, name, issues, checked } = props;
  const [expanded, setExpanded] = useState(false);
  const toggle = () => setExpanded(value => !value);
  const first = issues[0];
  const kind = step.expanded_call ? stepKinds.CALL : stepKinds[step.step_kind];
  return <>
    <tr className="vt-review-summary" onClick={toggle} data-open={expanded}>
      <td><button type="button" aria-expanded={expanded} aria-label={(expanded ? '收起' : '展开') + '第 ' + (index + 1) + ' 步'}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>{index + 1}</button></td>
      <td><strong>{step.step_name || '未命名步骤'}</strong>
        <small>{kind}{step.require_manual_confirm && ' · 需人工确认'}{step.establishes_anchor && ' · 建立 ' + step.establishes_anchor}</small>
      </td>
      <td>{step.dispatch?.criteria_group && summarizeExpectation(step.dispatch.criteria_group) || summarizeDispatch(step.dispatch)}</td>
      <td>{name}</td>
      <td>{summarizeExpectation(step.expectation) || '—'}</td>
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
  specification, dirty, preflight, publications, publication, resources, busy,
  onViewingRelease, onAuthor, onCheck, onApprove, onLocate, onSelectPublication, onLaunch, onRestorePublication,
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
  const frozen = release?.frozen_steps ?? check?.frozen_steps ?? [];
  const byStep = new Map(frozen.map(entry => [entry.step_id, entry]));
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

  return <section className="vt-test-stage vt-test-review" aria-label="审核固化" aria-busy={busy}>
    <div className="vt-test-document-bar">
      <div className="vt-test-document-title">
        <h2 title={document.name}>{document.name || '未命名细则'}</h2>
        <Status value={release || alreadyPublished ? 'APPROVED' : dirty ? 'DRAFT' : document.review_status}/>
        {publications.length > 0 && <select aria-label="查看版本" disabled={busy}
          title={release?.published_at_utc ? '发布于 ' + localTime(release.published_at_utc) : undefined}
          value={release?.publication_revision ?? 'draft'} onChange={event => {
            const value = event.target.value;
            if (value === 'draft') { setView('draft'); return; }
            setView('release');
            if (Number(value) !== publication?.publication_revision) onSelectPublication(Number(value));
          }}>
          {specification && <option value="draft">{alreadyPublished ? '当前预检' : '当前草稿'}</option>}
          {publications.map(item => <option key={item.publication_revision} value={item.publication_revision}>第 {item.publication_revision} 版</option>)}
        </select>}
      </div>
      <div className="vt-test-actions">
        <button onClick={onAuthor}>返回编制</button>
        {release ? <>
          <button disabled={busy} onClick={() => onLaunch('queue')}>加入测试序列…</button>
          <button className="vt-test-primary" disabled={busy} onClick={() => onLaunch('direct')}>直接执行…</button>
          <MoreActions>
            <button disabled={busy} onClick={() => onLaunch('judge')}>伴随判读…</button>
            {onRestorePublication && <button disabled={busy || dirty} title={dirty ? '请先保存当前草稿' : undefined}
              onClick={() => onRestorePublication(release)}>恢复为草稿</button>}
          </MoreActions>
        </> : <>
          <button onClick={onCheck} disabled={busy || dirty || !document.revision}>重新预检</button>
          {!alreadyPublished && <button className="vt-test-primary" onClick={onApprove}
            disabled={busy || dirty || document.review_status !== 'PENDING_REVIEW' || !check || errors.length > 0}>
            批准并固化发布
          </button>}
        </>}
      </div>
    </div>

    <div className="vt-test-review-content">
      <section className="vt-test-review-section">
        <div className="vt-test-section-head">
          <h3>{release ? '步骤总览' : '步骤总览与预检'}</h3>
          <div className="vt-test-check-pills">
            {check && <>
              <span data-tone={errors.length ? 'bad' : 'good'}><b>{errors.length}</b> 阻断</span>
              <span data-tone={warnings.length ? 'warn' : 'neutral'}><b>{warnings.length}</b> 警告</span>
            </>}
            <span><b>{steps.length}</b> 步</span>
            {!!commands.length && <span><b>{commands.length}</b> 条指令</span>}
          </div>
        </div>
        {!release && !check && <p className="vt-test-muted">{dirty ? '草稿有未保存修改，请返回编制页保存后再预检。' : '请重新预检以核对步骤与指令。'}</p>}
        {issues.has(-1) && <IssueList items={issues.get(-1)!} onLocate={onLocate} busy={busy}/>}
        {!steps.length ? <p className="vt-test-muted">当前细则暂无步骤。</p>
          : <div className="vt-test-table-scroll"><table className="vt-test-table vt-test-review-steps">
            <thead><tr><th>步骤</th><th>名称</th><th>触发时机</th><th>动作 / 指令</th><th>预期判据</th>{check && <th>预检</th>}</tr></thead>
            <tbody key={release?.publication_revision ?? 'draft'}>{steps.map((step, index) =>
              <ReviewRow key={step.step_id || index} step={step} index={index} name={action(step, steps, resources)}
                resources={resources} frozen={byStep.get(step.step_id)} issues={issues.get(index) ?? []}
                checked={!!check} showTargets={true} onLocate={onLocate} busy={busy}/>
            )}</tbody>
          </table></div>}
      </section>
    </div>
  </section>;
}
