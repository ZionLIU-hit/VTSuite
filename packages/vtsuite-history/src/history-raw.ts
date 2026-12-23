/** Numeric type codes follow TelemetryDataType in tm/core/TelemetryTypes.h. */
const widths = [8, 8, 16, 16, 32, 32, 64, 64, 32, 64, 8, 0, 32, 64, 8, 8, 16, 16, 32, 32, 0];
export interface RawColumn {
  type?: number;
  bitWidth?: number;
}
interface RawSample {
  rawHex?: unknown;
  raw_hex?: unknown;
  raw?: unknown;
  raw_value?: unknown;
  rawValue?: unknown;
}

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function floatBits(value: string, single: boolean): string | undefined {
  const n = Number(value);
  if (!value || !Number.isFinite(single ? Math.fround(n) : n)) return;
  const view = new DataView(new ArrayBuffer(single ? 4 : 8));
  if (single) {
    view.setFloat32(0, n);
    return view.getUint32(0).toString(16).toUpperCase().padStart(8, '0');
  }
  view.setFloat64(0, n);
  return view.getBigUint64(0).toString(16).toUpperCase().padStart(16, '0');
}

/** Logical field bits, independent of the packet's physical byte order.
 * A missing derived value must never be filled from engineering/display. */
export function historyRawText(cell?: RawSample, column?: RawColumn): string {
  if (!cell) return '';
  const hex = text(cell.rawHex) || text(cell.raw_hex);
  const type = column?.type ?? -1;
  const bits = column?.bitWidth ?? 0;
  const width = Number.isInteger(bits) && bits > 0 ? bits : widths[type] || 0;
  const digits = width === 1 ? 1 : width > 0 && width <= 64 ? Math.ceil(width / 8) * 2 : 0;
  if (hex) {
    // Preserve existing prefixes and multi-element representations.
    return /^[0-9a-f]+$/i.test(hex) ? hex.toUpperCase().padStart(digits, '0') : hex;
  }
  const raw = text(cell.raw) || text(cell.raw_value) || text(cell.rawValue);
  if (!raw || !digits) return raw;
  const encode = (item: string) => {
    if (type === 8 || type === 12) return floatBits(item, true);
    if (type === 9 || type === 13) return floatBits(item, false);
    if (!/^[+-]?\d+$/.test(item)) return;
    return BigInt.asUintN(width, BigInt(item)).toString(16).toUpperCase().padStart(digits, '0');
  };
  // The native store serializes arrays as bracketed decimal lists.
  if (type >= 12 && type <= 19) {
    const items = raw.replace(/^\[(.*)\]$/, '$1').split(',').map(item => encode(item.trim()));
    return items.every(Boolean) ? items.join(', ') : raw;
  }
  return encode(raw) ?? raw;
}
