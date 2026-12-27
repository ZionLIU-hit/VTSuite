import React, { useEffect, useRef, useState } from 'react';
import type { TestPhase } from './model.js';

export type RunPhase = TestPhase & { status: string; durationMs?: number; failureReason?: string };

const states: Record<string,string> = {
  ACTIVE:'进行中', WAITING_ENTER:'等待进入', COMPLETED:'已结束', PENDING:'待进入',
  SKIPPED:'已跳过', FAILED:'失败', NOT_RUN:'未进入', STOPPED:'已停止', INCOMPLETE:'未完成',
};

export function currentPhaseIndex(phases: RunPhase[]) {
  // A parent can remain active while its child runs or waits for a condition.
  for (let i = phases.length - 1; i >= 0; i--) {
    if (['ACTIVE', 'WAITING_ENTER', 'FAILED', 'STOPPED', 'INCOMPLETE'].includes(phases[i].status)) return i;
  }
  for (let i = phases.length - 1; i >= 0; i--) {
    if (phases[i].status === 'COMPLETED') return i;
  }
  return 0;
}

export function PhaseStrip({phases, names, numbers}: {
  phases: RunPhase[]; names: Map<string,string>; numbers: Map<string,string>;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const current = currentPhaseIndex(phases);
  const [browse, setBrowse] = useState<number>();
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(strip.current!);
    return () => observer.disconnect();
  }, []);
  // Follow transitions, never the elapsed-time ticks while browsing another page.
  useEffect(() => setBrowse(undefined), [current]);

  const count = phases.length;
  // Reserve room for the ordinal, name, status and a running clock. The
  // range selector and both arrows take 180 px including their gaps.
  const itemWidth = 180;
  const controlsWidth = 180;
  const paged = width > 0 && count > 1 && count * itemWidth > width;
  const size = paged ? Math.max(1, Math.floor((width - controlsWidth) / itemWidth)) : count;
  const selected = Math.min(browse ?? current, count - 1);
  const first = Math.floor(selected / size) * size;
  const end = Math.min(first + size, count);
  const label = (p: RunPhase) => numbers.get(p.phase_id) + '. ' + p.name;
  const state = (p: RunPhase) => states[p.status] ?? p.status;
  return <div ref={strip} className="vt-phase-strip" role="group" aria-label="阶段进度">
    <div className="vt-phase-page">
      {phases.slice(first,end).map((p,i) => <div key={p.phase_id} className="vt-phase-progress"
        data-state={p.status} data-located={browse === first+i || undefined} aria-current={first+i === current ? 'step' : undefined}
        title={[names.get(p.phase_id),state(p),p.failureReason].filter(Boolean).join(' · ')}>
        <span>{label(p)}</span>
        <b>{state(p)}{typeof p.durationMs === 'number' && ' ' + (p.durationMs/1000).toFixed(2) + ' s'}</b>
      </div>)}
    </div>
    {paged && <div className="vt-phase-pages">
      <button type="button" aria-label="上一页阶段" disabled={!first} onClick={()=>setBrowse(first-1)}>‹</button>
      <select aria-label="定位阶段" title="选择要查看的阶段" value=""
        onChange={event=>setBrowse(Number(event.target.value))}>
        <option value="" disabled>{size === 1 ? first+1 : (first+1)+'–'+end} / {count}</option>
        {phases.map((p,i)=><option key={p.phase_id} value={i}>{label(p)} · {state(p)}</option>)}
      </select>
      <button type="button" aria-label="下一页阶段" disabled={end === count} onClick={()=>setBrowse(end)}>›</button>
    </div>}
  </div>;
}
