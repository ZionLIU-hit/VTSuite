import { eventKind, isSend, rowTimestamp } from './presentation.js';
import type { VTSuiteEvent } from './types.js';
import { telemetryBinding, verdictDetails, verdictView } from './verdict.js';

type Row = Record<string, unknown>;
const object = (item: unknown): Row => item && typeof item === 'object' && !Array.isArray(item) ? item as Row : {};
const fields = (item: Row) => Object.fromEntries(Object.entries(item).filter(([key, value]) =>
  !['telemetry_id','telemetryId','variableId'].includes(key) &&
  (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string')));

export function offersHistory(event: VTSuiteEvent) {
  const kind = eventKind(event);
  return kind !== 'diagnostic' && kind !== 'report' && !!event.modelId;
}

// The history client traverses all nested references. Do not forward an entire
// rule snapshot, unrelated start/end conditions, or another formula operand.
function samples(entry: Row): Row[] {
  const deps = Array.isArray(entry.dependencies) ? entry.dependencies : [];
  const ids = object(entry.calculation).telemetry_ids;
  const inputs = deps.length ? deps : Array.isArray(ids) && ids.length ? ids : [entry];
  return inputs.flatMap(input => {
    const c = typeof input === 'string' ? {telemetry_id: input} : object(input);
    const {id, name, sourceId, packetId} = telemetryBinding(c);
    if (!id) return [];
    const sample = object(c.referenced_sample ?? c.sample ?? c.frame);
    return [{ ...fields(c), ...fields(sample), telemetryId:id, name, sourceId, packetId,
      ...(c.criterion ? {criterion: fields(object(c.criterion))} : {}) }];
  });
}

export function hasHistorySample(entry: Row) { return samples(entry).length > 0; }

export function eventHistoryPayload(event: VTSuiteEvent, single?: Row): Row | undefined {
  if (!offersHistory(event)) return;
  const occurred = rowTimestamp(event).utc;
  if (!occurred) return;
  const details = event.details ?? {};
  const d = verdictDetails(event) ?? details;
  const evidence = object(d.evidence);
  const verdict = verdictView(event);
  const context = d.recordingContext ?? d.recording_context ?? details.recordingContext ?? details.recording_context
    ?? evidence.recordingContext ?? evidence.recording_context;
  const criteria = isSend(event) ? [] : single ? samples(single)
    : verdict ? verdict.readings.flatMap(reading => samples(reading.evidence)) : samples(d);
  if (single && !criteria.length) return;
  return {
    modelId:event.modelId, runId:event.runId ?? d.runId ?? d.run_id ?? details.runId,
    rule_name:verdict?.name ?? details.commandName ?? details.rule_name ?? event.summary,
    occurred_at_utc:occurred, beforeMs:5000, afterMs:5000,
    ...(context ? {recordingContext:context} : {}),
    evidence:{criteria}, ...(!criteria.length ? {timeOnly:true} : {}),
  };
}
