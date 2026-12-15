import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';

export interface VtcInterfacePreview {
  platform: 'SOFT' | 'HARD' | '共用';
  id: string;
  host: string;
  port: number;
  format: 'raw' | 'eb65' | 'zlq_eb90' | 'sunwise_dynamics' | 'sunwise_control';
  prefix?: string;
  encoding?: 'ascii' | 'hex';
}

// Keep VTC's API credentials, paths, and all other unrelated settings on the host.
export function previewVtcInterfaces(text: string): VtcInterfacePreview[] {
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  const rows: VtcInterfacePreview[] = [];
  function add(row: VtcInterfacePreview) {
    if (typeof row.host !== 'string' || (row.host !== '' && !isIP(row.host)) || !Number.isInteger(row.port)
      || row.port < 0 || row.port > 65535) throw Error('接口地址或端口无效');
    rows.push(row);
  }
  for (const platform of ['SOFT', 'HARD'] as const) {
    const v = data[platform.toLowerCase()];
    for (const flag of [v.wrap_standard, v.wrap_dynamics])
      if (flag !== undefined && typeof flag !== 'boolean') throw Error('封装设置无效');
    const standard: VtcInterfacePreview = { platform, id: 'standard', host: v.standard_host,
      port: v.standard_port, format: v.wrap_standard ? 'eb65' : 'raw' };
    if (v.wrap_standard) {
      const encoding = v.standard_prefix_encoding ?? 'hex', prefix = v.standard_prefix ?? 'EB65EB65';
      if (!['hex', 'ascii'].includes(encoding) || typeof prefix !== 'string' || prefix.length > 256
        || !(encoding === 'hex' ? /^[0-9a-fA-F ]+$/ : /^[ -~]+$/).test(prefix)) throw Error('前缀无效');
      standard.prefix = prefix;
      standard.encoding = encoding;
    }
    add(standard);
    add({ platform, id: 'dynamics', host: v.dynamics_host, port: v.dynamics_port,
      format: v.wrap_dynamics ? 'sunwise_dynamics' : 'raw' });
  }
  const main = data.main_control;
  if (main.wrap_eb90 !== undefined && typeof main.wrap_eb90 !== 'boolean') throw Error('主控封装无效');
  add({ platform: '共用', id: 'main_control', host: main.host, port: main.port, format: main.wrap_eb90 === false ? 'raw' : 'zlq_eb90' });
  for (const id of ['VXWORKBB', 'VXWORK', 'VXWORKB', 'VXWORKC']) {
    const node = data.legacy_main_control_endpoints?.[id];
    if (node) add({ platform: '共用', id, host: node.host, port: node.port, format: 'sunwise_control' });
  }
  return rows;
}

export async function readVtcPreview(selected: string) {
  if (!selected) return { status: 'OK' };
  if (path.basename(selected).toLowerCase() !== 'app_config.json')
    return { status: 'INVALID_ARGUMENT', message: '请选择 VTC 的 app_config.json。' };
  try {
    const file = await open(selected, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 1024 * 1024) throw Error();
      const raw = await file.readFile('utf8');
      return { status: 'OK', endpoints: previewVtcInterfaces(raw) };
    } finally { await file.close(); }
  } catch {
    // JSON parse errors can quote fragments of the original file.
    return { status: 'INVALID_ARGUMENT', message: '无法读取 VTC 配置，请检查 SOFT、HARD、主控接口和端口。' };
  }
}
