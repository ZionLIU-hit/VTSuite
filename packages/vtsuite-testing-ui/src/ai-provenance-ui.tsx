import React, { useState } from 'react';
import {
  aiBadgeText, aiItemOf, markAiItemReviewed, markAllAiReviewed, summarizeAiProvenance,
  type AiProvenanceItem, type Specification,
} from './model.js';

export function AiSparkleIcon({ size = 11 }: { size?: number }) {
  return (
    <svg
      className="vt-ai-sparkle"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M8 1.4l1.55 4.05L13.6 7l-4.05 1.55L8 12.6l-1.55-4.05L2.4 7l4.05-1.55L8 1.4z" />
    </svg>
  );
}

export function AiBadge({ item, compact = false }: { item?: AiProvenanceItem; compact?: boolean }) {
  if (!item) return null;
  const state = item.reviewed ? 'reviewed' : item.blocking ? 'blocking' : item.status;
  const text = item.reviewed ? 'AI·已核' : item.blocking ? 'AI·待核' : aiBadgeText(item);
  const titleParts = [
    item.reviewed ? 'AI 生成 · 已人工复核' : item.status === 'modified' ? 'AI 修改 · 待复核' : 'AI 生成 · 待复核',
    item.blocking && !item.reviewed ? '含发布阻断项，需复核确认' : '',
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
      <span>{text}</span>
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
  const state = allReviewed ? 'reviewed' : summary.blockingUnreviewed ? 'blocking' : 'generated';
  const label = allReviewed
    ? `AI 已核 ${summary.total}`
    : summary.blockingUnreviewed > 0
      ? `AI 待核 ${summary.unreviewed}/${summary.total}（阻断 ${summary.blockingUnreviewed}）`
      : `AI 待核 ${summary.unreviewed}/${summary.total}`;

  return (
    <span className="vt-ai-summary-group">
      {onToggleOnlyAi ? (
        <button
          type="button"
          className="vt-ai-summary-pill is-interactive"
          data-ai-state={state}
          aria-pressed={!!onlyAi}
          disabled={busy}
          onClick={onToggleOnlyAi}
          title={onlyAi ? '点击显示全部条目' : '点击仅筛选含 AI 标注的条目'}
        >
          <AiSparkleIcon size={11} />
          <span>{onlyAi ? `仅看 AI · ${label}` : label}</span>
        </button>
      ) : (
        <span
          className="vt-ai-summary-pill"
          data-ai-state={state}
          title={summary.generator ? `AI 生成来源：${summary.generator}` : '含 AI 生成或修改的内容'}
        >
          <AiSparkleIcon size={11} />
          <span>{label}</span>
        </span>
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

export function AuthorAiStatus({spec,itemKey,subject,busy,onlyAi,toggle,update}:{
  spec:Specification; itemKey?:string; subject:string; busy:boolean; onlyAi:boolean;
  toggle():void; update(spec:Specification):void;
}) {
  const panel=React.useRef<HTMLDivElement|null>(null);
  const [open,setOpen]=useState(false);
  const id=React.useId();
  const summary=summarizeAiProvenance(spec);
  if (!summary.total) return null;
  const tone=summary.blockingUnreviewed?'blocking':summary.unreviewed?'generated':'reviewed';
  return <>
    <button type="button" className="vt-ai-summary-pill" data-ai-state={tone} aria-expanded={open}
      aria-controls={id} title="查看 AI 依据、待核对项和复核操作"
      onClick={e=>{
        const box=e.currentTarget.getBoundingClientRect(), el=panel.current!;
        el.style.top=box.bottom+5+'px';
        if(el.matches(':popover-open'))el.hidePopover();
        else {
          el.showPopover();
          el.style.left=Math.max(8,Math.min(window.innerWidth-el.offsetWidth-8,box.left))+'px';
        }
      }}>
      <AiSparkleIcon/>{onlyAi?'仅看 AI':summary.unreviewed?'AI 待核 '+summary.unreviewed:'AI 已核'}
      {!!summary.blockingUnreviewed && <span>阻断 {summary.blockingUnreviewed}</span>} ▾
    </button>
    <div key={itemKey} id={id} ref={el=>{
      panel.current=el;
      if(el){el.setAttribute('popover','auto');el.ontoggle=()=>setOpen(el.matches(':popover-open'));}
    }} className="vt-ai-review-popup">
      <div className="vt-ai-review-head">
        <strong>AI 待核 {summary.unreviewed} / {summary.total}</strong>
        <button type="button" aria-pressed={onlyAi} onClick={()=>{toggle();panel.current?.hidePopover();}}>{onlyAi?'显示全部':'仅看 AI'}</button>
        {!!summary.unreviewed && <button type="button" disabled={busy} onClick={()=>update(markAllAiReviewed(spec))}>全部已核</button>}
      </div>
      {itemKey && <AiEvidenceCard spec={spec} itemKey={itemKey} subject={subject} busy={busy}
        onToggleReviewed={reviewed=>update(markAiItemReviewed(spec,itemKey,reviewed))}/>}
      <AiEvidenceCard spec={spec} itemKey="$" subject="细则总览" busy={busy}
        onToggleReviewed={reviewed=>update(markAiItemReviewed(spec,'$',reviewed))}/>
      {!aiItemOf(spec,'$') && !(itemKey && aiItemOf(spec,itemKey)) &&
        <p>在左侧选择带 AI 标注的条目，查看依据和待核对项。</p>}
    </div>
  </>;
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
  const [open, setOpen] = useState(false);
  if (!item) return null;
  const state = item.reviewed ? 'reviewed' : item.blocking ? 'blocking' : item.status;
  const brief = item.pending || item.reason || [item.source, item.location].filter(Boolean).join(' · ') || '已附 AI 生成依据';
  const hasDetail = !!(item.source || item.location || item.reason || item.pending);
  return (
    <section className="vt-ai-evidence-bar" data-ai-state={state} aria-label="AI 生成依据">
      <div className="vt-ai-evidence-strip">
        <span className="vt-ai-evidence-tag">
          <AiSparkleIcon size={11} />
          <strong>{item.reviewed ? 'AI·已核' : item.blocking ? 'AI·待核(阻断)' : item.status === 'modified' ? 'AI·修改' : 'AI·生成'}</strong>
        </span>
        <span className="vt-ai-evidence-brief" title={brief}>
          {subject ? `${subject}：` : ''}{brief}
        </span>
        <span className="vt-ai-evidence-actions">
          {hasDetail && (
            <button type="button" className="vt-ai-link-btn" aria-expanded={open} onClick={() => setOpen(v => !v)}>
              {open ? '收起依据' : '查看依据'}
            </button>
          )}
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
        </span>
      </div>
      {open && hasDetail && (
        <div className="vt-ai-evidence-detail">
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
      )}
    </section>
  );
}
