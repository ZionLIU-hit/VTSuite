import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { eventHistoryPayload } from './event-history.js';
import { canMultiHistory, multiHistoryPayload } from './multi-history.js';
import type { EventGroup, RunSends } from './run-sends.js';
import type { EventRequest, VTSuiteEvent } from './types.js';

type Checked = ReadonlyMap<string, VTSuiteEvent>;

// Use the displayed order, not archive sequence numbers. A collapsed run is
// not a range of visible commands, and its heading is not a telemetry event.
export function selectableRows(rows: (EventGroup | RunSends)[], expanded: ReadonlySet<string>, modelId: string) {
  const events: VTSuiteEvent[] = [];
  const add = ({ latest }: EventGroup) => {
    if (latest.modelId === modelId && canMultiHistory(latest)) events.push(latest);
  };
  for (const row of rows) {
    if (!('groups' in row)) add(row);
    else if (expanded.has(row.runId)) row.groups.forEach(add);
  }
  return events;
}

export function changeChecked(current: Checked, visible: VTSuiteEvent[], target?: string, anchor?: string) {
  const index = visible.findIndex(event => event.eventId === target);
  if (target !== undefined && index < 0) return current;
  const start = anchor ? visible.findIndex(event => event.eventId === anchor) : -1;
  const range = target === undefined ? visible : start < 0 ? [visible[index]]
    : visible.slice(Math.min(start, index), Math.max(start, index) + 1);
  const clear = start < 0 && range.every(event => current.has(event.eventId));
  const next = new Map(current);
  for (const event of range) {
    if (clear) next.delete(event.eventId);
    else next.set(event.eventId, event);
  }
  return next;
}

export function useEventSelection(request: EventRequest, modelId: string, rows: (EventGroup | RunSends)[],
  onHistory: ((payload: Record<string, unknown>) => void) | undefined, enabled: boolean) {
  const [expanded, setExpanded] = useState(new Set<string>());
  const [checked, setChecked] = useState<Checked>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const anchor = useRef<string>();
  const pending = useRef<AbortController>();
  const visible = useMemo(() => onHistory ? selectableRows(rows, expanded, modelId) : [],
    [rows, expanded, modelId, !!onHistory]);
  const visibleIds = useMemo(() => new Set(visible.map(event => event.eventId)), [visible]);
  const visibleCount = visible.reduce((total, event) => total + Number(checked.has(event.eventId)), 0);
  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = undefined;
    setBusy(false);
    setError('');
  }, []);
  useLayoutEffect(() => {
    if (!enabled || !onHistory) cancel();
    return () => pending.current?.abort();
  }, [modelId, enabled, !!onHistory, cancel]);
  // A slower interval lookup must never replace a later direct row or sample lookup.
  const directHistory = useCallback((payload: Record<string, unknown>) => {
    cancel();
    onHistory?.(payload);
  }, [cancel, onHistory]);
  const clear = useCallback(() => {
    cancel();
    anchor.current = undefined;
    setChecked(new Map());
  }, [cancel]);
  const check = useCallback((event?: VTSuiteEvent, shift = false) => {
    cancel();
    const start = shift ? anchor.current : undefined;
    if (!start || !visibleIds.has(start)) anchor.current = event?.eventId;
    setChecked(previous => changeChecked(previous, visible, event?.eventId, start));
  }, [cancel, visible, visibleIds]);
  const open = async () => {
    if (!enabled || !onHistory || !checked.size || pending.current) return;
    const stop = new AbortController();
    pending.current = stop;
    setBusy(true);
    setError('');
    try {
      const events = [...checked.values()];
      const payload = events.length === 1 ? eventHistoryPayload(events[0])
        : await multiHistoryPayload(request, modelId, events, stop.signal);
      if (!payload) throw new Error('所选事件没有有效的历史查询时间。');
      if (!stop.signal.aborted) onHistory(payload);
    } catch (reason) {
      if (!stop.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (pending.current === stop) {
        pending.current = undefined;
        setBusy(false);
      }
    }
  };
  const toggleRun = (id: string) => setExpanded(old => {
    const next = new Set(old);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return { checked, visibleIds, visibleCount, check, clear, open, busy, error, anchor, expanded, toggleRun,
    directHistory: onHistory && directHistory };
}
