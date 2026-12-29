import React from 'react';
import {
  aiBadgeText, aiItemOf, summarizeAiProvenance,
  type AiProvenanceItem, type Specification,
} from './model.js';

export function AiSparkleIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      className="vt-ai-sparkle"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M8 1.2l1.65 4.15L13.8 7l-4.15 1.65L8 12.8l-1.65-4.15L2.2 7l4.15-1.65L8 1.2zm4.6 8.8l.7 1.7 1.7.7-1.7.7-.7 1.7-.7-1.7-1.7-.7 1.7-.7.7-1.7z" />
    </svg>
  );
}

export function AiBadge({ item, compact = false }: { item?: AiProvenanceItem; compact?: boolean }) {
  if (!item) return null;
  const state = item.reviewed ? 'reviewed' : item.blocking ? 'blocking' : item.status;
  const titleParts = [
    item.reviewed ? 'AI 生成 · 已人工复核' : item.status === 'modified' ? 'AI 修改 · 待复核' : 'AI 生成 · 待复核',
    item.blocking && !item.reviewed ? '含待核对阻断项' : '',
    item.source ? `出处：${item.source}` : '',
    item.reason ? `依据：${item.reason}` : '',
    item.pending ? `待核对：${item.pending}` : '',
  ].filter(Boolean);
  return (
    <span
      className={'vt-ai-badge' + (compact ? ' is-compact' : '')}
      data-ai-state={state}
      title={titleParts.join('\n')}
    >
      <AiSparkleIcon size={compact ? 10 : 11} />
      <span>{aiBadgeText(item)}</span>
      {item.blocking && !item.reviewed && <em className="vt-ai-block-dot" aria-label="阻断项">!</em>}
    </span>
  );
}

export function AiSummaryPill({
  spec,
  onlyAi,
  onToggleOnlyAi,
  onReviewAll,
  busy,
}: {
  spec?: Specification;
  onlyAi?: boolean;
  onToggleOnlyAi?(): void;
  onReviewAll?(): void;
  busy?: boolean;
}) {
  const summary = summarizeAiProvenance(spec);
  if (!summary.total) return null;
  const allReviewed = summary.unreviewed === 0;
  const label = allReviewed
    ? `AI 已核 ${summary.total}`
    : summary.blockingUnreviewed > 0
      ? `AI 待核 ${summary.unreviewed}/${summary.total} · 阻断 ${summary.blockingUnreviewed}`
      : `AI 待核 ${summary.unreviewed}/${summary.total}`;
  return (
    <span className="vt-ai-summary-group">
      <span
        className="vt-ai-summary-pill"
        data-ai-state={allReviewed ? 'reviewed' : summary.blockingUnreviewed ? 'blocking' : 'generated'}
        title={summary.generator ? `AI 生成来源：${summary.generator}` : '含 AI 生成或修改的内容'}
      >
        <AiSparkleIcon size={12} />
        <span>{label}</span>
      </span>
      {onToggleOnlyAi && (
        <button
          type="button"
          className="vt-ai-filter-btn"
          aria-pressed={!!onlyAi}
          disabled={busy}
          onClick={onToggleOnlyAi}
          title="筛选仅显示含 AI 生成标注的条目"
        >
          {onlyAi ? '显示全部' : '仅看 AI'}
        </button>
      )}
      {onReviewAll && summary.unreviewed > 0 && (
        <button
          type="button"
          className="vt-ai-review-all-btn"
          disabled={busy}
          onClick={onReviewAll}
          title="将本细则全部 AI 项标记为已人工复核"
        >
          全部已核
        </button>
      )}
    </span>
  );
}

export function AiEvidenceCard({
  spec,
  itemKey,
  subject,
  onToggleReviewed,
  readOnly = false,
  busy = false,
}: {
  spec?: Specification;
  itemKey: string;
  subject?: string;
  onToggleReviewed?(reviewed: boolean): void;
  readOnly?: boolean;
  busy?: boolean;
}) {
  const item = aiItemOf(spec, itemKey);
  if (!item) return null;
  const state = item.reviewed ? 'reviewed' : item.blocking ? 'blocking' : item.status;
  return (
    <section className="vt-ai-evidence-card" data-ai-state={state} aria-label="AI 生成依据">
      <header className="vt-ai-evidence-head">
        <span className="vt-ai-evidence-title">
          <AiSparkleIcon size={13} />
          <strong>{subject ? `${subject} · ` : ''}{item.status === 'modified' ? 'AI 辅助修改' : 'AI 辅助生成'}</strong>
          <span className="vt-ai-evidence-status">
            {item.reviewed ? '已人工复核' : item.blocking ? '待复核（阻断发布）' : '待人工复核'}
          </span>
        </span>
        {!readOnly && onToggleReviewed && (
          <button
            type="button"
            className="vt-ai-review-btn"
            disabled={busy}
            onClick={() => onToggleReviewed(!item.reviewed)}
          >
            {item.reviewed ? '撤回复核' : '标记已复核'}
          </button>
        )}
      </header>
      <div className="vt-ai-evidence-body">
        {(item.source || item.location) && (
          <div className="vt-ai-evidence-row">
            <span>出处</span>
            <div>{[item.source, item.location].filter(Boolean).join(' · ')}</div>
          </div>
        )}
        {item.reason && (
          <div className="vt-ai-evidence-row">
            <span>依据</span>
            <div>{item.reason}</div>
          </div>
        )}
        {item.pending && (
          <div className="vt-ai-evidence-row is-pending">
            <span>待核对</span>
            <div>{item.pending}</div>
          </div>
        )}
      </div>
    </section>
  );
}
