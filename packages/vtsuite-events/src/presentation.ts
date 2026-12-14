import type { VTSuiteEvent } from './types.js';
const states: Record<string, string> = {
  ALARM: '告警',
  TELEMETRY_VALUE_CHANGED:'遥测值变化',TELEMETRY_STATE_CHANGED:'状态变化',PROMPT_STARTED:'提示开始',PROMPT_RECOVERED:'提示恢复',PROMPT_OCCURRED:'一次性提示',EVENT_STARTED:'条件记录开始',EVENT_ENDED:'条件记录结束',RULE_COMPLETED:'规则完成',VIOLATION_LOGGED:'异常记录',VIOLATION_ENDED:'异常恢复',SESSION_COMPLETED:'监视完成',ALARM_OCCURRED:'一次性告警',SESSION_STARTED:'监视开始',SESSION_PAUSED:'监视暂停',SESSION_RESUMED:'监视继续',SESSION_STOPPED:'监视停止',ALARM_STARTED:'告警触发',ALARM_RECOVERED:'告警恢复',ALARM_ACKNOWLEDGED:'告警已确认',RULE_PASSED:'判读通过',RULE_FAILED:'判读失败',VALUE_CHANGED:'值变化',COUNTER_INCREASED:'计数增加',JUDGEMENT_CYCLE_STARTED:'判读区间开始',JUDGEMENT_CYCLE_ENDED:'判读区间结束',

  PENDING_AUTH: '等待人工审核', AUTH_CONFIRMED: '人工审核已确认', AUTH_REJECTED: '人工拒绝发送',
  CANCELLED: '已取消，尚未发送', LOCAL_SENDING: '本机发送中', LOCAL_UDP_WRITTEN: '本机 UDP 已写入，设备执行结果未知',
  LOCAL_SEND_FAILED: '本机发送失败', STATE_UNCERTAIN: '发送状态待确认，不会自动重发', OK: '正常', RECOVERED: '服务已恢复',
};
export const eventStatus = (status: string) => states[status] ?? status;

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

export function presentEvent(event: VTSuiteEvent) {
  const details = event.details ?? {};
  if(event.type.startsWith('tm.verdict.')) {
    const evidence=details.evidence as Record<string,unknown>|undefined;
    return {name:String(details.rule_name||event.summary),time:new Date(String(details.occurred_at_utc||event.timestampUtc)).toLocaleString(),status:eventStatus(event.status),target:String(details.profile_id??'—'),parameters:Object.entries(evidence??{}),commandHex:'',wireHex:'',wireLabel:'',reason:String(evidence?.reason??'')};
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
    name: String(details.commandName || details.commandId || event.summary),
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

// The archive includes preparation, authorization and write events. Present
// just the newest phase of each request, not three apparent sends.
export function latestSendEvents(events: VTSuiteEvent[]) {
  const seen = new Set<string>(), rows: VTSuiteEvent[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.requestId && seen.has(event.requestId)) continue;
    if (event.requestId) seen.add(event.requestId);
    rows.push(event);
  }
  return rows;
}

const sendTime = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
});
export function sendEventRow(event: VTSuiteEvent) {
  const d = event.details ?? {};
  const target = (d.target ?? event.target ?? {}) as Record<string, unknown>;
  const fallback = d.targetType === 'standard' ? '标准' : d.targetType === 'dynamics' ? '动力学' : '—';
  const time = new Date(d.sentAtNs && /^\d{16,19}$/.test(String(d.sentAtNs))
    ? Number(String(d.sentAtNs).slice(0, -6)) : event.timestampUtc);
  const written = event.status === 'LOCAL_UDP_WRITTEN';
  return {
    time: Number.isFinite(time.getTime()) ? sendTime.format(time) : '—',
    code: String(d.commandId || '—'), name: String(d.commandName || (d.commandId ? '—' : event.summary)),
    endpoint: String(target.interfaceName || fallback),
    address: target.host && target.port ? target.host + ':' + target.port : '',
    hex: String(d.commandHexPreview || d.commandHex || '—') + (d.commandHexTruncated ? ' …' : ''),
    status: written ? '本机已写入' : eventStatus(event.status),
    reason: String(d.error || eventStatus(event.status)),
  };
}
