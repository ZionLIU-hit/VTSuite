import type { VTSuiteEvent } from './types.js';
const states: Record<string, string> = {
  PENDING_AUTH: '等待人工审核', AUTH_CONFIRMED: '人工审核已确认', AUTH_REJECTED: '人工拒绝发送',
  CANCELLED: '已取消，尚未发送', LOCAL_SENDING: '本机发送中', LOCAL_UDP_WRITTEN: '本机 UDP 已写入，设备执行结果未知',
  LOCAL_SEND_FAILED: '本机发送失败', STATE_UNCERTAIN: '发送状态待确认，不会自动重发', OK: '正常', RECOVERED: '服务已恢复',
};
export const eventStatus = (status: string) => states[status] ?? status;
export function presentEvent(event: VTSuiteEvent) {
  const details = event.details ?? {};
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
