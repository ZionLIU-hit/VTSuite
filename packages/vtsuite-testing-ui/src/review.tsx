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
type ReviewProps = {
  specification?: Specification; dirty: boolean; preflight?: Preflight; diff?: Diff; publications: Publication[];
  publication?: Publication; resources?: EditorResources; busy: boolean; onAuthor(): void; onCheck(): void; onApprove(): void;
  onSelectPublication(revision: number): void; onLaunch(mode: LaunchMode): void; onAgent(): void;
  onOpenMonitor?(): void; onRestorePublication?(publication: Publication): void;
};
type Issue = { message: string; tone: 'bad' | 'warn' };

function resourceName(choices: ResourceChoice[] | undefined, id: unknown) {
  const label = choices?.find(item => item.id === id)?.label;
  return label && label !== id ? label : '';
}

function commandName(payload: Payload, resources?: EditorResources) {
  switch (payload.command_source) {
    case 'bin': case 'bin_artifact': return resourceName(resources?.bins, payload.bin_resource_id) || 'BIN 指令文件';
    case 'memory_write': case 'firmware_memory': return '内存修改' + (payload.command_id ? ' · ' + payload.command_id : '');
    default: return payload.command_id || '未选指令';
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
  const channel = command.target_type === 'standard' ? '标准通道' : command.target_type === 'dynamics' ? '动力学通道' : command.target_type;
  const address = endpoint?.host && endpoint.port ? endpoint.host + ':' + endpoint.port : endpoint?.host;
  const mode = endpoint?.mode === 'simulation' ? '仿真' : endpoint?.mode === 'physical' ? '实物' : endpoint?.mode;
  return [channel, address, mode].filter(Boolean).join(' · ');
}

function IssueList({ items }: { items: Issue[] }) {
  return <ul className="vt-review-issues">{items.map((item, index) =>
    <li key={index} data-tone={item.tone}><b>{item.tone === 'bad' ? '阻断' : '警告'}</b> {item.message}</li>)}</ul>;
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
  const parameters = binary ? [] : Object.entries(asJson(memory ? payload.header_parameters : payload.parameters));
  return <>
    <div>{commandName(payload, resources)}{protocol && <small> · {protocol}</small>}</div>
    {parameters.length > 0 && <dl className="vt-review-parameters">{parameters.map(([key, value]) =>
      <div key={key}><dt>{key}</dt><dd>{textOf(value) || '未填写'}</dd></div>)}</dl>}
    {memory && payload.memory_writes?.map((write, index) => <div key={index}>{textOf(write.qualifiedName)}　{textOf(write.value)}</div>)}
  </>;
}

function EncodedCommands({ commands, showTargets }: { commands: FrozenCommand[]; showTargets: boolean }) {
  if (!commands.length) return null;
  const targets = showTargets ? [...new Set(commands.map(targetLabel).filter(Boolean))] : [];
  return <>
    {targets.length > 0 && <small>发送至 {targets.join('、')}</small>}
    <details className="vt-review-encoded">
      <summary>查看指令字节（HEX）{commands.length > 1 && ' · ' + commands.length + ' 条'}</summary>
      {commands.map((command, index) => {
        const wire = command.wire_hex, payload = command.command_payload_hex;
        return <div key={index}>
          <b>{command.command_id || '指令 ' + (index + 1)}</b>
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
  issues: Issue[]; checked: boolean; showTargets: boolean;
};

export function ReviewDetails({ step, name, frozen, resources, issues, showTargets }: RowProps) {
  const dispatch = step.dispatch;
  const branches = branchesOf(step);
  const command = step.step_kind === 'COMMAND' && !branches.length;
  const conditional = dispatch?.mode === 'CONDITION' || !!dispatch?.criteria_group;
  return <div className="vt-review-detail">
    {!!issues.length && <IssueList items={issues}/>}
    {step.description && <p>{step.description}</p>}
    <div className="vt-review-columns">
      <section><h4>步骤触发</h4>
        <div>{summarizeDispatch(dispatch)}</div>
        {conditional && <>
          <Criteria value={dispatch?.criteria_group}/>
          {dispatch?.timeout_ms != null && <small>等待上限 {formatDuration(dispatch.timeout_ms)}</small>}
        </>}
        {step.require_manual_confirm && <small>执行前需人工确认</small>}
        {step.establishes_anchor && <small>建立 {step.establishes_anchor}</small>}
      </section>
      <section><h4>{command ? '指令内容' : '步骤动作'}</h4>
        {command ? <Parameters payload={step.payload ?? {}} resources={resources}/> : <div>{name}</div>}
        {!branches.length && frozen && <EncodedCommands commands={publicationCommands([frozen])} showTargets={showTargets}/>}
      </section>
      <section><h4>结果判读</h4>
        <Criteria result value={step.expectation} fallback={branches.length ? '见分支判据' : '未设置'}/>
      </section>
    </div>
    {branches.map((branch, index) => {
      const compiled = (frozen?.compiled_branches as Json[] | undefined)?.find(row => row.branch_id === branch.branch_id);
      return <div className="vt-review-columns vt-review-branch" key={branch.branch_id || index}>
        <section><h4>{branch.name || '分支 ' + (index + 1)}</h4><Criteria value={branch.criteria_group ?? branch.dispatch?.criteria_group}/></section>
        <section><Parameters payload={branch.payload ?? branch} resources={resources}/>
          {compiled && <EncodedCommands commands={publicationCommands([compiled])} showTargets={showTargets}/>}</section>
        <section><Criteria result value={branch.expectation}/></section>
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
      <td>{summarizeDispatch(step.dispatch)}</td>
      <td>{name}</td>
      <td>{summarizeExpectation(step.expectation) || '—'}</td>
      {checked && <td>{first ? <span data-tone={first.tone}>
        <b>{first.tone === 'bad' ? '阻断' : '警告'}</b> {!expanded && first.message}
        {!expanded && issues.length > 1 && <small>另有 {issues.length - 1} 项</small>}
      </span> : <span data-tone="good">通过</span>}</td>}
    </tr>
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
  return <VersionReview key={[specification?.specification_id ?? publication?.specification_id, specification?.revision, dirty].join('/')} {...props}/>;
}

function VersionReview({
  specification, dirty, preflight, publications, publication, resources, busy,
  onAuthor, onCheck, onApprove, onSelectPublication, onLaunch, onAgent, onOpenMonitor, onRestorePublication,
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
  const document = release?.specification ?? specification!;
  const check = !release && !dirty ? preflight : undefined;
  const errors = check?.errors ?? [], warnings = check?.warnings ?? [];
  const steps = Array.isArray(check?.expanded_steps) && check.expanded_steps.length
    ? check.expanded_steps as Step[] : document.steps ?? [];
  const frozen = release?.frozen_steps ?? check?.frozen_steps ?? [];
  const byStep = new Map(frozen.map(entry => [entry.step_id, entry]));
  const commands = publicationCommands(frozen);
  const targets = [...new Set(commands.map(targetLabel).filter(Boolean))];
  const issues = new Map<number, Issue[]>();
  for (const [items, tone] of [[errors, 'bad'], [warnings, 'warn']] as const) {
    for (const item of items) {
      const { stepIndex, message } = preflightIssue(item, steps);
      const current = issues.get(stepIndex) ?? [];
      current.push({ tone, message });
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
            {onOpenMonitor && <button onClick={onOpenMonitor}>打开运行监视</button>}
            {onRestorePublication && <button disabled={busy || dirty} title={dirty ? '请先保存当前草稿' : undefined}
              onClick={() => onRestorePublication(release)}>恢复为草稿</button>}
          </MoreActions>
        </> : <>
          <button onClick={onCheck} disabled={busy || dirty || !document.revision}>重新预检</button>
          {!alreadyPublished && <button className="vt-test-primary" onClick={onApprove}
            disabled={busy || dirty || document.review_status !== 'PENDING_REVIEW' || !check || errors.length > 0}>
            批准并固化发布…
          </button>}
          <MoreActions>
            <button onClick={onAgent} disabled={busy || !check}>辅助审阅</button>
            {onOpenMonitor && <button onClick={onOpenMonitor}>打开运行监视</button>}
          </MoreActions>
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
        {targets.length === 1 && <p className="vt-review-target">发送目标　{targets[0]}</p>}
        {targets.length > 1 && <p className="vt-review-target">共 {targets.length} 个发送目标，展开步骤查看。</p>}
        {!release && !check && <p className="vt-test-muted">{dirty ? '草稿有未保存修改，请返回编制页保存后再预检。' : '请重新预检以核对步骤与指令。'}</p>}
        {issues.has(-1) && <IssueList items={issues.get(-1)!}/>}
        {!steps.length ? <p className="vt-test-muted">当前细则暂无步骤。</p>
          : <div className="vt-test-table-scroll"><table className="vt-test-table vt-test-review-steps">
            <thead><tr><th>步骤</th><th>名称</th><th>触发时机</th><th>动作 / 指令</th><th>预期判据</th>{check && <th>预检</th>}</tr></thead>
            <tbody key={release?.publication_revision ?? 'draft'}>{steps.map((step, index) =>
              <ReviewRow key={step.step_id || index} step={step} index={index} name={action(step, steps, resources)}
                resources={resources} frozen={byStep.get(step.step_id)} issues={issues.get(index) ?? []}
                checked={!!check} showTargets={targets.length > 1}/>
            )}</tbody>
          </table></div>}
      </section>
    </div>
  </section>;
}
