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
export function useRunNames(request: EventRequest, modelId: string, runs: Map<string, RunSends>, active = true) {
  const cache = useRef(new Map<string, string>());
  const [names, setNames] = useState(new Map<string, string>());
  const membership = JSON.stringify([...runs.values()].filter(run => !run.specificationName &&
    run.groups[0].latest.modelId === modelId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(run.runId))
    .map(run => run.runId).sort());
  useEffect(() => {
    if (!active) return;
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
  }, [request, modelId, membership, active]);
  return names;
}

// Boundary lookups use a separate, ascending cursor for each open run.
// Batch the visible panels together. Closing the last panel cancels the
// request but keeps its cursor, never the panel's scroll/selection state.
type Span = { runId: string; first: number; last: number };
type Listener = { spans: Span[]; publish(rows: Boundaries): void };
type RecordState = { value: Boundary; cursor: number };

export class RunBoundaryStore {
  private listeners = new Set<Listener>();
  private known = new Map<string, RecordState>();
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: AbortController;
  private dirty = false;
  constructor(private request: EventRequest, private modelId: string) {}

  get idle() { return !this.listeners.size; }
  private send(listener: Listener) {
    const rows: Boundaries = new Map();
    for (const {runId} of listener.spans) {
      const row = this.known.get(runId);
      if (row) rows.set(runId, row.value);
    }
    listener.publish(rows);
  }

  subscribe(spans: Span[], publish: Listener['publish']) {
    const active = new Set([...this.listeners].flatMap(item => item.spans.map(span => span.runId)));
    const listener = {spans, publish};
    this.listeners.add(listener);
    this.send(listener);
    if (spans.some(span => !active.has(span.runId))) {
      if (this.pending) this.dirty = true;
      else this.schedule(0);
    }
    return () => {
      this.listeners.delete(listener);
      if (this.idle) {
        clearTimeout(this.timer);
        this.pending?.abort();
        this.pending = undefined;
        this.dirty = false;
        while (this.known.size > 1200) this.known.delete(this.known.keys().next().value!);
      }
    };
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), delay);
  }

  private async refresh() {
    if (this.idle || this.pending) return;
    const spans = new Map<string, Span>();
    for (const listener of this.listeners) for (const span of listener.spans) {
      const old = spans.get(span.runId);
      spans.set(span.runId, old ? {runId: span.runId, first: Math.min(span.first, old.first), last: Math.max(span.last, old.last)} : span);
    }
    if (this.known.size > 1200) {
      for (const id of this.known.keys()) {
        if (this.known.size <= 1200) break;
        if (!spans.has(id)) this.known.delete(id);
      }
    }
    const missing = [...spans.values()].filter(s => !this.known.has(s.runId));
    const open = [...spans.keys()].filter(id => {
      const row = this.known.get(id)?.value;
      return row?.start && !row.end;
    });
    if (!missing.length && !open.length) return;
    const stop = this.pending = new AbortController();
    const read = async (type: string, args: Record<string, unknown>) => {
      const page = await this.request('query', { modelId:this.modelId, category:'diagnostic', type, limit:200, ...args }, stop.signal);
      if (page.status !== 'OK') throw Error(page.message ?? page.status);
      return page;
    };
    let retry: number | undefined;
    try {
      const near = {
        latest:true, after:Math.max(0,Math.min(...missing.map(s => s.first)) - 8192),
        before: Math.max(...missing.map(s => s.last)) + 8192,
      };
      const [starts, ends, changes] = await Promise.all([
        missing.length ? read('test.run.started', near) : undefined,
        missing.length ? read('test.run.finished', near) : undefined,
        open.length ? read('test.run.finished', {after:Math.min(...open.map(id => this.known.get(id)!.cursor))}) : undefined,
      ]);
      if (stop.signal.aborted) return;
      for (const span of missing) this.known.set(span.runId, {value:{},cursor:span.last});
      const events = [...starts?.events ?? [], ...ends?.events ?? [], ...changes?.events ?? []];
      for (const event of events) {
        if (!event.runId || event.modelId !== this.modelId || !spans.has(event.runId)) continue;
        const current = this.known.get(event.runId)!;
        const key = event.type === 'test.run.started' ? 'start' : 'end';
        current.value = {...current.value,[key]:event};
      }
      if (changes) {
        const cursor = Math.max(changes.cursor ?? 0, ...(changes.events ?? []).map(event => event.seq));
        for (const id of open) {
          const row = this.known.get(id)!;
          row.cursor = Math.max(row.cursor,cursor);
        }
      }
      if (events.length || missing.length) for (const listener of this.listeners) this.send(listener);
      if ([...spans.keys()].some(id => {
        const row = this.known.get(id)?.value;
        return row?.start && !row.end;
      })) retry = changes?.hasMore ? 0 : 1800;
    } catch {
      retry = 5000; // Boundary context must not block inspection of already loaded sends.
    } finally {
      if (this.pending === stop) {
        this.pending = undefined;
        if (this.dirty) { this.dirty = false; retry = 0; }
        if (retry !== undefined && !this.idle) this.schedule(retry);
      }
    }
  }
}

const feeds = new WeakMap<EventRequest, Map<string,RunBoundaryStore>>();
function boundaryStore(request: EventRequest, modelId: string) {
  let models = feeds.get(request);
  if (!models) feeds.set(request, models = new Map());
  let store = models.get(modelId);
  if (!store) {
    store = new RunBoundaryStore(request,modelId);
    models.set(modelId,store);
    for (const [id,old] of models) if (models.size > 8 && old.idle && old !== store) models.delete(id);
  }
  return store;
}

export function useRunBoundaries(request: EventRequest, modelId: string, runs: Map<string, RunSends>, active = true) {
  const [boundaries, setBoundaries] = useState<Boundaries>(new Map());
  const membership = JSON.stringify([...runs.keys()].sort());
  useEffect(() => {
    if (!active || !modelId) return;
    if (!runs.size) { setBoundaries(new Map()); return; }
    const spans = [...runs.values()].map(({runId,groups}) => ({
      runId, first:groups.at(-1)!.latest.seq, last:groups[0].latest.seq,
    }));
    return boundaryStore(request,modelId).subscribe(spans,setBoundaries);
  }, [request, modelId, membership, active]);
  return boundaries;
}
