import type { Definition } from './controller.js';

export const protocolFormats = [
  ['json', 'JSON'],
  ['xlsx', 'Excel 工作簿（.xlsx）'],
  ['xml', 'XML（协议1127）'],
  ['telemetryProtocol', 'XML（兼容旧版）'],
  ['xls', 'Excel 97–2003（.xls）'],
  ['docx', 'Word（.docx）'],
] as const;
export type ProtocolFormat = typeof protocolFormats[number][0];

export function workbookBatchName(sha: string, now = new Date()) {
  const pad = (v: number) => String(v).padStart(2, '0');
  const stamp = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' +
    pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  return stamp + '_' + (/^[0-9a-f]{64}$/i.test(sha) ? sha.slice(0, 8).toUpperCase() : '短校验');
}

export function formatFromFilename(path: string, current: ProtocolFormat): ProtocolFormat {
  const suffix = path.match(/\.([a-z\d]+)$/i)?.[1].toLowerCase();
  if (suffix === 'xml' && current === 'telemetryProtocol') return current;
  return protocolFormats.find(([key]) => key === suffix)?.[0] ?? current;
}

export function protocolFilename(path: string, format: ProtocolFormat) {
  const suffix = format === 'telemetryProtocol' ? 'xml' : format;
  const base = path.replace(/\.(?:json|xlsx|xml|xls|docx)$/i, '');
  return /[^/\\]$/.test(base) ? base + '.' + suffix : path;
}

// Native conversion edits supersede the imported spelling. Otherwise a
// subsequent spreadsheet export could silently restore the obsolete code.
export function replaceSourceConversion(previous: Definition, next: Definition): Definition {
  if ((!previous.sourceFunction && !previous.sourceCoefficient) ||
      (previous.conversion === next.conversion && previous.signTelemetryId === next.signTelemetryId)) return next;
  const result = { ...next };
  delete result.sourceFunction;
  delete result.sourceCoefficient;
  if (next.satelliteAttributes) {
    const attributes = Object.entries(next.satelliteAttributes).filter(([key]) => !key.startsWith('TmFunc'));
    if (attributes.length) result.satelliteAttributes = Object.fromEntries(attributes);
    else delete result.satelliteAttributes;
  }
  if (previous.availability === 'conversion_unresolved') {
    result.availability = 'available';
    result.enabled = false;
  }
  return result;
}

export function sourceFormula(field: Definition): string {
  const name = String(field.sourceFunction ?? '').trim();
  return name && field.availability === 'conversion_unresolved' ? name + '（无法解析）' : name;
}

// Display only. The native decoder applies the imported scale once.
export function displayFormula(field: Definition): string {
  const source = sourceFormula(field);
  const conversion = field.conversion ?? {};
  const formula = conversion.formula ?? field.formula;
  const scale = conversion.scale ?? field.scale ?? 1;
  const bias = conversion.bias ?? field.bias ?? 0;
  if (/^func0{0,3}7$/i.test(source)) {
    const factor = String(field.sourceCoefficient ?? '').trim() || String(scale);
    const operand = Number.isFinite(Number(factor)) ? factor : `(${factor})`;
    return `raw × ${operand}`;
  }
  if (/^func0{0,3}4$/i.test(source)) return source + ' · 双精度直读';
  if (/^func0{0,3}3$/i.test(source)) return source + ' · 单精度直读';
  if (source) return source;
  if (formula?.expression) return String(formula.expression);
  if (formula?.type === 'Linear') return `raw × ${formula.parameters?.k ?? 1} + ${formula.parameters?.b ?? 0}`;
  if (formula && formula.type !== 'Direct') return formula.type + ': ' + JSON.stringify(formula.parameters ?? {});
  if (conversion.scale === null) return '未配置工程换算';
  if (bias === 0) return scale === 1 ? 'raw' : `raw × ${scale}`;
  return `raw × ${scale} ${bias < 0 ? '-' : '+'} ${Math.abs(bias)}`;
}

export function paddingLabel(mode?: string): string {
  switch (mode) {
    case 'zero_extend_low_16': return '低位补零（16 位）';
    case 'zero_extend_low_8': return '低位补零（8 位）';
    case 'zero_extend_high_16': return '高位补零（16 位）';
    case 'zero_extend_high_8': return '高位补零（8 位）';
    case 'zero_extend_high_bits': return '高位补零（位域）';
    default: return mode ?? '';
  }
}
