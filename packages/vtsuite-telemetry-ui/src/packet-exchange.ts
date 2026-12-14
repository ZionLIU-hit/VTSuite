import { renumberTelemetryIds } from '../../vtsuite-telemetry/src/editor-operations.js';
import type { Definition } from './controller.js';
import { offsetDefinitions } from './eds-offset.js';

/** Only called on explicit request. Reserve unchanged workbook IDs before assigning new ones. */
export function renumberPacketConflicts(incoming: Definition[], metadata: Definition, existing: Definition[]) {
  const reserved = new Set(existing.map(d => String(d.id).trim()));
  const used = new Set([...reserved, ...incoming.map(d => String(d.id).trim())]);
  const changes = new Map<string, string>();
  const cursors = new Map<string, number>();
  for (const { id } of incoming) {
    if (!reserved.has(String(id).trim())) continue;
    const shape = /^([A-Za-z_][A-Za-z0-9_]*?)([0-9]+)([A-Za-z_]*)$/.exec(id);
    if (!shape) throw Error('无法安全重编 ' + id + '，请手动修改本次导入的编号。');
    const [, prefix, digits, suffix] = shape;
    const key = prefix + '/' + digits.length + '/' + suffix;
    let sequence = cursors.get(key) ?? 0, next;
    do {
      next = prefix + String(++sequence).padStart(digits.length, '0') + suffix;
    } while (used.has(next));
    cursors.set(key, sequence);
    used.add(next);
    changes.set(id, next);
  }
  return renumberTelemetryIds(incoming, metadata, changes);
}

export interface PacketImportOptions {
  /** Omit for a new named packet. An existing packet keeps its route and header. */
  packetId?: string;
  name?: string;
  replace?: boolean;
}

export function expandCondition(object: Definition, definitions: Definition | undefined, key: 'condition' | 'decodeCondition') {
  if (object.conditionRef == null) return;
  const condition = definitions?.[object.conditionRef];
  if (!condition || typeof condition !== 'object' || object[key] != null)
    throw Error('分包中的解码条件引用无效，请检查源文件。');
  object[key] = structuredClone(condition);
  delete object.conditionRef;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
}

export function sharedDefinition(row: Definition) {
  const copy = { ...row };
  for (const key of ['index', 'identity', 'packetBindings', 'subsystem', 'sourceTableIndex',
    'sourceRowIndex', 'sourceOrder', 'sourceDocument']) delete copy[key];
  return canonical(copy);
}

export function addPacket(target: Definition, incoming: Definition, name: string) {
  const model = target.telemetryModel;
  const packets: Definition[] = model.packets;
  const rows: Definition[] = target.telemetry;
  const original = incoming.telemetryModel?.packets?.[0];
  name = (name || original?.name || incoming.protocolName || '').trim();
  if (!name) throw Error('请输入新分包名称。');
  if (packets.some(p => p.name === name) || rows.some(r => !r.packetBindings?.length && r.subsystem === name))
    throw Error('分包名称与已有分包或未绑定分组重复，请换一个名称。');

  const packet: Definition = original ? structuredClone(original) : { match: [], byte_order: 'inherit' };
  if (original && (incoming.telemetryModel.offsetBase ?? 'packet_start') !== (model.offsetBase ?? 'packet_start'))
    throw Error('工作簿与目标协议的位置参考不一致，请先统一报文起始或有效载荷起始。');
  expandCondition(packet, incoming.conditionDefinitions, 'condition');
  // A standalone workbook cannot claim ownership of another protocol source.
  delete packet.protocolSetSourceIds;
  packet.name = name;
  if (!packet.id || packets.some(p => p.id === packet.id)) packet.id = 'packet_' + crypto.randomUUID();
  if (packet.templateId) {
    const template = incoming.telemetryModel.templates?.find((t: Definition) => t.id === packet.templateId);
    if (!template) throw Error('工作簿缺少分包引用的报文模板。');
    const existing = model.templates.find((t: Definition) => t.id === packet.templateId);
    if (existing && canonical(existing) !== canonical(template)) packet.templateId = 'template_' + crypto.randomUUID();
    if (!existing || existing.id !== packet.templateId)
      model.templates.push({ ...structuredClone(template), id: packet.templateId });
  }
  target.packetOrder ??= packets.map(p => p.name || p.id);
  if (!target.packetOrder.includes(name)) target.packetOrder.push(name);
  packets.push(packet);
  return packet;
}

/** Merge into an isolated draft. The regular version-checked protocol save
 * validates formulas, field overlap and packet routes before writing to disk. */
export function mergePacket(target: Definition, incoming: Definition, options: PacketImportOptions): Definition {
  if (target.documentType === 'vtm.protocol-set' || incoming.documentType === 'vtm.protocol-set')
    throw Error('请先选择协议集中的单个来源。');
  if (!incoming.telemetry?.length) throw Error('工作簿没有可导入的遥测。');
  if (incoming.telemetryModel?.packets?.length > 1)
    throw Error('工作簿包含多个分包，请先单独导出一个分包。');
  const next: Definition = structuredClone(target);
  const previous: Definition[] = next.telemetry ??= [];
  if (!previous.length && !next.telemetryModel?.packets?.length && next.edsByteOffset == null && incoming.edsByteOffset != null)
    next.edsByteOffset = incoming.edsByteOffset;
  const offset = Number(next.edsByteOffset ?? 0);
  if (incoming.edsByteOffset != null && Number(incoming.edsByteOffset) !== offset)
    throw Error('工作簿偏置与目标协议不一致，请在导入预览中将报文偏置改为 ' + offset + ' 字节。');
  const fields = offsetDefinitions(structuredClone(incoming.telemetry), Number(incoming.edsByteOffset ?? 0), offset);
  const model = next.telemetryModel ??= {
    schemaVersion: '1.0',
    offsetBase: previous.length ? 'packet_start' : incoming.telemetryModel?.offsetBase ?? 'packet_start',
  };
  const packets: Definition[] = model.packets ??= [];
  model.templates ??= [];
  const packet = options.packetId ? packets.find(p => p.id === options.packetId)
    : addPacket(next, incoming, options.name?.trim() ?? '');
  if (!packet) throw Error('目标分包不存在，请重新选择。');
  if (!options.packetId) {
    const originalName = incoming.telemetryModel?.packets?.[0]?.name;
    for (const key of ['telemetryIdPacketSequences', 'telemetryIdPacketSuffixes']) {
      const value = originalName ? incoming[key]?.[originalName] : undefined;
      if (value != null) next[key] = { ...next[key], [packet.name]: value };
    }
  }
  const owners: string[] = packet.protocolSetSourceIds ?? [];
  if (owners.length > 1) throw Error('目标分包属于多个来源，请在单个协议来源中导入。');

  const entries = new Map<string, Definition>();
  for (const row of fields) {
    const id = String(row.id ?? '').trim();
    if (!id || entries.has(id)) throw Error('工作簿中的遥测编号为空或重复 ' + id);
    expandCondition(row, incoming.conditionDefinitions, 'decodeCondition');
    delete row.index;
    delete row.identity;
    row.id = id;
    row.subsystem = packet.name || packet.id;
    if (!options.packetId && row.packetBindings?.length) {
      row.packetBindings = row.packetBindings.map((binding: Definition) => {
        if (binding.packetId !== incoming.telemetryModel?.packets?.[0]?.id)
          throw Error('遥测 ' + id + ' 引用了不存在的分包 ' + binding.packetId);
        const mapped: Definition = { ...binding, packetId: packet.id };
        delete mapped.sourceId;
        return mapped;
      });
    } else {
      row.packetBindings = [{ packetId: packet.id, ...(owners.length ? { sourceId: owners[0] } : {}) }];
    }
    entries.set(id, row);
  }

  const retained: Definition[] = [];
  let insertion = -1;
  for (const old of previous) {
    const bindings: Definition[] = old.packetBindings ?? [];
    const others = bindings.filter(b => b.packetId !== packet.id);
    const selected = bindings.length ? bindings.length !== others.length : !!packet.name && old.subsystem === packet.name;
    const replacement = entries.get(old.id);
    if (selected && options.replace) {
      if (insertion < 0) insertion = retained.length;
      if (!others.length) {
        if (replacement && bindings.length) replacement.packetBindings = bindings;
        continue;
      }
      // Never overwrite another packet's copy of a shared definition.
      if (replacement) {
        if (sharedDefinition(old) !== sharedDefinition(replacement))
          throw Error('遥测 ' + old.id + ' 被其他分包共用，不能单独覆盖，请修改编号。');
        entries.delete(old.id);
      } else {
        old.packetBindings = others;
        if (old.identity) old.identity.packetId = others[0].packetId;
        if (old.subsystem === packet.name)
          old.subsystem = packets.find(p => p.id === others[0].packetId)?.name ?? others[0].packetId;
      }
    } else if (replacement) {
      throw Error('遥测编号 ' + old.id + ' 已在目标协议中使用，请先修改本次导入的编号。');
    }
    retained.push(old);
  }
  if (insertion < 0) insertion = retained.length;
  next.telemetry = [...retained.slice(0, insertion), ...entries.values(), ...retained.slice(insertion)];
  return next;
}
