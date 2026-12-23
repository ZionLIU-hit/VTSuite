import { controlHex, controlHexKeys, validControlDefaults } from '../../vtsuite-library/src/catalog/control-envelope.js';
import { importSplitFile, type SplitCatalog, type SplitEndpoint, type EnvelopeProfile } from '../../vtsuite-library/src/catalog/split-settings.js';
import type { CommunicationSettingsCall } from './communication-settings.js';
import type { UiResult } from './remote.js';

// The target determines the persisted mode for both manual entry and XML import.
export function modeForTarget(host: string): SplitEndpoint['mode'] {
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return 'simulation';
  const octets = host.split('.');
  return octets.length === 4 && octets[0] === '127' &&
    octets.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) ? 'simulation' : 'real';
}

// randomUUID is unavailable on non-secure LAN origins.
export function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return [...bytes].map((b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0')).join('');
}

export function createEndpoint(id: string): SplitEndpoint {
  return { id, name: '', host: '', port: 0, enabled: false, mode: 'simulation' };
}

export type ImportPreview = SplitCatalog & { messages: string[] };

// Read only the original station's unicast command nodes, not its other buses.
function readStationXml(text: string) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.documentElement.tagName !== 'TestNodes') throw Error('请选择主控 TestNodeConfig.xml 或接口 JSON 文件。');
  const endpoints: SplitEndpoint[] = [];
  for (const node of Array.from(doc.documentElement.children)) {
    const controlNode = node.getAttribute('id');
    if (node.tagName !== 'TestNode' || !controlNode || !['VXWORK','VXWORKB','VXWORKBB','VXWORKC'].includes(controlNode)) continue;
    const config = node.querySelector('CommunicationMode[name="UDP"] > ConfigList');
    const interfaceName = node.getAttribute('name')?.trim();
    const host = config?.querySelector('Config[name="ip"]')?.getAttribute('value')?.trim();
    const port = Number(config?.querySelector('Config[name="port"]')?.getAttribute('value'));
    if (!interfaceName || !host || !Number.isInteger(port) || port < 1 || port > 65535)
      throw Error('主控终端 ' + controlNode + ' 的名称、UDP 地址或端口无效。');
    endpoints.push({ id: newId(), name: interfaceName, host, port, enabled: true, mode: modeForTarget(host) });
  }
  if (!endpoints.length) throw Error('没有可导入的主控接口。');
  return JSON.stringify({ schemaVersion: 3, endpoints, envelopes: [] });
}

export function planCatalogImport(text: string, current: SplitCatalog): ImportPreview {
  const { catalog, messages } = importSplitFile(text.trimStart().startsWith('<') ? readStationXml(text) : text, current);
  // Existing rows are never replaced as a side effect of importing a file.
  return {
    endpoints: catalog.endpoints.filter(item => !current.endpoints.some(e => e.id === item.id)),
    envelopes: catalog.envelopes.filter(item => !current.envelopes.some(e => e.id === item.id)),
    messages,
  };
}

export function applySelection(current: SplitCatalog, plan: ImportPreview, selected: Set<string>): SplitCatalog {
  return {
    endpoints: [...current.endpoints, ...plan.endpoints.filter(e => selected.has('endpoints' + e.id))],
    envelopes: [...current.envelopes, ...plan.envelopes.filter(e => selected.has('envelopes' + e.id))],
  };
}

export function formatEnvelope(profile: EnvelopeProfile) {
  if (!profile.name.trim()) throw Error('请输入封装名称。');
  const { endpointIds: _legacyScope, ...layout } = profile;
  const next = { ...layout, name: profile.name.trim() };
  if (next.standardEnvelope === 'sunwise_control') {
    if (next.controlDefaults && !validControlDefaults(next.controlDefaults))
      throw Error('请核对「' + next.name + '」的功能号、接口号（0–65535）和部件号（0–255）。');
    for (const key of controlHexKeys) {
      if (!(key in next)) continue;
      const value = controlHex(next[key], key);
      if (value) next[key] = value;
      else delete next[key];
    }
  }
  return next;
}

function checkedDraft(catalog: SplitCatalog): SplitCatalog {
  const envelopes = catalog.envelopes.map(formatEnvelope);
  const endpoints = catalog.endpoints.map(item => {
    if (!item.name.trim()) throw Error('请输入接口名称。');
    if (!item.host || !Number.isInteger(item.port) || item.port < 1 || item.port > 65535)
      throw Error('请核对「' + item.name + '」的目标 IP 和 UDP 端口（1–65535）。');
    const { id, name, host, port, enabled, mode } = item;
    return { id, name: name.trim(), host, port, enabled, mode };
  });
  return { endpoints, envelopes };
}

type ReviewedCatalog = { modelId: string; expectedRevision: string; catalog: SplitCatalog; approvals: string[] };
export async function reviewCatalog(call: CommunicationSettingsCall, modelId: string,
    catalog: SplitCatalog, expectedRevision: string): Promise<ReviewedCatalog> {
  const args = { modelId, catalog: checkedDraft(catalog), expectedRevision };
  const review = await call('communication.reviewSplit', args);
  if (review.status !== 'OK' || !Array.isArray(review.approvals) ||
      !review.approvals.every(item => typeof item === 'string' && item.length))
    throw Error(review.message || '接口与封装审核未通过，请重新核对。');
  return { ...args, approvals: review.approvals };
}

export function saveCatalog(call: CommunicationSettingsCall, checked: ReviewedCatalog): Promise<UiResult> {
  return call('communication.saveSplit', checked);
}
