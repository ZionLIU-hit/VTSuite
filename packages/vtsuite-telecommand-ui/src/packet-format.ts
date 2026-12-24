import { headerOptions } from './zlq-header.js';
import { injectionField } from './parameter-table.js';
import { replacementField } from './telemetry-replacement.js';

export const protocolPresets = [
  ['custom', '空白协议'], ['tw2', 'TW2 标准模板'], ['zlq', 'ZLQ 标准模板'], ['sunwise_control', '主控源包'], ['scene', '动力学场景模板'],
] as const;

export type SourceBinding = { node: string; function_id: number; interface_id: number; unit_id: number; split_994: boolean };

export function templateRequest(preset: string, generator: string, layout = 'scene', binding?: SourceBinding) {
  if (preset === 'sunwise_control') {
    if (!binding || generator !== 'normal') throw new Error('主控源包需要普通指令及完整的主控参数。');
    const { node, function_id, interface_id, unit_id, split_994 } = binding;
    return { generatorType: 'normal', packetFormat: preset, controlLayout: 'custom',
      sunwiseControl: { node, function_id, interface_id, unit_id, split_994 } };
  }
  if (preset === 'scene') return { generatorType: 'normal', packetFormat: 'custom', controlLayout: layout };
  if (isZlqGenerator(generator)) return { generatorType: 'normal', packetFormat: 'zlq' };
  return { generatorType: generator, packetFormat: generator !== 'normal' && preset === 'custom' ? 'tw2' : preset };
}

export type PacketParameter = Record<string, any>;

/**
 * Use Native's packet_role fields as the format's canonical header schema.
 * Template business/example parameters are never copied into an existing
 * command; its original payload fields remain byte-for-byte JSON objects.
 */
export function mergeNativePacketHeaders(existingFields: PacketParameter[], templateFields: PacketParameter[]): PacketParameter[] {
  const headers = templateFields.filter(field => typeof field.packet_role === 'string' && field.packet_role.length > 0);
  if (!headers.length || !headers.some(field => field.packet_role === 'destination_address')) {
    throw new Error('Native Core 未返回完整 zlq 默认包头字段；协议定义未修改。');
  }
  const roleCounts = new Map<string, number>();
  for (const field of headers) roleCounts.set(field.packet_role, (roleCounts.get(field.packet_role) ?? 0) + 1);
  if ([...roleCounts.values()].some(count => count > 1)) throw new Error('Native Core 返回了重复 packet_role；协议定义未修改。');

  const existingByRole = new Map(existingFields.filter(field => field.packet_role).map(field => [String(field.packet_role), field]));
  const schemaRoles = new Set(headers.map(field => String(field.packet_role)));
  const canonicalHeaders = headers.map(field => existingByRole.get(String(field.packet_role)) ?? field);
  const additionalHeaders = existingFields.filter(field => field.packet_role && !schemaRoles.has(String(field.packet_role)));
  const originalPayload = existingFields.filter(field => !field.packet_role);
  return [...canonicalHeaders, ...additionalHeaders, ...originalPayload];
}

export function isZlqGenerator(generator: string): generator is 'parameter_injection' | 'telemetry_replacement' {
  return generator === 'parameter_injection' || generator === 'telemetry_replacement';
}

export function generatorPayload(fields: PacketParameter[], generator: string, meta: PacketParameter = {}): { metadata: PacketParameter; payload: PacketParameter[] } {
  const metadata = { ...meta };
  delete metadata.parameter_injection;
  delete metadata.telemetry_replacement;
  delete metadata.zlq_memory_layout;
  if (isZlqGenerator(generator)) {
    metadata[generator] = true;
    return { metadata, payload: [generator === 'parameter_injection' ? injectionField() : replacementField()] };
  }
  return { metadata, payload: fields.filter(field => !field.packet_role) };
}

const fixedHeader: Record<string, number> = {
  packet_version: 0, packet_type: 1, secondary_header_flag: 1, primary_apid: 0x318,
  sequence_flags: 3, sequence_count: 0, pus_version: 3, pus_flags: 0,
  packet_counter: 0, spare: 0, secondary_apid: 0, source_address: 0,
};

function requireZlqRoles(fields: PacketParameter[]) {
  const roles = fields.filter(field => field.packet_role).map(field => field.packet_role);
  const required = [...Object.keys(fixedHeader), 'service_type', 'service_subtype', 'destination_address', 'packet_data_length', 'packet_checksum'];
  if (required.length !== roles.length || !required.every(role => roles.includes(role))) {
    throw new Error('ZLQ 包头字段缺失或重复，无法复用。');
  }
}

/** VTC 4285cc12 defaults. These only apply on explicit request. */
export function vtcPacketDefaults(template: PacketParameter[], generator: string): PacketParameter[] {
  requireZlqRoles(template);
  const initial: Record<string, number> = { service_type: 0x84, service_subtype: generator === 'memory_write' ? 4 : 3, destination_address: 0x0404 };
  return structuredClone(template.filter(field => field.packet_role)).map(field => {
    const role = field.packet_role;
    if (role === 'packet_checksum') {
      field.checksum = { algorithm: 'ck1_ck2', byte_order: 'big', result_type: 'uint16', start_field: 'packet[0]', end_field: 'payload[last]' };
    } else if (role in initial) {
      field.initial_value = initial[role];
      field.input_options = headerOptions(field);
    } else if (role in fixedHeader) {
      field.fixed_value = fixedHeader[role];
      field.packet_fixed_value_configured = true;
    }
    return field;
  });
}

export function packetPosition(field: PacketParameter): 'prefix' | 'suffix' | undefined {
  if (field.packet_role || field.input_mode !== 'fixed' || field.metadata?.shared_packet_field !== true) return;
  return field.metadata.packet_position === 'suffix' ? 'suffix' : 'prefix';
}

/** Only explicitly shared constants travel with a layout. Never copy a source's
 * command identity, generator, connection, payload values or parameter table. */
export function reusePacketLayout(target: PacketParameter, source: PacketParameter) {
  const format = structuredClone(source.command_packet_template?.compiled_format ?? source.format ?? {});
  const packetFormat = source.packet_format ?? format.packet_format ?? 'tw2';
  if (!['tw2', 'zlq', 'custom'].includes(packetFormat)) throw new Error('无法复用未知包格式。');
  const dedicated = target.metadata?.parameter_injection === true || target.metadata?.telemetry_replacement === true;
  if (dedicated && packetFormat !== 'zlq') throw new Error('参数注入与遥测替换仅支持 ZLQ 格式。');
  if (packetFormat === 'custom') {
    if (target.generator_type?.startsWith('memory_')) throw new Error('内存指令仅支持 TW2 或 ZLQ 标准模板。');
    Object.assign(format, { include_header: false, auto_reserve: false, checksum_bytes: 0 });
  }
  const sourceFields: PacketParameter[] = structuredClone(source.parameters ?? []);
  const header = packetFormat === 'zlq' ? sourceFields.filter(field => field.packet_role) : [];
  if (packetFormat === 'zlq') requireZlqRoles(header);
  const prefix = sourceFields.filter(field => packetPosition(field) === 'prefix');
  const suffix = sourceFields.filter(field => packetPosition(field) === 'suffix');
  if ((prefix.length || suffix.length) && (dedicated || target.generator_type?.startsWith('memory_'))) {
    throw new Error('专用生成器使用固定数据布局，不能复用带前后缀的指令。');
  }
  const payload = (target.parameters as PacketParameter[]).filter(field => !field.packet_role && !packetPosition(field));
  const parameters = [...header, ...prefix, ...payload, ...suffix];
  const names = new Set<string>();
  for (const field of parameters) {
    const name = String(field.name ?? '').trim();
    if (names.has(name)) throw new Error('报文设置与业务字段重名，请先修改字段名称（' + name + '）。');
    names.add(name);
  }
  const metadata = { ...target.metadata, pad_payload_to_even: packetFormat === 'zlq' && source.metadata?.pad_payload_to_even === true };
  const targetFormat = target.command_packet_template?.compiled_format ?? target.format ?? {};
  format.fixed_count = targetFormat.fixed_count ?? 0;
  if (target.generator_type === 'memory_write') {
    format.fixed_length = !!targetFormat.fixed_length;
    format.fixed_length_bytes = targetFormat.fixed_length_bytes ?? 0;
  }
  format.packet_format = packetFormat;
  return { format, parameters, metadata, packet_format: packetFormat };
}

/** Build a fresh ZLQ command from the native role schema. Existing commands
 * only acquire this preset from the editor's explicit apply action. */
export function newZlqCommand(template: PacketParameter, generator: string, variableBlocks = false) {
  const generatorType = isZlqGenerator(generator) ? 'normal' : generator;
  const fields: PacketParameter[] = template.parameters ?? [];
  const { metadata, payload } = generatorPayload(fields, generator, template.metadata);
  const format = { ...template.format, packet_format: 'zlq', fill_byte: 'AA', auto_reserve: false };
  return {
    ...template,
    generator_type: generatorType, packet_format: 'zlq', format,
    command_packet_template: { ...template.command_packet_template, compiled_format: structuredClone(format) },
    metadata: { ...metadata, pad_payload_to_even: true,
      ...(generator === 'memory_dump' || (generator === 'memory_write' && variableBlocks) ? { zlq_memory_layout: true } : {}),
    } as PacketParameter,
    parameters: [...vtcPacketDefaults(fields, generatorType), ...payload],
  };
}
