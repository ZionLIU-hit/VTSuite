import { useEffect, useLayoutEffect, useRef } from 'react';
import type { Run } from './model.js';

export function seconds(ms: number) {
  return (ms / 1000).toFixed(3) + ' s';
}

export function relativeSeconds(ms: number) {
  return (ms < 0 ? '−' : '+') + seconds(Math.abs(ms));
}

// A single monotonic origin for a continuous segment of a run. Polls describe
// state and deadlines, not ticks: IPC latency must not change the clock rate.
export class RunClock {
  private origin?: number;
  private id?: string;
  private last = 0;
  private running = false;

  sync(id: string, elapsed: number, running: boolean, now: number) {
    if (this.id !== id || !this.running || !running) {
      // A pause acknowledgement can arrive just behind a rendered frame.
      // Hold that frame until the resumed native time catches up.
      this.last = this.id === id ? Math.max(this.last, elapsed) : elapsed;
      this.id = id;
      this.origin = now - elapsed;
    }
    this.running = running;
  }

  at(now: number, deadline?: number) {
    if (this.running && this.origin !== undefined) {
      const projected = Math.floor(now - this.origin);
      this.last = Math.max(this.last, Math.min(projected, deadline ?? Infinity));
    }
    return this.last;
  }
}

const useLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;
function paint(node: HTMLSpanElement | null, text: string) {
  if (node && node.textContent !== text) node.textContent = text;
}

// Only these text nodes change each frame. Do not re-render the step tree,
// plots or evidence tables at the display's refresh rate.
export function useRunClock(run: Run | undefined, live: boolean, deadline?: number) {
  const elapsed = useRef<HTMLSpanElement>(null);
  const t0 = useRef<HTMLSpanElement>(null);
  const delay = useRef<HTMLSpanElement>(null);
  const post = useRef<HTMLSpanElement>(null);
  const clock = useRef<RunClock>();
  const hold = useRef(false);
  useLayout(() => {
    if (!live || !run || typeof run.elapsedMs !== 'number') {
      clock.current = undefined;
      return;
    }
    const timer = clock.current ??= new RunClock();
    const running = run.status === 'RUNNING';
    const postEnd = run.postMonitorRemainingMs == null ? undefined : run.elapsedMs + run.postMonitorRemainingMs;
    const postStart = run.postMonitorElapsedMs == null ? undefined : run.elapsedMs - run.postMonitorElapsedMs;
    timer.sync(run.runId, run.elapsedMs, running, performance.now());
    let frame = 0;
    const tick = () => {
      if (running) frame = requestAnimationFrame(tick);
      if (running && hold.current) return;
      const ms = timer.at(performance.now(), deadline ?? postEnd);
      paint(elapsed.current, '运行 ' + seconds(ms));
      if (run.t0ElapsedMs != null) paint(t0.current, 'T0 ' + relativeSeconds(ms - run.t0ElapsedMs));
      if (deadline != null) paint(delay.current, '等待延时，剩余 ' + seconds(Math.max(0, deadline - ms)));
      if (run.postMonitorPhase === 'STABILIZING' && run.endStrategy?.stableForMs != null) {
        const target = run.endStrategy.stableForMs;
        const held = (run.postMonitorStableElapsedMs ?? 0) + ms - run.elapsedMs!;
        paint(post.current, '（' + seconds(Math.min(target,Math.max(0,held))) + ' / ' + seconds(target) + '）');
      } else if (postEnd != null) paint(post.current, '（剩余 ' + seconds(Math.max(0, postEnd - ms)) + '）');
      else if (postStart != null) paint(post.current, '（已持续 ' + seconds(Math.max(0, ms - postStart)) + '）');
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [run, live, deadline]);
  return { elapsed, t0, delay, post, hold };
}
