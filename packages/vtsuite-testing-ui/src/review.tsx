import React from 'react';
import { CommandBytes, Empty, FeedbackList, Status } from './components.js';
import {
  localTime, publicationCommands, stepKinds, summarizeExpectation, textOf,
  type Json, type Preflight, type Publication, type Specification, type Step,
} from './model.js';

export type Diff = { changes: Json[]; previousRevision?: number };
export type LaunchMode = 'queue' | 'direct' | 'judge';

function formatDiffPath(raw: string): string {
  if (!raw) return '—';
  const normalized = raw.replace(/^\/+/, '').replace(/^specification\//, '');
  const labels: Record<string, string> = {
    name: '细则名称',
    description: '细则说明',
    version: '草稿版本号',
    steps: '步骤清单',
    monitoring_snapshot: '过程监视规则',
    telemetry_interruption_warning: '遥测中断告警',
  };
  if (labels[normalized]) return labels[normalized]!;
  const stepMatch = normalized.match(/^steps\/(\d+)(?:\/(.+))?$/);
  if (stepMatch) {
    const idx = Number(stepMatch[1]) + 1;
    const tail = stepMatch[2] ?? '';
    const fieldMap: Record<string, string> = {
      step_name: '名称', step_kind: '类型', description: '说明',
      dispatch: '触发条件', payload: '指令配置', expectation: '预期判据',
      require_manual_confirm: '人工确认',
    };
    const sub = tail ? (fieldMap[tail.split('/')[0] ?? ''] ?? tail) : '整步';
    return `步骤 ${idx} · ${sub}`;
  }
  return normalized;
}

function summarizeTrigger(step: Step): string {
  const dispatch = step.dispatch;
  if (!dispatch) return '立即执行';
  const delay = typeof dispatch.delay_ms === 'number' && dispatch.delay_ms > 0 ? ` +${dispatch.delay_ms} ms` : '';
  const mode = String(dispatch.mode ?? 'IMMEDIATE');
  if (mode === 'IMMEDIATE') return delay ? `延时${delay}` : '立即执行';
  if (mode === 'AFTER_ANCHOR') return `${dispatch.anchor || '锚点'}${delay}`;
  if (mode === 'ON_CONDITION') return `条件触发${delay}`;
  return `${mode}${delay}`;
}

function summarizeAction(step: Step): string {
  if (step.step_kind === 'COMMAND') {
    const id = step.payload?.command_id;
    return id ? `发送 ${id}` : '发送指令';
  }
  if (step.step_kind === 'VERDICT') return '仅判读遥测';
  if (step.step_kind === 'CALL') return `引用 ${step.payload?.call_specification_id || '子细则'}`;
  if (step.step_kind === 'JUMP') return `跳转至 ${step.target_step_id || '目标步'}`;
  if (step.step_kind === 'CONDITIONAL_SINGLE') return `${step.payload?.conditional_branches?.length ?? 0} 个条件分支`;
  return step.description || '说明步骤';
}

export function Review({
  specification, dirty, preflight, diff, publications, publication, busy,
  onAuthor, onCheck, onApprove, onSelectPublication, onLaunch, onAgent, onOpenMonitor,
}: {
  specification?: Specification; dirty: boolean; preflight?: Preflight; diff?: Diff; publications: Publication[];
  publication?: Publication; busy: boolean; onAuthor(): void; onCheck(): void; onApprove(): void;
  onSelectPublication(revision: number): void; onLaunch(mode: LaunchMode): void; onAgent(): void;
  onOpenMonitor?(): void;
}) {
  const document = specification ?? publication?.specification;
  if (!document) {
    return <Empty title="选择待审核的测试细则" actions={<button onClick={onAuthor}>返回编制</button>}>保存草稿后，可以核对步骤清单、判据与固化指令。</Empty>;
  }
  const alreadyPublished = !dirty && !!specification?.revision && (publication?.specification?.revision === specification.revision ||
    (!!preflight?.source_spec_sha256 && publications.some(item => item.source_spec_sha256 === preflight.source_spec_sha256)));
  const errors = preflight?.errors ?? [];
  const warnings = preflight?.warnings ?? [];
  const commands = publicationCommands(preflight?.frozen_steps ?? []);
  const steps = document.steps ?? [];
  const hasRealDiff = Boolean(diff?.previousRevision && diff.changes.length > 0);

  return <section className="vt-test-stage vt-test-review" aria-label="审核固化" aria-busy={busy}>
    <div className="vt-test-document-bar">
      <div className="vt-test-document-title">
        <h2>{document.name || '未命名细则'}</h2>
        <span><Status value={alreadyPublished || !specification ? 'APPROVED' : dirty ? 'DRAFT' : specification.review_status}/></span>
        {!publications.length && <small className="vt-test-muted">尚未固化发布</small>}
      </div>
      <div className="vt-test-actions">
        <button onClick={onAuthor}>返回编制</button>
        {specification && <>
          <button onClick={onCheck} disabled={busy || dirty || !specification.revision}>重新预检</button>
          <button onClick={onAgent} disabled={busy || !preflight}>辅助审阅</button>
          <button className="vt-test-primary" onClick={onApprove}
            disabled={busy || dirty || alreadyPublished || specification.review_status !== 'PENDING_REVIEW' || !preflight || errors.length > 0}>
            {alreadyPublished ? '当前版本已固化' : '批准并固化发布…'}
          </button>
        </>}
      </div>
    </div>

    <div className="vt-test-review-content">
      {publications.length > 0 && <section className="vt-test-release-card" aria-label="已固化版本">
        <div className="vt-test-release-main">
          <div className="vt-test-release-meta">
            <span className="vt-test-release-badge">已固化</span>
            <select aria-label="发布版本" value={publication?.publication_revision ?? ''} disabled={busy}
              onChange={event => onSelectPublication(Number(event.target.value))}>
              {!publication && <option value="">选择版本</option>}
              {publications.map(item => <option key={item.publication_revision} value={item.publication_revision}>Rev #{item.publication_revision}</option>)}
            </select>
            {publication?.published_at_utc && <small>固化于 {localTime(publication.published_at_utc)}</small>}
          </div>
          <div className="vt-test-actions">
            {onOpenMonitor && <button onClick={onOpenMonitor}>打开运行监视</button>}
            <button disabled={!publication || busy} onClick={() => onLaunch('queue')}>加入队列…</button>
            <button disabled={!publication || busy} onClick={() => onLaunch('judge')}>伴随判读…</button>
            <button className="vt-test-primary" disabled={!publication || busy} onClick={() => onLaunch('direct')}>直接执行…</button>
          </div>
        </div>
        {publication && <details className="vt-test-release-bytes">
          <summary>展开查看 Rev #{publication.publication_revision} 固化字节（{publicationCommands(publication.frozen_steps ?? []).length} 条）</summary>
          <CommandBytes commands={publicationCommands(publication.frozen_steps ?? [])}/>
        </details>}
      </section>}

      {specification && <section className="vt-test-review-section">
        <div className="vt-test-section-head">
          <h3>发布前预检</h3>
          {preflight && !dirty && <div className="vt-test-check-pills">
            <span data-tone={errors.length ? 'bad' : 'good'}><b>{errors.length}</b> 阻断</span>
            <span data-tone={warnings.length ? 'warn' : 'neutral'}><b>{warnings.length}</b> 警告</span>
            <span><b>{steps.length}</b> 步骤</span>
            <span><b>{commands.length}</b> 固化指令</span>
          </div>}
        </div>
        {dirty ? <p className="vt-test-muted">草稿有未保存修改，请返回编制页保存后再预检。</p>
          : !preflight ? <p className="vt-test-muted">点击右上角“重新预检”核对步骤依赖、时间锚点与指令编码。</p>
          : <>
            {!!errors.length && <FeedbackList items={errors} tone="bad"/>}
            {!!warnings.length && <FeedbackList items={warnings} tone="warn"/>}
            {!!commands.length && <CommandBytes commands={commands}/>}
          </>}
      </section>}

      <section className="vt-test-review-section">
        <div className="vt-test-section-head">
          <h3>步骤与判据总览</h3>
          <small>{steps.length} 步</small>
        </div>
        {!steps.length ? <p className="vt-test-muted">当前细则暂无步骤。</p>
          : <div className="vt-test-table-scroll"><table className="vt-test-table vt-test-review-steps">
            <thead><tr><th style={{ width: 52 }}>步骤</th><th>名称</th><th style={{ width: 82 }}>类型</th><th>触发时机</th><th>动作 / 指令</th><th>预期判据</th></tr></thead>
            <tbody>{steps.map((step, index) => <tr key={step.step_id}>
              <td className="vt-test-number">STEP {index + 1}</td>
              <td><strong>{step.step_name || '未命名步骤'}</strong>{step.require_manual_confirm && <small className="vt-test-warn-tag">需人工确认</small>}</td>
              <td><span className="vt-test-kind-pill">{stepKinds[step.step_kind] ?? step.step_kind}</span></td>
              <td>{summarizeTrigger(step)}</td>
              <td>{summarizeAction(step)}</td>
              <td>{summarizeExpectation(step.expectation) || '—'}</td>
            </tr>)}</tbody>
          </table></div>}
      </section>

      {hasRealDiff && <section className="vt-test-review-section">
        <details className="vt-test-diff-fold">
          <summary>与上一已发布版本 Rev #{diff!.previousRevision} 的变更对比（{diff!.changes.length} 处）</summary>
          <div className="vt-test-table-scroll"><table className="vt-test-table vt-test-diff-table">
            <thead><tr><th style={{ width: 200 }}>变更项</th><th>Rev #{diff!.previousRevision}</th><th>待发布</th></tr></thead>
            <tbody>{diff!.changes.map((change, index) => <tr key={index}>
              <td className="vt-test-diff-field" title={textOf(change.path)}>{formatDiffPath(textOf(change.path))}</td>
              <td><code className="vt-test-before">{textOf(change.before) || '—'}</code></td>
              <td><code className="vt-test-after">{textOf(change.after) || '—'}</code></td>
            </tr>)}</tbody>
          </table></div>
        </details>
      </section>}
    </div>
  </section>;
}
