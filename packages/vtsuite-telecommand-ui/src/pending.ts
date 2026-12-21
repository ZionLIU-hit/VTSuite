import { envelopeLabel } from './route-pairs.js';
import { controlRouteLabel } from '../../vtsuite-library-ui/src/control-labels.js';
import type { TcResult } from './remote.js';
import type { VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';

export type TestBridge = NonNullable<VTSuiteWorkbench['testing']>;
type Source = { kind: 'bin'; resourceId: string } |
  { kind: 'command'; protocolResourceId: string; protocolVersion: string; commandId: string; parameters: Record<string, unknown> };
export interface PendingRoute {
  legacyTarget?: 'standard' | 'dynamics';
  pickerEndpointId?: string; pickerEndpointName?: string;
  endpointId?: string; endpointName?: string; envelopeId?: string; envelopeName?: string; isEndpointDefault?: boolean;
  controlDefaults?: { function_id: number; interface_id: number; unit_id: number; split_994?: boolean };
  controlSplit994?: boolean; controlPrefixHex?: string; controlSuffixHex?: string;
  standardPrefix?: string; standardPrefixEncoding?: string;
  controlNode?: string; standardEnvelope?: string; wrapStandard?: boolean;
  completeDatagramOnly?: boolean; deleted?: boolean;
  interfaceId?: string; interfaceName?: string; revision: string; mode?: string;
  targetType: 'standard' | 'dynamics'; enabled: boolean; host: string; port: number;
}
export type ScenePart = import('./scene-store.js').ScenePart;
export interface PendingItem {
  needsInterface?: boolean;
  // Saved preference, distinct from the currently verified transport binding.
  defaultInterfaceId?: string;
  controlNode?: string; controlSignature?: string; selectedRouteKey?: string;
  sceneFrame?: { number: number; total: number };
  interfaceId?: string; interfaceName?: string; interfaceRevision?: string;
  specialSnapshot?: import('./controller.js').SpecialSnapshot;
  key: string; model: string; name: string; code: string; target: 'standard' | 'dynamics';
  semantics: 'command_payload' | 'full_datagram'; hash: string; size: number; source: Source;
  requestId?: string; result?: string;
}
const controlNodes = new Set(['VXWORK', 'VXWORKB', 'VXWORKBB', 'VXWORKC']);

const within = (value: number, max: number) => Number.isInteger(value) && value >= 0 && value <= max;

// An ordinary BIN may have the same bytes as a node command. Only a verified
// catalog binding identifies the latter, never its label, hash alone or path.
function bindingSignature(meta: Record<string, any>, id: string, hash: string) {
  const c = meta.vtcControl;
  if (meta.payloadSemantics !== 'command_payload' ||
      !controlNodes.has(meta.vtcNode) || c?.node !== meta.vtcNode ||
      typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash) || typeof id !== 'string' || !id.trim() ||
      !within(c.function_id, 65535) || !within(c.interface_id, 65535) || !within(c.unit_id, 255) ||
      (c.split_994 !== undefined && typeof c.split_994 !== 'boolean')) return;
  return JSON.stringify([id, c.node, c.function_id, c.interface_id, c.unit_id, !!c.split_994]);
}

function validControl(c: any) {
  return !!c && within(c.function_id, 65535) && within(c.interface_id, 65535) && within(c.unit_id, 255);
}

export function controlSignature(meta: Record<string, any>) {
  if (!('vtcNode' in meta)) {
    const c = meta.vtcControl;
    if (!validControl(c) || 'vtcControlOverride' in meta || 'node' in c || 'split_994' in c ||
        meta.payloadSemantics !== 'command_payload' ||
        !/^[a-f0-9]{64}$/i.test(meta.catalogHash)) return;
    return JSON.stringify(['command', meta.sourceCommandId ?? '', c.function_id, c.interface_id, c.unit_id]);
  }
  const binding = bindingSignature(meta, meta.sourceCommandId, meta.catalogHash);
  if (!binding || !('vtcControlOverride' in meta)) return binding;
  const c = meta.vtcControlOverride;
  if (!validControl(c)) return;
  return JSON.stringify([binding, c.function_id, c.interface_id, c.unit_id]);
}
export function previewControlSignature(preview: TcResult) {
  return bindingSignature({ payloadSemantics: 'command_payload', ...preview }, preview.commandId, preview.payloadHash);
}
export function isFileInjection(route: PendingRoute) {
  if (!route.wrapStandard) return false;
  if (route.standardEnvelope === 'zlq_eb90') return true;
  const d = route.controlDefaults;
  return route.standardEnvelope === 'sunwise_control' && d?.function_id === 5459 && d.interface_id === 32 &&
    d.unit_id === 0 && (route.controlSplit994 ?? d.split_994) === false &&
    route.controlPrefixHex === '001104' && !route.controlSuffixHex;
}
export function acceptsContent(route: PendingRoute, semantics: unknown, node?: string, hasControl = false) {
  if (route.deleted || (node && !controlNodes.has(node))) return false;
  if (node && route.wrapStandard && (route.standardEnvelope === 'zlq_eb90' || route.standardEnvelope === 'dms_eb90')) return false;
  if (route.standardEnvelope === 'sunwise_control') {
    if (node && (route.controlPrefixHex || route.controlSuffixHex)) return false;
    const c = route.controlDefaults;
    const defaults = validControl(c) && (typeof route.controlSplit994 === 'boolean' || typeof c?.split_994 === 'boolean');
    return !!(node || defaults || hasControl) && !!route.interfaceId && (route.controlNode === undefined || controlNodes.has(route.controlNode)) &&
      route.wrapStandard === true &&
      !route.completeDatagramOnly && semantics === 'command_payload';
  }
  return !route.completeDatagramOnly || semantics === 'full_datagram';
}

export function routeOptions(routes: PendingRoute[]) {
  return routes.filter(route => !route.deleted && !!route.interfaceId);
}
export function routeLabel(route: PendingRoute, semantics: unknown) {
  if (route.endpointName && route.envelopeName) return (route.enabled ? '' : '停用 · ') +
    route.endpointName + ' · ' + envelopeLabel(route, String(semantics));
  const name = route.interfaceName || route.host + ':' + route.port;
  if (semantics !== 'full_datagram' && route.wrapStandard &&
      (route.standardEnvelope === 'sunwise_control' || route.standardEnvelope === 'zlq_eb90')) {
    const node = route.standardEnvelope === 'sunwise_control' && route.controlNode ? ' · ' + route.controlNode : '';
    return (route.enabled ? '' : '停用 · ') + controlRouteLabel(name, route) + node;
  }
  const format = semantics === 'full_datagram' || !route.wrapStandard ? '直发'
    : route.standardEnvelope === 'dms_eb90' ? 'DMS' : '标准封装';
  return (route.enabled ? '' : '停用 · ') + name + ' · ' + format;
}
export function routeKey(route: PendingRoute) {
  const d = route.controlDefaults;
  return JSON.stringify([route.targetType, route.interfaceId, route.revision, route.host, route.port, route.mode,
    route.standardEnvelope, !!route.wrapStandard, route.standardPrefix, route.standardPrefixEncoding,
    route.controlNode, d?.function_id, d?.interface_id, d?.unit_id, d?.split_994, ...(route.controlSplit994 === undefined ? [] : [route.controlSplit994]),
    ...(route.controlPrefixHex || route.controlSuffixHex ? [route.controlPrefixHex, route.controlSuffixHex] : [])]);
}

// The imported node recommends the initial route. An explicit operator choice
// always wins. No transport is implied by the legacy source target.
export function catalogRoute(options: PendingRoute[], choice?: string, node?: string) {
  if (choice) return options.find(r => r.interfaceId && !r.deleted && routeKey(r) === choice);
  if (node) {
    const matching = options.filter(r => r.enabled && r.controlNode === node && r.standardEnvelope === 'sunwise_control' &&
      acceptsContent(r, 'command_payload', node));
    const defaults = matching.filter(r => r.isEndpointDefault);
    return defaults.length === 1 ? defaults[0] : matching.length === 1 ? matching[0] : undefined;
  }
}
export function requiresRoute(row: PendingItem) {
  return !!row.needsInterface || !!(row.controlNode || row.controlSignature || row.defaultInterfaceId) && !row.interfaceRevision;
}
export function canSendPending(row: PendingItem) {
  return !row.result || ['LOCAL_UDP_WRITTEN', 'LOCAL_SEND_FAILED', 'CANCELLED', 'AUTH_REJECTED', 'EXPIRED'].includes(row.result);
}
export function removePending(items: PendingItem[], current: string, keys: string[]) {
  const selected = new Set(keys);
  const pending = items.filter(row => !selected.has(row.key));
  if (pending.some(row => row.key === current)) return { pending, currentPending: current };
  const index = items.findIndex(row => row.key === current);
  const next = items.find((row, i) => i > index && !selected.has(row.key));
  return { pending, currentPending: (next ?? pending.at(-1))?.key ?? '' };
}
export type QueueEdit = 'up' | 'down' | 'duplicate' | 'remove' | 'clear';
export function editPending(items: PendingItem[], key: string, action: QueueEdit | number) {
  const list = items.slice(), i = list.findIndex(row => row.key === key);
  if (action === 'clear') return { pending: [], currentPending: '' };
  if (i < 0) return { pending: items, currentPending: '' };
  const [row] = list.splice(i, 1);
  if (action === 'remove') return { pending: list, currentPending: (list[i] ?? list[i - 1])?.key ?? '' };
  if (action === 'duplicate') {
    const copy = { ...row, key: crypto.randomUUID(), requestId: undefined, result: undefined };
    list.splice(i, 0, row, copy);
    return { pending: list, currentPending: copy.key };
  }
  const destination = typeof action === 'number' ? action : i + (action === 'up' ? -1 : 1);
  list.splice(Math.max(0, Math.min(destination, list.length)), 0, row);
  return { pending: list, currentPending: key };
}
export function pendingBin(model: string, resourceId: string, result: TcResult): PendingItem {
  const { metadata: meta, file, payloadHash: hash } = result;
  if (result.resourceId !== resourceId || !hash || !meta || !file) throw Error('无法确认 BIN 来源。');
  const signature = controlSignature(meta);
  if (('vtcNode' in meta || 'vtcControl' in meta || 'vtcControlOverride' in meta) && !signature) throw Error('主控索引绑定无效，请重新加载指令库。');
  if (meta.catalogHash && meta.catalogHash !== hash) throw Error('文件内容与登记时不一致，请重新核对。');
  if (!['command_payload', 'full_datagram'].includes(meta.payloadSemantics)) throw Error('请先在指令设置中确认报文类型。');
  const target = meta.targetType ?? 'standard';
  if (!['standard', 'dynamics'].includes(target)) throw Error('指令来源记录无效，请重新加载指令库。');
  const frame = meta.sceneFrame;
  if (frame && (meta.payloadSemantics !== 'full_datagram' || meta.catalogHash !== hash ||
      !Number.isSafeInteger(frame.number) || !Number.isSafeInteger(frame.total) || frame.number < 1 || frame.number > frame.total))
    throw Error('场景帧的登记信息已变化，请重新生成。');
  return { key: crypto.randomUUID(), model, name: meta.commandName || file.name, code: meta.commandCode || meta.sourceCommandId || '',
    ...(signature && { controlNode: meta.vtcNode, controlSignature: signature }),
    ...(meta.defaultInterfaceId && {defaultInterfaceId: meta.defaultInterfaceId}),
    ...(frame && { sceneFrame: {number: frame.number, total: frame.total} }),
    target, semantics: meta.payloadSemantics, hash, size: file.size, source: { kind: 'bin', resourceId } };
}
// openBatch verifies the files and their bindings in the host. Consume its
// complete receipt in order, without 52 more verification round trips.
export function sceneItems(model: string, parts: readonly ScenePart[], target: PendingItem['target']): PendingItem[] {
  if (!model || !parts.length || !['standard', 'dynamics'].includes(target)) throw Error('场景为空或目标通道无效。');
  const seen = new Set<string>();
  return parts.map((part, index) => {
    if (!part?.resourceId?.trim() || seen.has(part.resourceId) || !part.name?.trim() ||
        !/^[a-f0-9]{64}$/.test(part.hash) || !Number.isSafeInteger(part.size) || part.size <= 0)
      throw Error('场景第 ' + (index + 1) + ' 帧的保存记录缺失、重复或无效。');
    seen.add(part.resourceId);
    return { key: crypto.randomUUID(), model, target, name: part.name, code: '',
      hash: part.hash, size: part.size, source: { kind: 'bin', resourceId: part.resourceId },
      semantics: 'full_datagram', sceneFrame: { number: index + 1, total: parts.length } };
  });
}
export function pendingInput(row: PendingItem) {
  const src = row.source;
  const route = { ...(row.interfaceId && { interfaceId: row.interfaceId }),
    ...(row.interfaceRevision && { interfaceRevision: row.interfaceRevision }) };
  return src.kind === 'bin' ? { ...route, resourceId: src.resourceId, expectedVersion: row.hash } :
    { ...route, commandId: src.commandId, protocolResourceId: src.protocolResourceId, parameters: structuredClone(src.parameters),
      targetType: row.target, expectedPayloadHash: row.hash };
}
export function pendingStep(row: PendingItem) {
  const src = row.source, common = { model_id: row.model, display_name: row.name, target_type: row.target,
    ...(row.interfaceId ? { interface_id: row.interfaceId, interface_name: row.interfaceName } : {}) };
  return src.kind === 'bin' ? { ...common, command_source: 'bin', bin_resource_id: src.resourceId,
    ...(row.sceneFrame ? { scene_frame: { ...row.sceneFrame, sha256: row.hash } } : {}) } :
    { ...common, command_source: 'protocol_command', protocol_resource_id: src.protocolResourceId,
      command_id: src.commandId, parameters: structuredClone(src.parameters),
      ...(row.specialSnapshot ? { special_snapshot: structuredClone(row.specialSnapshot) } : {}) };
}
export async function validatePending(row: PendingItem, model: string,
    api: (method: string, args: Record<string, unknown>, id: string) => Promise<TcResult>) {
  if (row.model !== model) throw Error('型号已切换，请返回原型号。');
  if (requiresRoute(row)) throw Error('请选择发送接口。');
  if (row.interfaceRevision && !row.interfaceId) throw Error('请选择发送接口。');
  if (row.interfaceId) {
    const route = (await api('tc.interface.describe', { interfaceId: row.interfaceId }, model)).configuration;
    if (!route?.enabled || !acceptsContent(route, row.semantics, row.controlNode, !!row.controlSignature) ||
        (row.selectedRouteKey && routeKey(route) !== row.selectedRouteKey) || route.interfaceId !== row.interfaceId ||
        !row.interfaceRevision || route.revision !== row.interfaceRevision || route.interfaceName !== row.interfaceName)
      throw Error('接口已变化或停用，请重新选择。');
  }
  const src = row.source;
  if (src.kind === 'bin') {
    const now = pendingBin(model, src.resourceId, await api('tc.bin.verify', { resourceId: src.resourceId, expectedVersion: row.hash }, model));
    if (now.controlNode !== row.controlNode || now.controlSignature !== row.controlSignature || now.defaultInterfaceId !== row.defaultInterfaceId ||
        now.hash !== row.hash || now.target !== row.target || now.semantics !== row.semantics || now.name !== row.name || now.code !== row.code ||
        now.sceneFrame?.number !== row.sceneFrame?.number || now.sceneFrame?.total !== row.sceneFrame?.total)
      throw Error('指令内容或设置已改变，请重新加入。');
  } else {
    const now = await api('tc.command.preview', { protocolResourceId: src.protocolResourceId, commandId: src.commandId,
      parameters: structuredClone(src.parameters), targetType: row.target, byteLength: 1 }, model);
    if (now.vtcNode !== row.controlNode || previewControlSignature(now) !== row.controlSignature ||
        now.protocolVersion !== src.protocolVersion || now.payloadHash !== row.hash || now.targetType !== row.target ||
        now.commandId !== src.commandId || now.protocolResourceId !== src.protocolResourceId || (now.sendabilityKnown && !now.sendable))
      throw Error('协议或指令内容已改变，请重新生成。');
  }
}
