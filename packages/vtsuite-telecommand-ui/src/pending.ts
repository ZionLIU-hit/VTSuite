import type { TcResult } from './remote.js';
import type { VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';

export type TestBridge = NonNullable<VTSuiteWorkbench['testing']>;
type Source = { kind: 'bin'; resourceId: string } |
  { kind: 'command'; protocolResourceId: string; protocolVersion: string; commandId: string; parameters: Record<string, unknown> };
export interface PendingRoute {
  completeDatagramOnly?: boolean; deleted?: boolean;
  interfaceId?: string; interfaceName?: string; revision: string; mode?: string;
  targetType: 'standard' | 'dynamics'; enabled: boolean; host: string; port: number;
}
export type ScenePart = import('./scene-store.js').ScenePart;
export interface PendingItem {
  sceneFrame?: { number: number; total: number };
  interfaceId?: string; interfaceName?: string; interfaceRevision?: string;
  specialSnapshot?: import('./controller.js').SpecialSnapshot;
  key: string; model: string; name: string; code: string; target: 'standard' | 'dynamics';
  semantics: 'command_payload' | 'full_datagram'; hash: string; size: number; source: Source;
  requestId?: string; result?: string;
}
export function acceptsContent(route: PendingRoute, semantics: unknown) {
  return !route.deleted && (!route.completeDatagramOnly || semantics === 'full_datagram');
}
export function canSendPending(row: PendingItem) {
  return !row.result || ['LOCAL_SEND_FAILED', 'CANCELLED', 'AUTH_REJECTED', 'EXPIRED'].includes(row.result);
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
  if (meta.vtcNode) throw Error('主控源包 · 专用封装未支持');
  if (meta.catalogHash && meta.catalogHash !== hash) throw Error('文件内容与登记时不一致，请重新核对。');
  if (!['command_payload', 'full_datagram'].includes(meta.payloadSemantics)) throw Error('请先在指令设置中确认报文类型。');
  if (!['standard', 'dynamics'].includes(meta.targetType)) throw Error('请确认指令目标接口。');
  const frame = meta.sceneFrame;
  if (frame && (meta.payloadSemantics !== 'full_datagram' || meta.catalogHash !== hash ||
      !Number.isSafeInteger(frame.number) || !Number.isSafeInteger(frame.total) || frame.number < 1 || frame.number > frame.total))
    throw Error('场景帧的登记信息已变化，请重新生成。');
  return { key: crypto.randomUUID(), model, name: meta.commandName || file.name, code: meta.commandCode || meta.sourceCommandId || '',
    ...(frame && { sceneFrame: {number: frame.number, total: frame.total} }),
    target: meta.targetType, semantics: meta.payloadSemantics, hash, size: file.size, source: { kind: 'bin', resourceId } };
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
  const route = row.interfaceId ? { interfaceId: row.interfaceId, interfaceRevision: row.interfaceRevision } : {};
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
  if (row.interfaceId) {
    const route = (await api('tc.interface.describe', { interfaceId: row.interfaceId, targetType: row.target }, model)).configuration;
    if (!route?.enabled || !acceptsContent(route, row.semantics) || route.interfaceId !== row.interfaceId || route.targetType !== row.target ||
        !row.interfaceRevision || route.revision !== row.interfaceRevision || route.interfaceName !== row.interfaceName)
      throw Error('接口已变化或停用，请重新选择。');
  }
  const src = row.source;
  if (src.kind === 'bin') {
    const now = pendingBin(model, src.resourceId, await api('tc.bin.verify', { resourceId: src.resourceId, expectedVersion: row.hash }, model));
    if (now.hash !== row.hash || now.target !== row.target || now.semantics !== row.semantics || now.name !== row.name || now.code !== row.code ||
        now.sceneFrame?.number !== row.sceneFrame?.number || now.sceneFrame?.total !== row.sceneFrame?.total)
      throw Error('指令内容或设置已改变，请重新加入。');
  } else {
    const now = await api('tc.command.preview', { protocolResourceId: src.protocolResourceId, commandId: src.commandId,
      parameters: structuredClone(src.parameters), targetType: row.target, byteLength: 1 }, model);
    if (now.protocolVersion !== src.protocolVersion || now.payloadHash !== row.hash || now.targetType !== row.target ||
        now.commandId !== src.commandId || now.protocolResourceId !== src.protocolResourceId || (now.sendabilityKnown && !now.sendable))
      throw Error('协议或指令内容已改变，请重新生成。');
  }
}
