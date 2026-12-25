import React, { useEffect, useId, useRef, useState } from 'react';
import { formatSeconds } from './duration.js';
import type { Expectation } from './model.js';
import { SecondsField } from './seconds-field.js';

export function EditorCard({ title, group, resourceKey, open = true, tools, children, className, note }: {
  title: string; group?: string; resourceKey: string; open?: boolean; tools: React.ReactNode;
  children: React.ReactNode; className: string; note?: string;
}) {
  const [expanded, setExpanded] = useState(open);
  const id = useId();
  return <section className={'vt-test-block ' + className} data-criterion-group={group}
    data-resource-key={resourceKey}>
    <header>
      {!children ? <strong>{title}</strong> : <button type="button" data-fold aria-expanded={expanded} aria-controls={id}
        onClick={() => setExpanded(!expanded)}>{title}</button>}
      {!expanded && note && <small>{note}</small>}
      <div className="vt-card-tools" onChange={() => setExpanded(true)}>{tools}</div>
    </header>
    <div id={id} className="vt-card-content" hidden={!expanded}>{children}</div>
  </section>;
}

export function Timing({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const host = root.current!, form = panel.current!;
    const position = () => {
      const bounds = host.closest('.vt-test-inspector-body')!.getBoundingClientRect();
      const anchor = host.getBoundingClientRect();
      const w = Math.min(366, bounds.width - 24);
      form.style.width = w + 'px';
      form.style.left = Math.min(0, Math.max(bounds.left + 8 - anchor.left, anchor.width - w)) + 'px';
      const above = anchor.top - bounds.top;
      const below = bounds.bottom - anchor.bottom;
      const flip = below < form.scrollHeight + 14 && above > below;
      form.style.top = flip ? 'auto' : 'calc(100% + 4px)';
      form.style.bottom = flip ? 'calc(100% + 4px)' : 'auto';
      form.style.maxHeight = Math.max(70, (flip ? above : below) - 12) + 'px';
    };
    const outside = (event: Event) => {
      if (!host.contains(event.target as Node)) setOpen(false);
    };
    position();
    form.querySelector<HTMLElement>('input, select')?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    window.addEventListener('resize', position);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      window.removeEventListener('resize', position);
    };
  }, [open]);
  return <div ref={root} className="vt-card-time" onKeyDown={event => {
    if (open && (event.key === 'Escape' || event.key === 'Enter')) {
      event.preventDefault(); event.stopPropagation(); setOpen(false); button.current?.focus();
    }
  }}>
    <button type="button" ref={button} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{label}</button>
    <div ref={panel} hidden={!open} id={id} className="vt-time-fields" role="group" aria-label="时序设置">{children}</div>
  </div>;
}

export function MaxAgeField({ value, onChange }: { value?: number; onChange(ms: number | undefined): void }) {
  const remembered = useRef(value ?? 3000);
  const enabled = value != null && value > 0;
  return <div className="vt-timing-item">
    <label className="vt-timing-optional">
      <input type="checkbox" checked={enabled} onChange={event => {
        if (event.target.checked) onChange(remembered.current > 0 ? remembered.current : 3000);
        else { if (value != null && value > 0) remembered.current = value; onChange(undefined); }
      }}/>
      <span>数据有效期</span>
    </label>
    {enabled && <SecondsField label="有效期" minimumMs={1} value={value} onChange={ms => { remembered.current = ms; onChange(ms); }}/>}
  </div>;
}

export function GroupOptions({ value, update, timing = true }: {
  value: Expectation; update(value: Expectation): void; timing?: boolean;
}) {
  return <>
    {value.atoms?.length > 1 && <select aria-label="组合方式" value={value.logic ?? 'AND'}
      onChange={e => update({ ...value, logic: e.target.value as 'AND' | 'OR' })}>
      <option value="AND">全部满足</option><option value="OR">任一满足</option>
    </select>}
    {timing && <span className="vt-timing-summary-pill">
      {[
        value.start_delay_ms ? '延迟 ' + formatSeconds(value.start_delay_ms) + 's' : '',
        value.timeout_ms ? '时限 ' + formatSeconds(value.timeout_ms) + 's' : '不限时',
        '连续 ' + formatSeconds(value.stable_for_ms ?? 0) + 's',
        value.after_condition_delay_ms ? '后延时 ' + formatSeconds(value.after_condition_delay_ms) + 's' : '',
      ].filter(Boolean).join(' · ')}
    </span>}
  </>;
}

export function ExpectationTimingBar({ value, update, branchTrigger = false }: {
  value: Expectation; update(value: Expectation): void; branchTrigger?: boolean;
}) {
  return <div className="vt-timing-bar" role="group" aria-label="时间约束">
    <span className="vt-timing-bar-label">时间约束</span>
    {!branchTrigger && <SecondsField label="开始延迟" minimumMs={0} value={value.start_delay_ms ?? 0}
      onChange={start_delay_ms => update({ ...value, start_delay_ms })}/>}
    {!branchTrigger && <div className="vt-timing-item">
      <SecondsField label="结果判读时限" minimumMs={0} value={value.timeout_ms ?? 0}
        onChange={timeout_ms => update({ ...value, timeout_ms })}/>
      <small>0 表示不限时</small>
    </div>}
    <SecondsField label="连续满足时长" minimumMs={0} value={value.stable_for_ms ?? 0}
      onChange={stable_for_ms => update({ ...value, stable_for_ms })}/>
    {!branchTrigger && <SecondsField label="满足后延时" minimumMs={0} value={value.after_condition_delay_ms ?? 0}
      onChange={after_condition_delay_ms => update({ ...value, after_condition_delay_ms })}/>}
    <MaxAgeField value={value.max_age_ms} onChange={max_age_ms => update({ ...value, max_age_ms })}/>
  </div>;
}
