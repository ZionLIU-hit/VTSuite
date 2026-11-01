import { fail } from './types.js';

export const RESOURCE_KINDS = ['unspecified', 'tc_protocol', 'tm_protocol', 'command_library'] as const;
export type ResourceKind = typeof RESOURCE_KINDS[number];
export const RESOURCE_KIND_LABELS: Record<ResourceKind, string> = {
  unspecified: '未分类资料', tc_protocol: '遥控协议', tm_protocol: '遥测协议', command_library: '指令库（BIN）',
};
export function parseResourceKind(value: unknown): ResourceKind {
  if (typeof value !== 'string' || !(RESOURCE_KINDS as readonly string[]).includes(value)) fail('INVALID_ARGUMENT', '资料用途必须为未分类资料、遥控协议、遥测协议或指令库。');
  return value as ResourceKind;
}
export function sourceResourceKind(source: { resourceKind?: ResourceKind; tags?: string[] }): ResourceKind {
  if (source.resourceKind !== undefined) return source.resourceKind;
  // Older Runtime-produced BINs already carry explicit producer metadata.
  // General JSON/XML files and the default 协议 folder are never inferred.
  return source.tags?.includes('Runtime 产物') && source.tags.includes('BIN') ? 'command_library' : 'unspecified';
}
