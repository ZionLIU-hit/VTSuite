import type { Definition } from './controller.js';
import { offsetDefinitions } from './eds-offset.js';
import { addPacket, expandCondition, sharedDefinition } from './packet-exchange.js';

interface Input { sourceName: string; protocol: Definition }

/** All changes are made to a detached draft. Native validation still checks
 * routing, formulas and layout before the draft can become a saved protocol. */
function combine(target: Definition, inputs: Input[]): Definition {
  if (target.documentType === 'vtm.protocol-set') throw Error('请先选择协议集中的单个来源。');
  const next = structuredClone(target);
  const rows: Definition[] = next.telemetry ??= [];
  const model = next.telemetryModel ??= { schemaVersion: '1.0', offsetBase: 'packet_start' };
  model.packets ??= [];
  model.templates ??= [];
  const existing = new Map(rows.map(r => [r.id, r]));
  const protectedIds = new Set(existing.keys());
  const offset = Number(next.edsByteOffset ?? 0);
  for (const { sourceName, protocol } of inputs) {
    try {
      if (protocol.documentType === 'vtm.protocol-set') throw Error('请选择协议集中的单个来源。');
      if (!protocol.telemetry?.length) throw Error('没有可导入的遥测。');
      if (protocol.edsByteOffset != null && Number(protocol.edsByteOffset) !== offset)
        throw Error('报文偏置与目标协议不一致，请在导入预览中改为 ' + offset + ' 字节。');
      const fields = offsetDefinitions(structuredClone(protocol.telemetry), Number(protocol.edsByteOffset ?? 0), offset);
      const declared: Definition[] = protocol.telemetryModel?.packets ?? [];
      const byId = new Map<string, Definition>(), byName = new Map<string, Definition>();
      const stem = sourceName.replace(/\.[^.]+$/, '');
      const add = (name: string, source?: Definition) => {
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
        expandCondition(field, protocol.conditionDefinitions, 'decodeCondition');
        delete field.index;
        delete field.identity;
        const bindings: Definition[] = field.packetBindings ?? [];
        if (bindings.length) {
          field.packetBindings = bindings.map(binding => {
            const packet = byId.get(binding.packetId);
            if (!packet) throw Error('遥测 ' + id + ' 引用了不存在的分包 ' + binding.packetId);
            const mapped: Definition = { ...binding, packetId: packet.id };
            delete mapped.sourceId;
            return mapped;
          });
        } else {
          const name = String(field.subsystem || stem);
          const packet = byName.get(name) ?? (declared.length === 1 ? byId.get(declared[0].id)! : add(name));
          field.packetBindings = [{ packetId: packet.id }];
          field.subsystem = packet.name;
        }
        const other = existing.get(id);
        if (other) {
          // A shared field appears in each independently exported workbook.
          // Rejoin identical copies only within this batch, never edit a target row.
          if (protectedIds.has(id) || !bindings.length || sharedDefinition(other) !== sharedDefinition(field))
            throw Error('遥测编号 ' + id + ' 已存在，请修改编号后重试。');
          other.packetBindings.push(...field.packetBindings);
        } else {
          rows.push(field);
          existing.set(id, field);
          if (!bindings.length) protectedIds.add(id);
        }
      }
    } catch (error) {
      throw Error(sourceName + ' · ' + (error as Error).message);
    }
  }
  return next;
}

export function appendProtocol(base: Definition, incoming: Definition, sourceName: string) {
  return combine(base, [{ sourceName, protocol: incoming }]);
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
