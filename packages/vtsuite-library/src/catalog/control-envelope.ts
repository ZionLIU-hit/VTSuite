import type { CommunicationEndpoint } from './communication-settings.js';

export const controlHexKeys = ['controlPrefixHex', 'controlSuffixHex'] as const;
export const controlImportLimit = 128;

export function controlHex(value: unknown, key: typeof controlHexKeys[number]): string {
  const hex = typeof value === 'string' ? value.replace(/[\s:_-]/g, '').toUpperCase() : null;
  if (hex === null || hex.length > 512 || !/^(?:[0-9A-F]{2})*$/.test(hex)) {
    const label = key === 'controlPrefixHex' ? '前缀' : '后缀';
    throw Object.assign(Error('主控' + label + '须为完整的 HEX 字节，最多 256 字节。'), { status: 'INVALID_ENVELOPE' });
  }
  return hex;
}

export function validControlDefaults(value: unknown): value is NonNullable<CommunicationEndpoint['controlDefaults']> {
  const valid = (id: unknown, max = 65535) => typeof id === 'number' && Number.isInteger(id) && id >= 0 && id <= max;
  const ids = value as Record<string, unknown>;
  return !!ids && valid(ids.function_id) && valid(ids.interface_id) && valid(ids.unit_id, 255);
}

// The same terminal can have several wire layouts. An address change is still a conflict.
export function controlProfileKey(route: Partial<CommunicationEndpoint>) {
  const ids = route.controlDefaults;
  return JSON.stringify([route.controlNode, route.controlSplit994 ?? ids?.split_994,
    route.controlPrefixHex || '', route.controlSuffixHex || '', ids?.function_id, ids?.interface_id, ids?.unit_id]);
}
