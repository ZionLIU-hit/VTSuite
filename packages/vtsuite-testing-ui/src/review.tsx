import React from 'react';
import { CommandBytes, Empty, FeedbackList, Status } from './components.js';
import { localTime, publicationCommands, textOf, type Json, type Preflight, type Publication, type Specification } from './model.js';

export type Diff = { changes: Json[]; previousRevision?: number };
export type LaunchMode = 'queue' | 'direct' | 'judge';
export function Review({ specification, dirty, preflight, diff, publications, publication, busy, onAuthor, onCheck, onApprove, onSelectPublication, onLaunch, onAgent }: {
  specification?: Specification; dirty: boolean; preflight?: Preflight; diff?: Diff; publications: Publication[];
  publication?: Publication; busy: boolean; onAuthor(): void; onCheck(): void; onApprove(): void;
  onSelectPublication(revision: number): void; onLaunch(mode: LaunchMode): void; onAgent(): void;
}) {
  const document = specification ?? publication?.specification;
  if (!document) return <Empty title="选择待审核的测试细则" actions={<button onClick={onAuthor}>返回编制</button>}>保存草稿后，可以核对判据、资源绑定与固化指令。</Empty>;
  const alreadyPublished = !dirty && !!specification?.revision && (publication?.specification?.revision === specification.revision ||
    (!!preflight?.source_spec_sha256 && publications.some(item => item.source_spec_sha256 === preflight.source_spec_sha256)));
  const errors = preflight?.errors ?? [];
  const warnings = preflight?.warnings ?? [];
  const commands = publicationCommands(preflight?.frozen_steps ?? []);
  return <section className="vt-test-stage vt-test-review" aria-label="审核固化" aria-busy={busy}>
    <div className="vt-test-document-bar">
      <div className="vt-test-document-title"><h2>{document.name || '未命名细则'}</h2><span><Status value={alreadyPublished || !specification ? 'APPROVED' : dirty ? 'DRAFT' : specification.review_status}/></span></div>
      <div className="vt-test-actions">
        <button onClick={onAuthor}>返回编制</button>
        {specification && <><button onClick={onCheck} disabled={busy || dirty || !specification.revision}>重新预检</button>
        <button onClick={onAgent} disabled={busy || !preflight}>辅助审阅</button>
        <button className="vt-test-primary" onClick={onApprove}
          disabled={busy || dirty || alreadyPublished || specification.review_status !== 'PENDING_REVIEW' || !preflight || errors.length > 0}>批准并固化发布…</button></>}
      </div>
    </div>
    <div className="vt-test-review-content">
      <section className="vt-test-review-section">
        <h3>发布版本</h3>
        {!publications.length ? <p className="vt-test-muted">暂无已固化的发布版本。</p> : <>
          <div className="vt-test-toolbar vt-test-publication-bar">
            <label className="vt-test-inline">版本
              <select aria-label="发布版本" value={publication?.publication_revision ?? ''} disabled={busy}
                onChange={event => onSelectPublication(Number(event.target.value))}>
                {!publication && <option value="">选择版本</option>}
                {publications.map(item => <option key={item.publication_revision} value={item.publication_revision}>Rev #{item.publication_revision}</option>)}
              </select>
            </label>
            {publication?.published_at_utc && <span className="vt-test-muted">固化于 {localTime(publication.published_at_utc)}</span>}
            <span className="vt-test-spacer"/>
            <button disabled={!publication || busy} onClick={() => onLaunch('judge')}>启动伴随判读…</button>
            <button disabled={!publication || busy} onClick={() => onLaunch('direct')}>直接执行…</button>
            <button disabled={!publication || busy} onClick={() => onLaunch('queue')}>加入测试队列…</button>
          </div>
          {publication && <details><summary>查看 Rev #{publication.publication_revision} 固化字节</summary>
            <CommandBytes commands={publicationCommands(publication.frozen_steps ?? [])}/></details>}
        </>}
      </section>
      {specification && <><section className="vt-test-review-section">
        <h3>发布前检查</h3>
        {dirty ? <p className="vt-test-muted">请在编制页保存修改后重新预检。</p> : !preflight ?
          <p className="vt-test-muted">运行预检以核对依赖、时间锚点和指令编码。</p> : <>
          <div className="vt-test-check-summary">
            <span data-tone={errors.length ? 'bad' : 'good'}><b>{errors.length}</b> 阻断</span>
            <span data-tone={warnings.length ? 'warn' : 'neutral'}><b>{warnings.length}</b> 警告</span>
            <span><b>{commands.length}</b> 条固化指令</span>
          </div>
          {!!errors.length && <FeedbackList items={errors} tone="bad"/>}
          {!!warnings.length && <FeedbackList items={warnings} tone="warn"/>}
          {!!commands.length && <CommandBytes commands={commands}/>}
        </>}
      </section>
      <section className="vt-test-review-section">
        <h3>{diff?.previousRevision ? '与 Rev #' + diff.previousRevision + ' 的差异' : '版本差异'}</h3>
        {!diff ? <p className="vt-test-muted">预检后可核对参数、判据和发送字节的改动。</p> : !diff.changes.length ?
          <p className="vt-test-muted">没有记录到版本差异。</p> :
          <div className="vt-test-table-scroll"><table className="vt-test-table"><thead><tr><th>字段</th><th>上一版</th><th>待发布</th></tr></thead>
          <tbody>{diff.changes.map((change, index) => <tr key={index}><td><code>{textOf(change.path)}</code></td>
            <td><code className="vt-test-before">{textOf(change.before) || '—'}</code></td>
            <td><code className="vt-test-after">{textOf(change.after) || '—'}</code></td></tr>)}</tbody></table></div>}
      </section></>}
    </div>
  </section>;
}
