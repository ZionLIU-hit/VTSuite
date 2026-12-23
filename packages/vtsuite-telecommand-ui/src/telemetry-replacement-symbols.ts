import { compileReplacement, type ReplacementRow } from './telemetry-replacement.js';

// The firmware service returns a hex address (including 0x), and a decimal size.
export function replacementSymbol(symbol: Record<string, unknown>) {
  const variable = String(symbol.qualified_name || symbol.name || '—');
  const dataType = String(symbol.type_name || symbol.type || '—');
  const raw = String(symbol.address ?? '').trim().replace(/^0x/i, '');
  const length = String(symbol.size ?? '');
  const address = raw.toUpperCase().padStart(8, '0');
  const issue = !symbol.fixed_address ? '无固定地址' : !symbol.readable ? '不可读'
    : !/^[a-f\d]+$/i.test(raw) || parseInt(raw, 16) > 0xffffffff ? '地址越界'
    : !/^\d+$/.test(length) || Number(length) < 1 || Number(length) > 0x7fffffff ? '长度越界' : '';
  const row: ReplacementRow = { variable, dataType, address: issue ? address : address.slice(-8), length, offset: '' };
  return { row, issue };
}

export function removeReplacementRow<T extends ReplacementRow>(rows: T[], index: number) {
  const remaining = rows.filter((_, i) => i !== index);
  // A former second row needs a stable starting offset when promoted to the first row.
  if (index === 0 && remaining[0] && !remaining[0].offset.trim()) {
    const offset = compileReplacement(rows.slice(0, 2)).parts[1].offset;
    remaining[0] = { ...remaining[0], offset: String(offset ?? '') };
  }
  return remaining;
}

// Dropping firmware rows must not shift manually entered addresses to
// a different position in the telemetry packet.
export function retainManualReplacements<T extends ReplacementRow>(rows: T[]) {
  const { parts } = compileReplacement(rows);
  const kept: T[] = [];
  rows.forEach((row, i) => {
    if (row.variable) return;
    if (parts[i].automatic && rows[i - 1]?.variable)
      kept.push({ ...row, offset: String(parts[i].offset ?? '') });
    else kept.push(row);
  });
  return kept;
}
