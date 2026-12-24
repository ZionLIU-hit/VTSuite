import type { VTSuiteEvent } from './types.js';

type Row = Record<string, unknown>;
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const rows = (v: unknown) => Array.isArray(v) ? v.map(row) : [];
function text(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

const reasons: Record<string, string> = {
  NOT_RECEIVED: '未收到遥测', STALE: '遥测已过期', INVALID_QUALITY: '遥测无效', RAW_UNAVAILABLE: '原码不可用',
  BEFORE_WATERLINE: '尚无新样本', BASELINE_MISSING: '缺少基线', WAITING_FOR_COUNTER_SAMPLE: '等待新计数样本',
  WAITING_STABILITY: '等待连续满足', EXPECTATION_TIMEOUT: '结果判读超时', POST_MONITOR_TIMEOUT: '结束条件等待超时',
  DISPATCH_TIMEOUT: '触发等待超时', STOPPED: '主动停止', ABORTED: '运行中止', TEST_STOPPED: '试验停止',
  END_CONDITION_REACHED: '结束条件满足', DURATION_ELAPSED: '持续时间结束', SESSION_END: '监视结束',
};

export function verdictDetails(event: VTSuiteEvent): Row | undefined {
  if (event.type.startsWith('tm.verdict.')) return event.details ?? {};
  if (event.type !== 'test.run.abnormal') return;
  // Older archives only contain the monitor event inside the abnormality.
  const d = event.details;
  if (d?.verdict_event_id) return;
  if (d?.code === 'PROCESS_MONITOR_ALARM') return rows(d.diagnostics)[0] ?? d;
  if (d?.code === 'EXPECTATION_TIMEOUT' || d?.code === 'POST_MONITOR_TIMEOUT' || d?.code === 'DISPATCH_TIMEOUT') return d;
}

export function verdictTime(d: Row): number | undefined {
  for (const v of [d.observed_at_utc, d.occurred_at_utc, d.timestampUtc]) {
    if (typeof v !== 'string') continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
}

export function telemetryBinding(c: Row) {
  const criterion = row(c.criterion);
  const sample = row(c.referenced_sample ?? c.sample ?? c.frame);
  const reference = c.telemetry_ref ?? criterion.telemetry_ref;
  const ref = row(reference);
  const identity = row(c.identity ?? sample.identity);
  const rawId = text(identity.telemetryId, c.telemetryId, c.telemetry_id, c.variableId,
    sample.telemetryId, sample.telemetry_id, ref.telemetryId, ref.telemetry_id, reference, criterion.telemetry_id, c.reference);
  const qualified = /^([^/]+)\/([^/]*)\/(.+)$/;
  const route = qualified.exec(rawId) ?? qualified.exec(text(c.reference)) ?? qualified.exec(text(reference));
  const id = rawId.replace(qualified, '$3');
  const name = text(c.telemetryName, c.telemetry_name, criterion.telemetry_name, sample.telemetryName,
    sample.telemetry_name, ref.name, c.name, id);
  const sourceId = text(identity.sourceId, c.sourceId, c.source_id, sample.sourceId, sample.source_id,
    ref.sourceId, ref.source_id, criterion.source_id, route?.[1]);
  const packetId = text(identity.packetId, c.packetId, c.packet_id, sample.packetId, sample.packet_id,
    ref.packetId, ref.packet_id, criterion.packet_id, route?.[2]);
  return {id, name, sourceId, packetId};
}

function reading(c: Row, step: boolean) {
  const criterion = row(c.criterion);
  const sample = row(c.referenced_sample ?? c.sample ?? c.frame);
  const {id, name} = telemetryBinding(c);
  const op = c.op ?? criterion.op;
  const delta = op === 'counter_increment' || op === 'counter_delta';
  const raw = (c.value_source ?? criterion.value_source) === 'RAW';
  const reason = text(c.reason);
  // A false comparison is a valid measurement, including zero.
  const invalid = reason && reason !== 'READY' && reason !== 'CONDITION_UNMET' ? reasons[reason] || text(c.reason_text, '无法判定')
    : c.has_valid_sample === false ? '无有效样本' : '';
  // A monitor's value is the target. Only step diagnostics put a reading there.
  const current = text(c.actualDisplay, c.actual_display, c.actual_value, c.current_value, c.actual,
    step && raw ? sample.raw ?? c.raw : step ? sample.value ?? c.value : undefined);
  const previous = text(c.previous_display, c.previous_value);
  const change = previous ? previous + ' → ' + (current || '—') : '';
  const unit = delta || raw ? '' : text(c.unit, row(c.telemetry_definition_snapshot).unit);
  const measured = delta ? text(c.delta, c.actualDisplay, c.actual_display, c.actual_value) : current;
  const suffix = unit && !measured.endsWith(unit) ? ' ' + unit : '';
  const value = invalid || change || (measured ? measured + suffix : '—');
  const label = (delta ? 'Δ' : '') + (name || '计算值') + (raw && !delta ? '（原码）' : '');
  return { name, id, label, value, evidence:c, issue: c.criterionState === 'FALSE' || c.child_truth === 'FALSE' || !!invalid };
}

// Some older change events stored the binding only on the matching criterion.
// Never infer a channel from the position of a criterion in the rule.
function changeEvidence(e: Row, criteria: Row[]) {
  const current = telemetryBinding(e);
  if (!criteria.length || (current.id && current.sourceId && current.packetId)) return e;
  const matches = criteria.filter(c => {
    const other = telemetryBinding(c);
    if (!other.id || (current.id && current.id !== other.id) ||
        (current.sourceId && current.sourceId !== other.sourceId) || (current.packetId && current.packetId !== other.packetId)) return false;
    if (e.criterion_id) return c.criterion_id === e.criterion_id;
    return !!current.id || (!!current.name && current.name === other.name);
  });
  if (matches.length !== 1) return e;
  const {id, sourceId, packetId} = telemetryBinding(matches[0]);
  return {...e, telemetryId:id, sourceId, packetId};
}

export function verdictView(event: VTSuiteEvent, details = verdictDetails(event)) {
  if (!details) return;
  const d = details, e = row(d.evidence ?? d);
  const kind = text(d.kind, event.status);
  const step = d.test_monitor_scope === 'STEP' || kind.startsWith('STEP_') || d.code === 'EXPECTATION_TIMEOUT';
  const end = kind === 'END_TRIGGERED' || e.reason === 'POST_MONITOR_TIMEOUT' || d.code === 'POST_MONITOR_TIMEOUT';
  const source = end ? '结束条件' : d.code === 'DISPATCH_TIMEOUT' ? '触发条件' : step ? '步骤判读' : d.test_monitor_scope === 'PHASE' ? '阶段判读'
    : d.test_monitor_scope === 'GLOBAL' || event.source === 'testing' ? '过程判读' : '独立判读';
  const summary = event.summary?.endsWith(' · ' + kind) ? '' : event.summary;
  const name = text(d.rule_name, d.step_name, d.profile_name, d.message, summary, source);
  const code = text(d.rule_id, e.rule_id, step ? event.stepId : undefined, d.profile_id, '—');
  const cycle = Number(d.cycle_index ?? e.cycle_index);
  const reason = text(e.indeterminate_reason_text, e.reason_text, e.reason, d.code);
  const message = reasons[reason] || text(d.message, reason, summary === name ? '' : summary);
  const change = e.previous_value != null || e.previous_display != null;
  const criteria = rows(e.criteria ?? e.predicates ?? d.diagnostics);
  const boundary = kind === 'JUDGEMENT_CYCLE_STARTED' ? rows(e.start_criteria) :
    kind === 'JUDGEMENT_CYCLE_ENDED' ? rows(e.end_criteria) : [];
  const direct = change || e.actual_display != null || e.actual_value != null || e.current_value != null ||
    !!text(e.telemetry_id, e.telemetryId, e.variableId) || e.identity != null || e.telemetry_ref != null;
  const data = (direct ? [changeEvidence(e, criteria)] : [...boundary, ...criteria])
    .map(c => reading(c, step || end || d.code === 'DISPATCH_TIMEOUT'));
  const readings = data.filter(item => item.name || item.value !== '—' || item.evidence.calculation);
  const parameters: [string, string][] = readings.map(r => [
    r.label + (r.id && r.id !== r.name ? ' · ' + r.id : ''), r.value,
  ]);
  if (change && e.delta != null) parameters.push(['增量', text(e.delta)]);
  const primary = readings.find(r => r.issue);
  const ordered = primary && !boundary.length ? [primary, ...readings.filter(r => r !== primary)] : readings;
  const measurement = ordered.map(r => r.label + '=' + r.value).join('，');
  const delay = end && Number(e.afterConditionDelayMs) > 0 ? Number(e.afterConditionDelayMs) / 1000 + ' 秒后结束' : '';
  const content = [cycle > 0 ? '第 ' + cycle + ' 次' : '', measurement || message, delay].filter(Boolean).join(' · ') || '—';
  return { source, name, code, kind, content, parameters, readings, reason: message,
    confirmed: text(d.confirmed_at_utc),
    run: text(d.specificationName, d.specification_name, event.source === 'testing' ? '' : d.profile_name, event.runId) };
}
