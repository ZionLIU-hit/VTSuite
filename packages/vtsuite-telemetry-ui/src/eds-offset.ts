import type { Definition } from './controller.js';

// Offsets are applied once to the persisted field positions. Packet headers,
// routing, framing, conditions and the runtime decoder retain their own origin.
export function offsetDefinitions(rows: Definition[], previous: number, requested: number) {
  if (![previous, requested].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 65535))
    throw Error('偏置须为 −65535 至 65535 之间的整数字节数');
  if (requested === previous) return rows;
  const delta = requested - previous;
  let count = 0;
  const result = rows.map(row => {
    if (row.isDerived) return row;
    const explicit = Array.isArray(row.positions) && row.positions.length > 0;
    const hasStart = row.streamPosition != null && Number(row.streamPosition) !== -1;
    if (!explicit && !hasStart) return row;
    const shift = (byte: number, span = 1) => {
      const start = Number(byte) + delta;
      if (!Number.isSafeInteger(start) || start < 0 || start + span > 65535) {
        throw Error(String(row.id ?? row.name) + ' 超出报文范围，未应用此偏置');
      }
      return start;
    };
    count++;
    const moved = { ...row };
    if (hasStart) moved.streamPosition = shift(row.streamPosition, Math.max(1, Number(row.declaredLength ?? 1)));
    if (explicit) moved.positions = row.positions.map((p: Definition) => ({ ...p, byteOffset: shift(p.byteOffset) }));
    return moved;
  });
  if (!count) throw Error('没有可调整的物理位置');
  return result;
}

export function edsAddress(field: Definition, offset = 0) {
  if (field.isDerived || field.streamPosition == null || field.streamPosition < 0) return '—';
  const byte = Number(field.streamPosition) - offset;
  return byte < 0 ? '—' : byte + ' D' + (field.streamBit ?? 7);
}
