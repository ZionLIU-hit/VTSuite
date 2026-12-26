// Command ranges use source offsets; wire ranges use offsets in the concatenated datagrams.
// Never rely on the current protocol or interface to describe an archived send.
type Field = { name: string; fieldIndex: number; offset: number; length: number };
type Details = {
  review_layout?: unknown; datagramCount?: unknown; datagramSizes?: unknown; vtcControl?: unknown;
  target?: unknown; semantics?: unknown; bNumber?: unknown;
};

export function packetHex(value: unknown) {
  const hex = typeof value === 'string' ? value.replace(/\s/g, '').toUpperCase() : '';
  return hex.length % 2 === 0 && !/[^A-F0-9]/.test(hex) ? hex : '';
}

function fieldsFor(value: unknown, size: number): Field[] | undefined {
  if (!Array.isArray(value) || !value.length || !size) return;
  const result: Field[] = [];
  // Packed fields overlap, but an invalid record must not expand into an
  // unbounded number of tooltips for each displayed byte.
  let coverage = 0;
  for (const item of value) {
    const { offset, length, name } = item ?? {};
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || offset + length > size) return;
    if ((coverage += length) > 32 * size) return;
    const index = item.fieldIndex ?? item.field_index;
    result.push({ name: typeof name === 'string' ? name : '', fieldIndex: Number.isSafeInteger(index) ? index : result.length, offset, length });
  }
  return result;
}

function uint32(hex: string, offset: number) {
  return parseInt(hex.slice(offset * 2, offset * 2 + 8).match(/../g)?.reverse().join('') ?? '', 16);
}

// Enrich the visible labels only. Use the current datagram boundaries and
// the archived field map, never the active protocol or editable defaults.
export function describeEb90(fields: Field[], hex: string, offset: number, frames?: number[]) {
  if (!fields.some(f => f.fieldIndex < 0 && f.name === '报文长度')) return fields;
  const lengths = new Map<number, number>();
  let start = 0;
  for (const bytes of frames?.length ? frames : [hex.length / 2]) {
    if (bytes >= 28 && hex.startsWith('EB90EB90', start * 2) && uint32(hex, start + 4) === bytes - 8)
      lengths.set(offset + start + 4, bytes - 8);
    start += bytes;
  }
  if (start * 2 !== hex.length) return fields;
  return fields.map(field => {
    const length = lengths.get(field.offset);
    if (field.fieldIndex >= 0 || field.name !== '报文长度' || field.length !== 4 || length === undefined) return field;
    return { ...field, name: '报文长度 0x' + length.toString(16).toUpperCase() + ' = ' + length +
      ' 字节（小端，不含同步字及长度字段） · 整帧 ' + (length + 8) + ' 字节' };
  });
}

// Older records contain a concatenated wire image. Only use the historical
// control format when the archived binding AND each frame header agree.
function legacyControlSizes(hex: string, count: number, control: unknown): number[] | undefined {
  if (!control || (control as {split_994?: boolean}).split_994 !== true || count < 2) return;
  const sizes: number[] = [];
  let start = 0;
  for (let i = 1; i <= count; i++) {
    const length = uint32(hex, start + 4) + 8;
    if (hex.slice(start * 2, start * 2 + 8) !== 'EB90EB90' ||
      uint32(hex, start + 12) !== count || uint32(hex, start + 16) !== i ||
      !(length >= 30 && length <= 1023) || (i < count && length !== 1023)) return;
    sizes.push(length);
    start += length;
  }
  return start * 2 === hex.length ? sizes : undefined;
}

function frameSizes(sizes: unknown, count: number, bytes: number) {
  if (Array.isArray(sizes) && sizes.length && (!count || count === sizes.length) &&
      sizes.every(n => Number.isSafeInteger(n) && n > 0) && sizes.reduce((sum, n) => sum + n, 0) === bytes)
    return sizes as number[];
}

// Recover only documented transport boundaries when the archived binding,
// declared lengths, headers and the exact payload agree. No payload search.
function legacyWire(d: Details, wire: string, source: string, sizes: number[]): Field[] | undefined {
  if (d.semantics === 'full_datagram' || !wire || wire === source) return;
  const target = (d.target ?? {}) as Record<string, unknown>;
  const splitControl = target.wrapStandard === undefined && target.standardEnvelope === undefined &&
    sizes.length > 1 && (d.vtcControl as { split_994?: boolean } | undefined)?.split_994 === true;
  if (!splitControl && (target.wrapStandard !== true || !source)) return;
  const format = splitControl ? 'sunwise_control' : target.standardEnvelope ?? 'eb65';
  const fields: Field[] = [];
  let pos = 0;
  const add = (length: number, name: string) => {
    if (!length) return;
    fields.push({ fieldIndex: -1 - fields.length, name, offset: pos, length });
    pos += length;
  };
  const payload = source.length / 2;
  if (format === 'eb65') {
    const value = String(target.standardPrefix ?? 'EB65EB65');
    const encoding = target.standardPrefixEncoding ?? 'hex';
    const prefix = encoding === 'ascii' && /^[\x00-\x7f]+$/.test(value)
      ? Array.from(value, c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase()
      : encoding === 'hex' ? packetHex(value.replace(/[:_-]/g, '')) : '';
    if (sizes.length !== 1 || !prefix || !wire.startsWith(prefix) || wire.length !== prefix.length + 16 + source.length ||
        parseInt(wire.slice(prefix.length, prefix.length + 8), 16) !== payload + 8 ||
        wire.slice(prefix.length + 8, -4) !== '0101' + source) return;
    add(prefix.length / 2, '前缀'); add(4, '报文长度'); add(2, '类型'); add(payload, '指令内容'); add(2, '外层校验');
  } else if (format === 'dms_eb90') {
    if (sizes.length !== 1 || !wire.startsWith('EB90EB90') || uint32(wire, 4) !== payload + 24 ||
        wire.slice(16, -8) !== 'AA00010000000100000000005315200000001104' + source) return;
    add(4, '同步字'); add(4, '报文长度'); add(2, '类型'); add(4, '总帧数'); add(4, '帧序号');
    add(2, '保留'); add(8, '总线包头'); add(payload, '指令内容'); add(4, '外层校验');
  } else if (format === 'sunwise_control' || format === 'zlq_eb90') {
    const prefix = format === 'zlq_eb90' ? '001104' : packetHex(target.controlPrefixHex);
    const suffix = format === 'zlq_eb90' ? '' : packetHex(target.controlSuffixHex);
    if ((target.controlPrefixHex && !prefix) || (target.controlSuffixHex && !suffix)) return;
    const data = prefix + source + suffix;
    let cursor = 0;
    for (const [i, length] of sizes.entries()) {
      const frame = wire.slice(pos * 2, (pos + length) * 2);
      const end = cursor + length - 29;
      if (length < 30 || !frame.startsWith('EB90EB90') || uint32(frame, 4) !== length - 8 ||
          uint32(frame, 12) !== sizes.length || uint32(frame, 16) !== i + 1 ||
          (!splitControl && frame.slice(50, -8) !== data.slice(cursor * 2, end * 2))) return;
      add(4, '同步字'); add(4, '报文长度'); add(4, '保留'); add(4, '总帧数'); add(4, '帧序号');
      add(2, '功能号'); add(2, '接口号'); add(1, '部件号');
      if (splitControl) add(length - 29, '数据区');
      else for (const [limit, name] of [[prefix.length / 2, '数据区前缀'], [prefix.length / 2 + payload, '指令内容'], [data.length / 2, '数据区后缀']] as const) {
        const take = Math.max(0, Math.min(end, limit) - cursor);
        add(take, name); cursor += take;
      }
      add(4, '外层校验');
    }
    if (!splitControl && cursor * 2 !== data.length) return;
  }
  return pos * 2 === wire.length ? fields : undefined;
}

export function packetFields(d: Details, wire: string, source: string) {
  const layout = (d.review_layout ?? {}) as Record<string, unknown>;
  const count = typeof d.datagramCount === 'number' && Number.isSafeInteger(d.datagramCount) && d.datagramCount > 0 ? d.datagramCount : 0;
  const sizes = d.datagramSizes ?? layout.datagram_sizes;
  const frames = sizes === undefined ? legacyControlSizes(wire, count, d.vtcControl) : frameSizes(sizes, count, wire.length / 2);
  const combined = !frames && (count > 1 || sizes !== undefined);
  const agrees = layout.datagram_sizes === undefined ||
    (frames && Array.isArray(layout.datagram_sizes) && frames.length === layout.datagram_sizes.length &&
      layout.datagram_sizes.every((size, i) => size === frames[i]));
  let sourceFields = fieldsFor(layout.field_map, source.length / 2);
  if (!sourceFields && d.semantics !== 'full_datagram' && typeof d.bNumber === 'string' &&
      /^\d+$/.test(d.bNumber) && source.startsWith('001101') && source.length > 6) {
    sourceFields = [{ name: 'B 令前缀', offset: 0, length: 3, fieldIndex: 0 },
      { name: 'B 令原码', offset: 3, length: source.length / 2 - 3, fieldIndex: 1 }];
  }
  const wireFields = combined || !agrees ? undefined : fieldsFor(layout.wire_field_map, wire.length / 2) ??
    (wire === source ? sourceFields : legacyWire(d, wire, source, frames ?? [wire.length / 2]));
  return { frames, combined, count, wireFields, sourceFields };
}
