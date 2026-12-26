import type { HistoryCommandMarker } from './history-command-markers.js';
import type { Json } from './controller.js';
import type { ReportVariable } from '../../vtsuite-core/src/report/report-types.js';
import type { Request } from './recorded-column.js';

const text = (...values: unknown[]) => values.find((v): v is string => typeof v === 'string' && !!v.trim())?.trim() || '';
const nanos = (v: unknown) => typeof v === 'string' && /^\d{1,19}$/.test(v) ? BigInt(v) : undefined;
const pathKey = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

export function historySelection(event: Json) {
  const evidence = event.evidence ?? event;
  const time = Date.parse(text(event.occurred_at_utc, event.observed_at_utc, event.recorded_at_utc));
  const center = nanos(event.receiveNs ?? event.timeNs ?? evidence.receiveNs ?? evidence.receive_ns ?? evidence.timeNs ?? evidence.time_ns)
    ?? (Number.isFinite(time) ? BigInt(time) * 1000000n : undefined);
  const padding = (v: unknown) => BigInt(Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : 5000) * 1000000n;
  const from = nanos(event.beforeNs ?? event.fromNs) ?? (center != null ? center - padding(event.beforeMs) : undefined);
  const to = nanos(event.afterNs ?? event.toNs) ?? (center != null ? center + padding(event.afterMs) + 1n : undefined);
  if (from == null || to == null || from < 0n || from >= to || to > 9223372036854775807n)
    throw new Error('记录缺少有效时间范围，无法定位历史数据。');
  const refs = new Map<string,ReportVariable>();
  function visit(item: unknown, source = '', packet = '') {
    if (Array.isArray(item)) { item.forEach(v => visit(v, source, packet)); return; }
    if (!item || typeof item !== 'object') return;
    const v = item as Json;
    const sourceId = text(v.sourceId, v.source_id, v.referenceSourceId, source);
    const packetId = text(v.packetId, v.packet_id, packet);
    const telemetryId = text(v.telemetryId, v.telemetry_id, v.variableId);
    if (telemetryId) {
      const key = JSON.stringify([sourceId, packetId, telemetryId]);
      refs.set(key, {sourceId, packetId, telemetryId, name: text(v.telemetryName, v.telemetry_name, v.name, refs.get(key)?.name, telemetryId),
        unit: text(v.unit, refs.get(key)?.unit)});
      // The scoped row is authoritative. A nested legacy criterion may repeat a qualified ID.
      return;
    }
    Object.values(v).forEach(child => visit(child, sourceId, packetId));
  }
  if (!event.timeOnly) visit(evidence);
  const c = event.recordingContext ?? event.recording_context ?? {};
  const recordingId = text(c.recordingId, c.recording_id, c.sessionId, c.session_id, event.recordingSessionId, event.recording_session_id);
  const databasePath = text(c.databasePath, c.database_path);
  const multiRecord = event.multiRecord === true;
  const commandMarkers: HistoryCommandMarker[] = [];
  if (multiRecord && Array.isArray(event.commandMarkers)) {
    for (const row of event.commandMarkers) {
      const time = nanos(row?.timeNs);
      if (time == null || time < from || time >= to) continue;
      commandMarkers.push({timeNs:String(time), name:text(row.name, '未命名指令')});
    }
    commandMarkers.sort((a,b) => Number(BigInt(a.timeNs) - BigInt(b.timeNs)));
  }
  const markers: string[] = [];
  if (center != null && center >= from && center < to) {
    markers.push(String(center));
    const end = nanos(event.intervalEndNs);
    if (end != null && end > center && end < to) markers.push(String(end));
  }
  return {markers, multiRecord, commandMarkers, label: text(event.rule_name, event.event_class, '运行记录'), recordingId, databasePath,
    fromNs: String(from), toNs: String(to), variables: [...refs.values()]};
}
export type EventSelection = ReturnType<typeof historySelection>;

// Search the model's history directory. Never register a directory supplied by event text.
export async function findEventRecording(request: Request, event: EventSelection, directory: string, explicitId = '') {
  const {fromNs, toNs, recordingId, databasePath} = event;
  let offset = 0;
  const matches: string[] = [];
  for (;;) {
    const page = await request('sources.list', { ...(directory ? {directory} : {}), cacheDirectory: false, fromNs, toNs, offset, limit: 500 });
    directory ||= text(page.directory);
    for (const row of page.sources ?? page.items ?? []) {
      const id = text(row.recordingId, row.id, row.sessionId);
      if (!id) continue;
      if (explicitId || recordingId) {
        if (id !== (explicitId || recordingId)) continue;
      } else if (databasePath && pathKey(databasePath) !== pathKey(text(row.databasePath))) continue;
      matches.push(id);
    }
    if (page.nextOffset == null) break;
    if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error('录制列表分页无效。');
    offset = page.nextOffset;
  }
  if (!matches.length) throw new Error('此时段未找到对应录制，请核对录制目录和时间。');
  if (matches.length !== 1) throw new Error('此时段有多个录制，请指定一个录制。');
  return {directory, id:matches[0]};
}
