import { useEffect, useState } from 'react';
import { type eventGroups, isSend } from './presentation.js';
import type { EventRequest, VTSuiteEvent } from './types.js';

export type EventGroup = ReturnType<typeof eventGroups>[number];
export type RunSends = { runId: string; groups: EventGroup[]; flagged: number };
type Boundary = { start?: VTSuiteEvent; end?: VTSuiteEvent };
type Boundaries = Map<string, Boundary>;

// The input is newest-first and already de-duplicated by request. Only send
// records participate, even if an alarm carries the very same run id.
export function groupRunSends(groups: EventGroup[], category: string) {
  const rows: (EventGroup | RunSends)[] = [];
  const runs = new Map<string, RunSends>();
  if (category !== 'send' && category !== 'business') return { rows: groups, runs };
  for (const group of groups) {
    const { latest, phases } = group;
    const runId = isSend(latest) && phases.map(item => item.runId || item.details?.runId)
      .find((id): id is string => typeof id === 'string' && !!id.trim());
    if (!runId) { rows.push(group); continue; }
    const key = JSON.stringify([latest.modelId, runId]);
    let run = runs.get(key);
    if (!run) {
      run = { runId, groups: [], flagged: 0 };
      rows.push(run);
      runs.set(key, run);
    }
    run.groups.push(group);
    if (phases.some(item => item.severity !== 'info' || ['STATE_UNCERTAIN', 'LOCAL_SEND_FAILED'].includes(item.status))) run.flagged++;
  }
  return { rows, runs };
}

// Run boundaries are diagnostic events. Query them separately so command
// pagination, filters, counts and archive export still use their own cursor.
export function useRunBoundaries(request: EventRequest, modelId: string, runs: Map<string, RunSends>) {
  const [boundaries, setBoundaries] = useState<Boundaries>(new Map());
  const membership = JSON.stringify([...runs.keys()].sort());
  useEffect(() => {
    if (!runs.size) { setBoundaries(new Map()); return; }
    const stop = new AbortController();
    const batches = [...runs.values()];
    const latest = Math.max(...batches.map(batch => batch.groups[0].latest.seq));
    const earliest = Math.min(...batches.map(batch => batch.groups.at(-1)!.latest.seq));
    let timer: ReturnType<typeof setTimeout>;
    // Keep the initial lookup near the visible pages, including runs whose
    // first command precedes the current page. Never scan from the archive head.
    const after = Math.max(0, earliest - 8192);
    const before = latest + 8192;
    const known: Boundaries = new Map();
    let cursor = latest;
    const read = async (type: string, args: Record<string, unknown>) => {
      const page = await request('query', { modelId, category: 'diagnostic', type, limit: 200, ...args }, stop.signal);
      if (page.status !== 'OK') throw Error(page.message ?? page.status);
      return page.events ?? [];
    };
    const refresh = async (initial: boolean) => {
      try {
        const events = initial
          ? (await Promise.all(['test.run.started', 'test.run.finished'].map(type => read(type, { after, before, latest: true })))).flat()
          : await read('test.run.finished', { after: cursor });
        if (stop.signal.aborted) return;
        for (const event of events) {
          cursor = Math.max(cursor, event.seq);
          if (!event.runId || !runs.has(JSON.stringify([event.modelId, event.runId]))) continue;
          const key = event.type === 'test.run.started' ? 'start' : 'end';
          known.set(event.runId, { ...known.get(event.runId), [key]: event });
        }
        if (initial || events.length) setBoundaries(new Map(known));
        if (batches.some(({ runId }) => known.get(runId)?.start && !known.get(runId)?.end))
          timer = setTimeout(() => void refresh(false), 1800);
      } catch {
        // Missing context must not prevent inspection of the loaded sends.
        if (!stop.signal.aborted) timer = setTimeout(() => void refresh(initial), 5000);
      }
    };
    void refresh(true);
    return () => { stop.abort(); clearTimeout(timer); };
    // A new send in an already displayed run doesn't require a new lookup.
  }, [request, modelId, membership]);
  return boundaries;
}
