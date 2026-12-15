import type { Definition } from './controller.js';
import { offsetDefinitions } from './eds-offset.js';
import { addPacket, expandCondition, mergePacketRows, sharedDefinition } from './packet-exchange.js';

interface Input { sourceName: string; protocol: Definition }

export type PacketConflictAction = 'append' | 'replace' | 'skip';
export type PacketConflictPolicy = PacketConflictAction | Record<string, PacketConflictAction>;
export interface PacketMergePreview {
  id: string; name: string; count: number;
  targetId?: string; targetName?: string;
  action: 'add' | PacketConflictAction;
  error?: string;
}

/** Prefer workbook metadata over sanitized or renamed filenames. Unbound
 * spreadsheets have no persistent packet ID and can only match by name. */
export function previewProtocolMerge(base: Definition, incoming: Definition,
  policy: PacketConflictPolicy = 'skip', sourceName = ''): PacketMergePreview[] {
  const targets: Definition[] = base.telemetryModel?.packets ?? [];
  const byId = new Map(targets.map(p => [p.id, p]));
  const byName = new Map<string, Definition | null>();
  for (const p of targets) {
    const name = (p.name || p.id).trim();
    byName.set(name, byName.has(name) ? null : p);
  }
  const plan: PacketMergePreview[] = [];
  const ids = new Map<string, PacketMergePreview>(), groups = new Map<string, PacketMergePreview>();
  const used = new Map<string, PacketMergePreview>();
  const add = (name: string, id?: string) => {
    const row: PacketMergePreview = { id: id || 'group:' + name, name, count: 0, action: 'add' };
    plan.push(row);
    if (ids.has(row.id) || groups.has(name)) row.error = '来源分包 ID 或名称重复。';
    ids.set(row.id, row);
    groups.set(name, row);
    const sameName = byName.get(name), sameId = id ? byId.get(id) : undefined;
    const target = sameId ?? sameName;
    if (sameName === null || (sameName && sameId && sameName !== sameId)) {
      row.error = '分包 ID 和名称无法唯一匹配，请单独选择目标分包。';
    } else if (target) {
      row.targetId = target.id;
      row.targetName = target.name || target.id;
      row.action = typeof policy === 'string' ? policy : Object.hasOwn(policy, row.id) ? policy[row.id] : 'skip';
      if (row.action !== 'skip') {
        const other = used.get(target.id);
        if (other) row.error = other.error = '多个来源指向同一分包，请跳过其中一个。';
        used.set(target.id, row);
        if (target.protocolSetSourceIds?.length > 1) row.error = '目标分包属于多个来源，请在单个协议来源中导入。';
      }
    }
    return row;
  };
  const declared: Definition[] = incoming.telemetryModel?.packets ?? [];
  for (const p of declared) add(String(p.name || p.id || '').trim(), p.id);
  const stem = sourceName.replace(/\.[^.]+$/, '') || incoming.protocolName || '导入分包';
  for (const field of incoming.telemetry ?? []) {
    if (field.packetBindings?.length) {
      for (const packetId of new Set<string>(field.packetBindings.map((b: Definition) => b.packetId))) {
        const item = ids.get(packetId);
        if (item) item.count++;
      }
    } else {
      const name = String(field.subsystem || stem).trim();
      const item = groups.get(name) ?? (declared.length === 1 ? plan[0] : add(name));
      item.count++;
    }
  }
  for (const item of plan) if (!item.count && item.action === 'replace')
    item.error = '空分包不能替换已有分包。';
  return plan;
}

/** All changes are made to a detached draft. Native validation still checks
 * routing, formulas and layout before the draft can become a saved protocol. */
function combine(target: Definition, inputs: Input[], policy?: PacketConflictPolicy): Definition {
  if (target.documentType === 'vtm.protocol-set') throw Error('请先选择协议集中的单个来源。');
  const next = structuredClone(target);
  const rows: Definition[] = next.telemetry ??= [];
  const model = next.telemetryModel ??= { schemaVersion: '1.0', offsetBase: 'packet_start' };
  model.packets ??= [];
  const existing = new Map<string, Definition>(policy ? [] : rows.map(r => [r.id, r]));
  const protectedIds = new Set(existing.keys());
  const offset = Number(next.edsByteOffset ?? 0);
  for (const { sourceName, protocol } of inputs) {
    try {
      if (protocol.documentType === 'vtm.protocol-set') throw Error('请选择协议集中的单个来源。');
      if (!protocol.telemetry?.length) throw Error('没有可导入的遥测。');
      if (protocol.edsByteOffset != null && Number(protocol.edsByteOffset) !== offset)
        throw Error('报文偏置与目标协议不一致，请在导入预览中改为 ' + offset + ' 字节。');
      const plan = policy ? previewProtocolMerge(target, protocol, policy, sourceName) : [];
      const invalid = plan.find(item => item.error);
      if (invalid) throw Error(invalid.name + ' · ' + invalid.error);
      if (plan.length && plan.every(item => item.action === 'skip')) throw Error('已跳过所有分包，没有可导入的内容。');
      const targets = new Map<string, Definition>(policy ? model.packets.map((p: Definition) => [p.id, p]) : []);
      const matches = new Map(plan.map(item => [item.name, item]));
      const skipped = new Set(plan.filter(p => p.action === 'skip').map(p => p.id));
      const fields = offsetDefinitions(structuredClone(protocol.telemetry), Number(protocol.edsByteOffset ?? 0), offset);
      const declared: Definition[] = protocol.telemetryModel?.packets ?? [];
      const byId = new Map<string, Definition>(), byName = new Map<string, Definition>();
      const stem = sourceName.replace(/\.[^.]+$/, '') || protocol.protocolName || '导入分包';
      const add = (name: string, source?: Definition) => {
        name = name.trim();
        const match = matches.get(name);
        if (match?.targetId) {
          if (match.action !== 'skip' && protocol.telemetryModel?.offsetBase != null &&
              protocol.telemetryModel.offsetBase !== (model.offsetBase ?? 'packet_start'))
            throw Error('工作簿与目标协议的位置参考不一致，请先统一报文起始或有效载荷起始。');
          const packet = targets.get(match.targetId)!;
          byName.set(name, packet);
          return packet;
        }
        const packet = addPacket(next, { ...protocol, telemetryModel: { ...protocol.telemetryModel,
          packets: source ? [source] : [] } }, name);
        byName.set(name, packet);
        for (const key of ['telemetryIdPacketSequences', 'telemetryIdPacketSuffixes']) {
          const value = protocol[key]?.[name];
          if (value != null) next[key] = { ...next[key], [name]: value };
        }
        return packet;
      };
      for (const packet of declared) {
        if (!packet.id || byId.has(packet.id)) throw Error('分包 ID 为空或重复。');
        byId.set(packet.id, add(packet.name || packet.id, packet));
      }
      const ids = new Set<string>();
      for (const field of fields) {
        const id = String(field.id ?? '').trim();
        if (!id || ids.has(id)) throw Error('遥测编号为空或重复 ' + id);
        ids.add(id);
        field.id = id;
        delete field.index;
        delete field.identity;
        const bindings: Definition[] = field.packetBindings ?? [];
        if (bindings.length) {
          const selected = skipped.size ? bindings.filter(binding => !skipped.has(binding.packetId)) : bindings;
          if (!selected.length) continue;
          field.packetBindings = selected.map(binding => {
            const packet = byId.get(binding.packetId);
            if (!packet) throw Error('遥测 ' + id + ' 引用了不存在的分包 ' + binding.packetId);
            const mapped: Definition = { ...binding, packetId: packet.id };
            if (packet.protocolSetSourceIds?.length) mapped.sourceId = packet.protocolSetSourceIds[0];
            else delete mapped.sourceId;
            return mapped;
          });
          const first = byId.get(selected[0].packetId)!;
          if (targets.has(first.id) || selected.length !== bindings.length)
            field.subsystem = first.name || first.id;
        } else {
          const name = String(field.subsystem || stem).trim();
          if ((matches.get(name) ?? (declared.length === 1 ? plan[0] : undefined))?.action === 'skip') continue;
          const packet = byName.get(name) ?? (declared.length === 1 ? byId.get(declared[0].id)! : add(name));
          const owner = packet.protocolSetSourceIds?.[0];
          field.packetBindings = [{ packetId: packet.id, ...(owner ? { sourceId: owner } : {}) }];
          field.subsystem = packet.name;
        }
        expandCondition(field, protocol.conditionDefinitions, 'decodeCondition');
        const other = existing.get(id);
        if (other) {
          // A shared field appears in each independently exported workbook.
          // Rejoin identical copies only within this batch, never edit a target row.
          if (protectedIds.has(id) || !bindings.length || sharedDefinition(other) !== sharedDefinition(field))
            throw Error('遥测编号 ' + id + ' 已存在，请修改编号后重试。');
          other.packetBindings.push(...field.packetBindings);
        } else {
          if (!policy) rows.push(field);
          existing.set(id, field);
          if (!bindings.length) protectedIds.add(id);
        }
      }
      if (policy) mergePacketRows(next, existing, new Set(plan.filter(p => p.action === 'replace').map(p => p.targetId!)));
    } catch (error) {
      throw Error(sourceName + ' · ' + (error as Error).message);
    }
  }
  return next;
}

export function appendProtocol(base: Definition, incoming: Definition, sourceName: string, policy?: PacketConflictPolicy) {
  return combine(base, [{ sourceName, protocol: incoming }], policy);
}

export function combineProtocols(inputs: Input[]) {
  if (!inputs.length) throw Error('请选择遥测协议文件。');
  const first = inputs[0].protocol;
  const meta = inputs.find(input => input.protocol.telemetryModel)?.protocol.telemetryModel;
  const offset = inputs.find(input => input.protocol.edsByteOffset != null)?.protocol.edsByteOffset;
  const base: Definition = { ...first, protocolName: '合并协议', telemetry: [], packetOrder: [],
    ...(meta ? { telemetryModel: { ...meta, packets: [], templates: [] } } : {}),
    ...(offset == null ? {} : { edsByteOffset: offset }) };
  delete base.conditionDefinitions;
  return combine(base, inputs);
}
