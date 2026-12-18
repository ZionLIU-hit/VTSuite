import { headerNumber, isHeaderRole } from './zlq-header.js';

export type MemoryOperationKind = 'write' | 'dump';
export type MemoryOperationDraft = {
  symbol: Record<string, any>;
  value: string;
  length: string;
};
export type AddressOperationDraft = { address: string; dataType?: string; byteOrder?: string; value?: string; length?: string };

const packetRoleDisplayNames: Record<string, string> = {
  packet_version: '包版本', packet_type: '包类型', secondary_header_flag: '副导头标志', primary_apid: '主APID',
  sequence_flags: '序列标志', sequence_count: '序列计数', packet_data_length: '包数据长度', pus_version: 'PUS版本',
  pus_flags: 'PUS标志', service_type: '业务类型', service_subtype: '业务子类型', packet_counter: '包计数器',
  spare: '空闲字段', secondary_apid: '第二APID', source_address: '源地址', destination_address: '目的地址', packet_checksum: '包校验和',
};
/** A name column is always the protocol field identity; only Native packet roles receive localized labels. */
export function packetRoleLabel(field: Record<string, any>): string {
  const role = typeof field.packet_role === 'string' ? field.packet_role : '';
  return role ? packetRoleDisplayNames[role] ?? String(field.name ?? '') : String(field.name ?? '');
}

export function artifactIdForSend(artifact: Record<string, any>): string {
  // Host may replace resourceId with its catalog source reference. Native artifact_id remains the send API identity.
  return String(artifact.artifact_id ?? artifact.artifactId ?? artifact.resource_id ?? artifact.resourceId ?? '');
}

export function memoryGeneratorKind(generatorType: unknown): MemoryOperationKind | undefined {
  const value = String(generatorType ?? '').toLowerCase();
  if (value.includes('memory_write')) return 'write';
  if (value.includes('memory_dump')) return 'dump';
  return undefined;
}

export function hasUniqueDecodedMatch(decoded: unknown): boolean {
  if (!decoded || typeof decoded !== 'object') return false;
  const value = decoded as { status?: unknown; matches?: unknown[] };
  return value.status === 'UNIQUE_MATCH' && Array.isArray(value.matches) && value.matches.length === 1;
}

/** Mirrors the Native final generate/send rule without claiming preview proves device execution. */
export function nativePreviewSendability(packetFormat: unknown, preview: unknown) {
  if (!preview || typeof preview !== 'object') return { blocked: false, message: '' };
  const result = preview as { sendabilityKnown?: unknown; sendable?: unknown; sendabilityMessage?: unknown };
  const format = String(packetFormat ?? 'tw2').toLowerCase();
  // TW2 has no separate Native sendability oracle; its Runtime gate allows an
  // unknown verdict. ZLQ and custom both require an explicit Native verdict.
  // A custom payload may have no checksum at all, so do not require checksumKnown.
  const blocked = format === 'tw2'
    ? result.sendabilityKnown === true && result.sendable === false
    : result.sendabilityKnown !== true || result.sendable !== true;
  return { blocked, message: blocked ? String(result.sendabilityMessage ?? 'Native Core 尚未确认此报文可发送。') : '' };
}

/**
 * Derive display/validation values from explicit zlq packet-header defaults.
 * This deliberately does not mutate `values` or persist the derived values.
 * Ordinary parameters never fall back to legacy definition defaults.
 */
export function generationValuesWithExplicitPacketInitials(fields: Record<string, any>[], values: Record<string, any>): Record<string, any> {
  const effective = { ...values };
  for (const field of fields) {
    const role = String(field.packet_role ?? '');
    const name = String(field.name ?? '');
    if (!isHeaderRole(role) || !name) continue;
    if (Object.prototype.hasOwnProperty.call(values, name)) continue;
    if (Object.prototype.hasOwnProperty.call(field, 'initial_value')) effective[name] = field.initial_value;
  }
  return effective;
}

export function cellClipboardValue(input: { hasTextSelection: boolean; inputSelection?: [number, number]; selectedCell?: string }) {
  if (input.hasTextSelection || input.inputSelection && input.inputSelection[0] !== input.inputSelection[1] || input.selectedCell === undefined) return undefined;
  return input.selectedCell;
}

export function toMemoryOperations(kind: MemoryOperationKind, rows: MemoryOperationDraft[]) {
  return rows.map(row => {
    const id = Number(row.symbol.id ?? row.symbol.symbol_id);
    const common = {
      ...(Number.isSafeInteger(id) ? { symbolId: id } : {}),
      qualifiedName: String(row.symbol.qualified_name ?? row.symbol.name ?? ''),
    };
    if (kind === 'dump') return { ...common, ...(row.length.trim() ? { length: row.length.trim() } : {}) };
    const values = row.value.split(/[\r\n,，]+/).map(value => value.trim()).filter(Boolean);
    if (values.length > 1) return { ...common, values, elementCount: values.length };
    return { ...common, value: values[0] ?? '' };
  });
}

export function toAddressOperations(kind: MemoryOperationKind, rows: AddressOperationDraft[]) {
  return rows.map(row => kind === 'dump'
    ? { address: row.address.trim(), length: row.length?.trim() ?? '' }
    : { address: row.address.trim(), dataType: row.dataType ?? 'uint32', value: row.value?.trim() ?? '' });
}

export function validateGenerationValues(fields: Record<string, any>[], values: Record<string, any>, invalidLookupFields: string[] = []): string | undefined {
  if (invalidLookupFields.length) return `请从对查选项中选择有效值：${invalidLookupFields[0]}`;
  const effectiveValues = generationValuesWithExplicitPacketInitials(fields, values);
  for (const field of fields) {
    const name = String(field.name ?? '参数');
    const type = String(field.input_type ?? '').toLowerCase();
    if (type === '校验和' || type === '自动长度' || field.bit_items?.length) continue;
    const fixed = field.input_mode === 'fixed';
    const raw = fixed ? field.fixed_value : effectiveValues[name];
    const value = isHeaderRole(field.packet_role) ? headerNumber(field, raw) ?? raw : raw;
    // ZLQ header candidates are shortcuts. A manual value must fit the wire
    // width, but unlike a regular enum it need not appear in the list.
    const header = isHeaderRole(field.packet_role);
    if (value === undefined || value === null || value === '') {
      if (header || field.required !== false) return `${name}为必填参数。`;
      continue;
    }
    if (header) {
      const bits = field.packet_role === 'destination_address' ? 16 : 8;
      const number = typeof value === 'number' ? value
        : typeof value === 'string' && /^(?:0x[a-f0-9]+|[0-9]+)$/i.test(value.trim()) ? Number(value) : NaN;
      if (!Number.isInteger(number) || number < 0 || number >= 2 ** bits)
        return `${packetRoleLabel(field)}需为 1–${bits / 4} 位 HEX。`;
    }
    if (!header && field.input_options?.length && !field.input_options.some((option: any) => JSON.stringify(option.value) === JSON.stringify(value))) return `${name}必须从协议定义的选项中选择。`;
    const numeric = /^(uint|sint|float)(\d+)$/i.exec(type);
    if (!numeric) continue;
    const text = typeof value === 'number' ? String(value) : String(value).trim();
    if (!text) continue;
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return `${name}必须是有效数值。`;
    if (numeric[1].toLowerCase() !== 'float') {
      if (!Number.isInteger(parsed)) return `${name}必须是整数。`;
      const integer = /^[-+]?\d+$/.test(text) ? BigInt(text) : Number.isSafeInteger(parsed) ? BigInt(parsed) : undefined;
      if (integer === undefined) return `${name}的整数值超出界面可验证范围。`;
      const bits = BigInt(numeric[2]);
      const unsigned = numeric[1].toLowerCase() === 'uint';
      const minimum = unsigned ? 0n : -(1n << (bits - 1n));
      const maximum = unsigned ? (1n << bits) - 1n : (1n << (bits - 1n)) - 1n;
      if (integer < minimum || integer > maximum) return `${name}超出${numeric[1]}${numeric[2]}的取值范围。`;
    }
    if (field.min !== undefined && parsed < Number(field.min)) return `${name}小于最小值 ${field.min}。`;
    if (field.max !== undefined && parsed > Number(field.max)) return `${name}大于最大值 ${field.max}。`;
  }
  return undefined;
}

export function fieldHexFromPreview(result: unknown, index: number): string {
  if (!result || typeof result !== 'object') return '—';
  const preview = result as Record<string, any>;
  if (!preview.hex || !Array.isArray(preview.fieldMap)) return '—';
  const base = Number(preview.byteOffset ?? preview.offset ?? 0);
  const bytes = String(preview.hex).trim().split(/\s+/).filter(Boolean);
  const ranges = preview.fieldMap.filter((segment: Record<string, any>) => Number(segment.fieldIndex ?? segment.field_index) === index);
  const selected: string[] = [];
  for (const segment of ranges) {
    const start = Math.max(base, Number(segment.offset ?? 0));
    const end = Math.min(base + bytes.length, Number(segment.offset ?? 0) + Number(segment.length ?? 0));
    for (let offset = start; offset < end; offset++) selected.push(bytes[offset - base]);
  }
  return selected.length ? selected.join(' ') : '—';
}
