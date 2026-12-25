import { useEffect, useRef, useState } from 'react';
import { type eventGroups, eventTimeMs, isSend } from './presentation.js';
import type { EventRequest, VTSuiteEvent } from './types.js';
import { verdictDetails } from './verdict.js';

export type EventGroup = ReturnType<typeof eventGroups>[number];
export type RunSends = { runId: string; groups: EventGroup[]; flagged: number; sendCount?: number; verdictCount?: number; specificationName?: string };
type Boundary = { start?: VTSuiteEvent; end?: VTSuiteEvent };
type Boundaries = Map<string, Boundary>;
export const runKey = (modelId: string, runId: string) => JSON.stringify([modelId, runId]);
export function eventRunName(event?: VTSuiteEvent) {
  for (const name of [event?.details?.specificationName, event?.details?.specification_name])
    if (typeof name === 'string' && name.trim()) return name.trim();
}

const specScopes = new Set(['STEP', 'PHASE', 'GLOBAL']);
function isSpecVerdict(event: VTSuiteEvent) {
  if (!verdictDetails(event)) return false;
  return event.source === 'testing'
    || specScopes.has(String(event.details?.test_monitor_scope ?? ''))
    || event.type.startsWith('test.');
}

function runIdOf(group: EventGroup) {
  return group.phases.map(item => item.runId || item.details?.runId)
    .find((id): id is string => typeof id === 'string' && !!id.trim());
}

function groupFlagged(group: EventGroup) {
  const verdict = verdictDetails(group.latest);
  if (verdict && (verdict.passed === false || verdict.outcome === 'FAIL' || verdict.result === 'FAIL')) return true;
  return group.phases.some(item => item.severity !== 'info' || ['STATE_UNCERTAIN', 'LOCAL_SEND_FAILED'].includes(item.status));
}

function hasVerdictRow<T extends EventGroup | RunSends>(rows: T[]) {
  return rows.some(row => 'latest' in row
    ? row.latest.type.startsWith('tm.verdict.')
    : row.groups.some(group => group.latest.type.startsWith('tm.verdict.')));
}

// Verdict batches can arrive late. Position a folded run at its newest event,
// keeping the archive sequence intact for pagination and boundary lookups.
function timelineOrder<T extends EventGroup | RunSends>(rows: T[], category: string): T[] {
  if (category === 'send' || category === 'diagnostic' || !hasVerdictRow(rows)) return rows;
  const timed = rows.map(row => {
    const latest = 'latest' in row ? row.latest : row.groups[0].latest;
    return { row, ms: eventTimeMs(latest), seq: latest.seq };
  });
  timed.sort((a, b) => b.ms - a.ms || b.seq - a.seq);
  return timed.map(item => item.row);
}

// The input is newest-first and already de-duplicated by request. Fold send
// records and specification-related verdicts into the same run group.
export function groupRunSends(groups: EventGroup[], category: string) {
  const rows: (EventGroup | RunSends)[] = [];
  const runs = new Map<string, RunSends>();
  if (category !== 'send' && category !== 'verdict' && category !== 'business' && category !== 'all')
    return { rows: timelineOrder(groups, category), runs };
  for (const group of groups) {
    const { latest, phases } = group;
    const send = isSend(latest);
    const verdict = !send && isSpecVerdict(latest);
    const runId = (send || verdict) ? runIdOf(group) : undefined;
    if (!runId) { rows.push(group); continue; }
    const key = runKey(latest.modelId, runId);
    let run = runs.get(key);
    if (!run) {
      run = { runId, groups: [], flagged: 0, sendCount: 0, verdictCount: 0 };
      rows.push(run);
      runs.set(key, run);
    }
    run.groups.push(group);
    if (send) run.sendCount = (run.sendCount ?? 0) + 1;
    else run.verdictCount = (run.verdictCount ?? 0) + 1;
    if (!run.specificationName) {
      for (const phase of phases) {
        if ((phase.runId || phase.details?.runId) !== runId) continue;
        run.specificationName = eventRunName(phase);
        if (run.specificationName) break;
      }
    }
    if (groupFlagged(group)) run.flagged++;
  }
  for (const run of runs.values()) {
    if ((run.verdictCount ?? 0) > 0 && run.groups.length > 1) {
      run.groups.sort((a, b) => eventTimeMs(b.latest) - eventTimeMs(a.latest) || b.latest.seq - a.latest.seq);
    }
  }
  return { rows: timelineOrder(rows, category), runs };
}

// Look up each displayed run once, independently of command polling and
// start/end pagination. Avoid rereading deleted archives on every new send.
export function useRunNames(request: EventRequest, modelId: string, runs: Map<string, RunSends>) {
  const cache = useRef(new Map<string, string>());
  const [names, setNames] = useState(new Map<string, string>());
  const membership = JSON.stringify([...runs.values()].filter(run => !run.specificationName &&
    run.groups[0].latest.modelId === modelId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(run.runId))
    .map(run => run.runId).sort());
  useEffect(() => {
    const stop = new AbortController();
    const ids: string[] = JSON.parse(membership);
    const missing = ids.filter(id => !cache.current.has(runKey(modelId, id)));
    const resolve = async () => {
      for (let i = 0; i < missing.length; i += 32) {
        const runIds = missing.slice(i, i + 32);
        const result = await request('run.names', { modelId, runIds }, stop.signal);
        if (stop.signal.aborted || result.status !== 'OK' || result.modelId !== modelId || !Array.isArray(result.names)) return;
        for (const id of runIds) cache.current.set(runKey(modelId, id), '');
        for (const entry of result.names) {
          if (entry && runIds.includes(entry.runId) && typeof entry.name === 'string')
            cache.current.set(runKey(modelId, entry.runId), entry.name.trim());
        }
        setNames(new Map(cache.current));
      }
    };
    void resolve().catch(() => {}); // An older host can still show the original events.
    return () => stop.abort();
  }, [request, modelId, membership]);
  return names;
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
          if (!event.runId || event.modelId !== modelId || !runs.has(runKey(modelId, event.runId))) continue;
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
