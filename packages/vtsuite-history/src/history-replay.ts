import type { HistoryReplayPosition } from '../../vtsuite-library-ui/src/workbench.js';
import type { HistoryReplayAgentCommand } from './controller.js';

export function historyReplayCloseRequest(queryId: string, replayId: string,
  command?: Pick<HistoryReplayAgentCommand, 'requestId' | 'command'>) {
  return { queryId, replayId, ...(command?.command === 'close' ? { agentRequestId: command.requestId } : {}) };
}
import type { HistoryResult } from './remote.js';

export interface HistoryReplayTimeline {
  id: string;
  label: string;
  fromNs: string;
  toNs: string;
}

export interface HistoryReplaySnapshot extends HistoryReplayPosition {
  replayId: string;
  fromNs: string;
  toNs: string;
  currentNs: string;
  timelines: HistoryReplayTimeline[];
  diagnostics?: Record<string, unknown>;
}

export function historyReplaySnapshot(result: HistoryResult, replayId?: string): HistoryReplaySnapshot {
  const timelines = Array.isArray(result.timelines) ? result.timelines.map((value: Record<string, unknown>) => ({
    id: String(value.id ?? ''),
    label: String(value.label ?? value.id ?? ''),
    fromNs: String(value.fromNs ?? value.from_ns ?? result.fromNs ?? ''),
    toNs: String(value.toNs ?? value.to_ns ?? result.toNs ?? ''),
  })).filter((timeline: HistoryReplayTimeline) => timeline.id) : [];
  const timeNs = String(result.timeNs ?? result.currentNs ?? '');
  return {
    replayId: String(result.replayId ?? replayId ?? ''),
    fromNs: String(result.fromNs ?? ''),
    toNs: String(result.toNs ?? ''),
    currentNs: timeNs,
    timeNs,
    timelineId: String(result.timelineId ?? timelines[0]?.id ?? ''),
    timelines,
    values: Array.isArray(result.values) ? result.values : [],
    gaps: Array.isArray(result.gaps) ? result.gaps : [],
    ...(result.diagnostics && typeof result.diagnostics === 'object'
      ? { diagnostics: result.diagnostics as Record<string, unknown> } : {}),
    ...(result.provenance && typeof result.provenance === 'object'
      ? { provenance: result.provenance as Record<string, unknown> } : {}),
  };
}

export function replayRange(snapshot: HistoryReplaySnapshot, timelineId = snapshot.timelineId) {
  const timeline = snapshot.timelines.find(item => item.id === timelineId);
  const fromNs = timeline?.fromNs || snapshot.fromNs;
  const toNs = timeline?.toNs || snapshot.toNs;
  return /^-?\d+$/.test(fromNs) && /^-?\d+$/.test(toNs) && BigInt(toNs) >= BigInt(fromNs)
    ? { fromNs, toNs } : undefined;
}

export function replayTimeAt(snapshot: HistoryReplaySnapshot, fraction: number, timelineId?: string) {
  const range = replayRange(snapshot, timelineId);
  if (!range) return undefined;
  const start = BigInt(range.fromNs), end = BigInt(range.toNs);
  const clamped = Math.max(0, Math.min(1, fraction));
  const scale = 1_000_000n;
  return (start + ((end - start) * BigInt(Math.round(clamped * Number(scale)))) / scale).toString();
}

export function replayFraction(snapshot: HistoryReplaySnapshot, timelineId?: string) {
  const range = replayRange(snapshot, timelineId);
  if (!range || !/^-?\d+$/.test(snapshot.currentNs)) return 0;
  const start = BigInt(range.fromNs), end = BigInt(range.toNs);
  if (start === end) return 0;
  const current = BigInt(snapshot.currentNs);
  const clamped = current < start ? start : current > end ? end : current;
  return Number(((clamped - start) * 1_000_000n) / (end - start)) / 1_000_000;
}

export function replayDateTimeInput(ns: string) {
  if (!/^-?\d+$/.test(ns)) return '';
  const date = new Date(Number(BigInt(ns) / 1_000_000n));
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function replayNsFromDateTimeInput(value: string) {
  const milliseconds = new Date(value).getTime();
  if (!Number.isFinite(milliseconds)) throw new Error('请输入有效的回放时间。');
  return (BigInt(milliseconds) * 1_000_000n).toString();
}

export function replayTimeLabel(ns: string) {
  if (!/^-?\d+$/.test(ns)) return '—';
  const value = BigInt(ns);
  const milliseconds = Number(value / 1_000_000n);
  const date = new Date(milliseconds);
  const nanos = (value % 1_000_000_000n + 1_000_000_000n) % 1_000_000_000n;
  return `${date.toLocaleString('zh-CN', { hour12: false })}.${nanos.toString().padStart(9, '0')}`;
}

export function replayStepNs(seconds: string): bigint | undefined {
  const value = seconds.trim();
  if (!/^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(value)) return;
  const [whole, fraction = ''] = value.split('.');
  const nanoseconds = BigInt(whole || '0') * 1_000_000_000n + BigInt(fraction.padEnd(3, '0')) * 1_000_000n;
  if (nanoseconds > 0n && nanoseconds <= 9_223_372_036_854_775_807n) return nanoseconds;
}
