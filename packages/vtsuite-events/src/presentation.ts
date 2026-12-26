import { displayCommandCode } from '../../vtsuite-core/src/telecommand/bin-identity.js';
import type { VTSuiteEvent } from './types.js';
import { verdictDetails, verdictTime, verdictView } from './verdict.js';
export const uncertainSendMessage = '发令状态待核实，请核对发令记录。不会自动重发。';
const states: Record<string, string> = {
  ALARM: '告警',
  STEP_PASSED: '步骤通过', STEP_FAILED: '步骤失败', STEP_INCOMPLETE: '步骤未完成', END_TRIGGERED: '结束条件触发',
  VIOLATION_STARTED: '异常开始', ASSERTION_TRANSITION: '判据状态变化', CONFIRMATION_TRANSITION: '确认状态变化',
  STATE_CHANGED: '状态变化', TELEMETRY_UPDATE_REMINDER_STARTED: '遥测未更新',
  TELEMETRY_UPDATE_REMINDER_RECOVERED: '遥测更新恢复', TELEMETRY_UPDATE_REMINDER_ENDED: '更新提醒结束',
  TELEMETRY_VALUE_CHANGED:'遥测值变化',TELEMETRY_STATE_CHANGED:'状态变化',PROMPT_STARTED:'提示开始',PROMPT_RECOVERED:'提示恢复',PROMPT_OCCURRED:'一次性提示',EVENT_STARTED:'条件记录开始',EVENT_ENDED:'条件记录结束',RULE_COMPLETED:'规则完成',VIOLATION_LOGGED:'异常记录',VIOLATION_ENDED:'异常恢复',SESSION_COMPLETED:'监视完成',ALARM_OCCURRED:'一次性告警',SESSION_STARTED:'监视开始',SESSION_PAUSED:'监视暂停',SESSION_RESUMED:'监视继续',SESSION_STOPPED:'监视停止',ALARM_STARTED:'告警触发',ALARM_RECOVERED:'告警恢复',ALARM_ACKNOWLEDGED:'告警已确认',RULE_PASSED:'判读通过',RULE_FAILED:'判读失败',VALUE_CHANGED:'值变化',COUNTER_INCREASED:'计数增加',JUDGEMENT_CYCLE_STARTED:'判读区间开始',JUDGEMENT_CYCLE_ENDED:'判读区间结束',

  PENDING_AUTH: '等待人工审核', AUTH_CONFIRMED: '人工审核已确认', AUTH_REJECTED: '人工拒绝发送',
  CANCELLED: '已取消，尚未发送', LOCAL_SENDING: '本机发送中', LOCAL_UDP_WRITTEN: '本机 UDP 已写入，设备执行结果未知',
  LOCAL_SEND_FAILED: '本机发送失败', STATE_UNCERTAIN: '发送状态待确认，不会自动重发', OK: '正常', RECOVERED: '服务已恢复',
};
export function eventStatus(status: string, details?: Record<string, unknown>) {
  const evidence = details?.evidence as Record<string, unknown> | undefined;
  if (evidence?.mode === 'PLOT_ONLY' || evidence?.requirement === 'PLOT_ONLY') {
    if (status === 'JUDGEMENT_CYCLE_STARTED') return '开始绘图';
    if (status === 'JUDGEMENT_CYCLE_ENDED') return '结束绘图';
  }
  if (status === 'STEP_FAILED' && evidence?.reason === 'POST_MONITOR_TIMEOUT') return '结束等待超时';
  if (status === 'JUDGEMENT_CYCLE_ENDED') {
    const outcomes: Record<string,string> = { PASS: '区间结束 · 通过', FAIL: '区间结束 · 失败', RECORDED: '记录完成', ABNORMAL_ACTIVE: '结束时异常', STOPPED: '主动停止' };
    return outcomes[String(evidence?.result)] || states[status];
  }
  if (status === 'CONFIRMATION_TRANSITION') {
    const phases: Record<string,string> = { ABNORMAL_STARTED: '异常确认中', ABNORMAL_CANCELLED: '异常确认取消', ABNORMAL_INTERRUPTED: '异常确认中断',
      RECOVERY_STARTED: '恢复确认中', RECOVERY_CANCELLED: '恢复确认取消', RECOVERY_INTERRUPTED: '恢复确认中断' };
    return phases[String(evidence?.confirmation_phase)] || states[status];
  }
  return states[status] ?? status;
}

export interface EventTimestampDisplay { date: string; time: string; tooltip: string; timeZone: string }

export function formatEventTimestamp(timestampUtc: string, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): EventTimestampDisplay | null {
  const timestamp = new Date(timestampUtc);
  if (!Number.isFinite(timestamp.getTime())) return null;
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(timestamp);
  const date = `${dateParts.find(part => part.type === 'year')?.value}-${dateParts.find(part => part.type === 'month')?.value}-${dateParts.find(part => part.type === 'day')?.value}`;
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(timestamp);
  const zone = new Intl.DateTimeFormat('zh-CN', { timeZone, timeZoneName: 'short' }).formatToParts(timestamp)
    .find(part => part.type === 'timeZoneName')?.value;
  return { date, time, timeZone, tooltip: `${timestamp.toISOString()} · ${timeZone} (${zone ?? timeZone})` };
}

function eventCommandCode(details: Record<string, unknown>) {
  const code = typeof details.commandId === 'string' ? details.commandId.trim() : '';
  return displayCommandCode(code, details.vtcNode || details.vtcControl);
}

export function presentEvent(event: VTSuiteEvent) {
  const details = event.details ?? {};
  const verdict = verdictView(event);
  if (verdict) {
    return { name: verdict.name, time: new Date(eventTimeMs(event)).toLocaleString(),
      status: eventStatus(verdict.kind, verdictDetails(event)), target: verdict.source,
      parameters: verdict.parameters, commandHex:'', wireHex:'', wireLabel:'', reason: verdict.reason };
  }
  const target = details.target ?? event.target;
  const endpoint = target && typeof target === 'object' ? target as Record<string, unknown> : undefined;
  const rawParameters = details.parameters && typeof details.parameters === 'object' ? details.parameters as Record<string, unknown> : {};
  const cells = rawParameters.__vtc_memory_cells;
  // Memory cells override template placeholders during Core encoding. Display
  // those actual cells, while the complete encoder input stays in technical details.
  const parameters: [string, unknown][] = Array.isArray(cells)
    ? [['数据单元数', cells.length], ...cells.map((cell, index): [string, unknown] => [`数据单元 ${index + 1}`, { 地址: cell.address, 数据: cell.data }])]
    : Object.entries(rawParameters);
  return {
    name: String(details.commandName || eventCommandCode(details) || event.summary),
    time: new Date(event.timestampUtc).toLocaleString(), status: eventStatus(event.status),
    target: endpoint ? `${endpoint.host ?? ''}:${endpoint.port ?? ''}${endpoint.mode === 'simulation' ? '（仿真）' : endpoint.mode === 'real' ? '（真实接口）' : ''}` : String(target ?? '—'),
    parameters, commandHex: typeof details.commandHex === 'string' ? details.commandHex : '',
    wireHex: typeof details.hex === 'string' ? details.hex : '',
    reason: String(details.error || details.reason || (event.severity !== 'info' ? event.summary : '')),
    wireLabel: event.status === 'LOCAL_UDP_WRITTEN' ? '实际发送 HEX' : '待发送报文 HEX（未证明已发送）',
  };
}
export function businessValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.map(businessValue).join('、');
  if (typeof value === 'object') return Object.entries(value as Record<string, unknown>).map(([key, v]) => `${key}：${businessValue(v)}`).join('；');
  return String(value);
}

export function mergeEventPage(current: VTSuiteEvent[], page: VTSuiteEvent[], boundary: number) {
  if (!page.length && (!current.length || current[0].seq > boundary)) return current;
  const rows = new Map<string, VTSuiteEvent>();
  for (const event of [...current, ...page]) {
    if (event.seq > boundary) rows.set(event.eventId, event);
  }
  return [...rows.values()].sort((a, b) => a.seq - b.seq);
}

export function isSend(event: VTSuiteEvent) {
  return event.type.startsWith('tc.send.');
}

// The event type identifies its origin. A failed send stays a send even
// when also returned by the runtime's cross-category alert filter.
export function eventKind({ type, details }: Pick<VTSuiteEvent, 'type' | 'details'>) {
  if (type.startsWith('tc.send.')) return 'send';
  if (type.startsWith('tm.verdict.alarm') || type === 'tm.source.startFailed'
      || type === 'tm.source.interrupted' || type === 'tm.recording.failed') return 'alert';
  if (type.startsWith('tm.verdict.')) return details?.event_class === 'ALARM' ? 'alert' : 'verdict';
  if (type === 'test.run.abnormal' && details?.code === 'PROCESS_MONITOR_ALARM') return 'alert';
  if (type.startsWith('test.run.')) return 'test';
  if (type === 'report.exported') return 'report';
  return 'diagnostic';
}

// Group only send phases. Other events (especially alarms) may carry the same
// correlation id. Retain the original ordered phases for inspection and export.
export function eventGroups(events: VTSuiteEvent[]) {
  const groups = new Map<string, VTSuiteEvent[]>();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const id = event.requestId || event.details?.requestId;
    const key = isSend(event) && id ? JSON.stringify([event.modelId, id]) : event.eventId;
    const phases = groups.get(key);
    if (phases) phases.push(event);
    else groups.set(key, [event]);
  }
  return [...groups.values()].map(phases => {
    const latest = phases[0];
    if (phases.length === 1) return { latest, phases };
    // Recovery records may carry only the request id. Recover identity from
    // that request's own archive, never its status, timestamps or wire result.
    const details = { ...latest.details };
    for (const key of ['commandId', 'commandName', 'target', 'targetType', 'commandHexPreview', 'commandHexTruncated', 'bNumber', 'semantics', 'vtcNode', 'vtcControl']) {
      if (details[key] == null) details[key] = phases.find(item => item.details?.[key] != null)?.details?.[key];
    }
    return { latest: { ...latest, details }, phases };
  });
}

export function latestSendEvents(events: VTSuiteEvent[]) {
  return eventGroups(events).map(group => group.latest).filter(isSend);
}

const localDate = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const localTime = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
});
export function eventTimeMs(event: VTSuiteEvent) {
  const ns = String(event.details?.sentAtNs ?? '');
  if (isSend(event) && /^\d{16,19}$/.test(ns)) return Number(ns.slice(0, -6));
  const verdict = verdictDetails(event);
  return (verdict && verdictTime(verdict)) ?? Date.parse(event.timestampUtc);
}
export function rowTimestamp(event: VTSuiteEvent) {
  const timestamp = new Date(eventTimeMs(event));
  return Number.isFinite(timestamp.getTime())
    ? { date: localDate.format(timestamp), time: localTime.format(timestamp), utc: timestamp.toISOString() }
    : { date: '时间无效', time: '—', utc: undefined };
}

export function bCommandContent(d: Record<string, unknown>, source: string) {
  if (d.semantics === 'full_datagram' || typeof d.bNumber !== 'string' || !/^\d+$/.test(d.bNumber)) return '';
  const hex = source.replace(/\s/g, '').toUpperCase();
  return /^001101(?:[A-F0-9]{2})+$/.test(hex) ? hex.slice(6) : '';
}

export function sendEventRow(event: VTSuiteEvent) {
  const d = event.details ?? {};
  const target = (d.target ?? event.target ?? {}) as Record<string, unknown>;
  const type = d.targetType ?? target.targetType;
  const fallback = type === 'standard' ? '标准' : type === 'dynamics' ? '动力学' : '—';
  const preview = String(d.commandHexPreview || d.commandHex || '—');
  const raw = bCommandContent(d, preview);
  const written = event.status === 'LOCAL_UDP_WRITTEN';
  return {
    ...rowTimestamp(event),
    code: eventCommandCode(d) || '—', name: String(d.commandName || (d.commandId ? '—' : event.summary)),
    endpoint: String(target.interfaceName || fallback),
    address: target.host && target.port ? target.host + ':' + target.port : '',
    layer: raw ? '原码' : d.semantics === 'full_datagram' ? '报文' : '源包',
    hex: (raw ? raw.match(/../g)!.join(' ') : preview) + (d.commandHexTruncated ? ' …' : ''),
    status: written ? '本机已写入' : eventStatus(event.status),
    reason: String(d.error || d.reason || eventStatus(event.status)),
  };
}
