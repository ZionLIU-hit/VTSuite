export type MemoryOperationKind = 'write' | 'dump';
export type MemoryOperationDraft = {
  symbol: Record<string, any>;
  value: string;
  length: string;
};
export type AddressOperationDraft = { address: string; dataType?: string; byteOrder?: string; value?: string; length?: string };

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
  for (const field of fields) {
    const name = String(field.name ?? '参数');
    const type = String(field.input_type ?? '').toLowerCase();
    if (type === '校验和' || type === '自动长度' || field.bit_items?.length) continue;
    const fixed = field.input_mode === 'fixed';
    const value = fixed ? field.fixed_value : values[name];
    if ((value === undefined || value === null || value === '') && field.required !== false) return `${name}为必填参数。`;
    if (value === undefined || value === null || value === '') continue;
    if (field.input_options?.length && !field.input_options.some((option: any) => JSON.stringify(option.value) === JSON.stringify(value))) return `${name}必须从协议定义的选项中选择。`;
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
