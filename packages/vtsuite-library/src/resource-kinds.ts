import { fail } from './types.js';

export const RESOURCE_KINDS = ['unspecified', 'tc_protocol', 'tm_protocol', 'command_library', 'test_specification'] as const;
export type ResourceKind = typeof RESOURCE_KINDS[number];
export const COMMAND_CATEGORY = '指令';
export const RESOURCE_CATEGORIES = ['协议与配置', '工程资料', '代码与脚本', '试验数据', '测试细则', COMMAND_CATEGORY] as const;
export const RECORDING_SUBDIRECTORY = 'database';

type RecordingSource = { type: string; category?: string; displayName?: string; absolutePath?: string };

export function experimentDataSource<T extends RecordingSource>(sources: readonly T[], projectRoot?: string): T | undefined {
  const directories = sources.filter(source => source.type === 'directory');
  const pathKey = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  const managed = projectRoot ? pathKey(projectRoot) + '/数据' : '';
  return directories.find(source => managed && source.absolutePath && pathKey(source.absolutePath) === managed)
    ?? directories.find(source => source.category === '试验数据' && source.displayName === '数据')
    ?? directories.find(source => source.category === '试验数据')
    ?? directories.find(source => source.displayName === '数据');
}

export function recordingSubdirectory(value: string, isDataRoot: boolean) {
  const directory = value.replaceAll('\\', '/').replace(/\/+$/, '');
  return isDataRoot && (!directory || directory === '.') ? RECORDING_SUBDIRECTORY : directory;
}

export function isRecordingSidecar(name: string, directory = false) {
  if (directory) return name.toLowerCase() === '.observations-v2';
  return /(?:(?:^|\.)writer\.lock$|\.sqlite(?:-(?:wal|shm|journal)|\.lock-diagnostic\.json)$)/i.test(name);
}

export const RESOURCE_KIND_LABELS: Record<ResourceKind, string> = {
  unspecified: '未分类资料', tc_protocol: '遥控协议', tm_protocol: '遥测协议', command_library: '指令库（BIN）', test_specification: '测试细则',
};
export function parseResourceKind(value: unknown): ResourceKind {
  if (typeof value !== 'string' || !(RESOURCE_KINDS as readonly string[]).includes(value)) fail('INVALID_ARGUMENT', '请选择有效的资料用途。');
  return value as ResourceKind;
}
export function sourceResourceKind(source: { resourceKind?: ResourceKind; tags?: string[] }): ResourceKind {
  if (source.resourceKind !== undefined) return source.resourceKind;
  // Older Runtime-produced BINs already carry explicit producer metadata.
  // General JSON/XML files and the default 协议 folder are never inferred.
  return source.tags?.includes('Runtime 产物') && source.tags.includes('BIN') ? 'command_library' : 'unspecified';
}

export function isProtocolDirectory(source: { type: string; category?: string; resourceKind?: ResourceKind }, kind: 'tc_protocol' | 'tm_protocol') {
  return source.type === 'directory' && (source.resourceKind === kind
    || (sourceResourceKind(source) === 'unspecified' && source.category === '协议与配置'));
}

export function isGeneratedBin(source: { type?: string; resourceKind?: ResourceKind; tags?: string[] }) {
  return source.type === 'file' && sourceResourceKind(source) === 'command_library'
    && !!source.tags?.includes('Runtime 产物') && source.tags.includes('BIN');
}

export function resourceCategory(source: Parameters<typeof isGeneratedBin>[0] & { category: string }) {
  if (source.category === '试验数据' && sourceResourceKind(source) === 'test_specification') return '测试细则';
  return source.category === '协议与配置' && sourceResourceKind(source) === 'command_library'
    ? COMMAND_CATEGORY : source.category || '工程资料';
}

export function categoryPaths(categories: readonly string[]) {
  return [...new Set(categories.filter(Boolean).flatMap(category => {
    const parts = category.split('/');
    return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
  }).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}
export const projectFolders = [
  ['协议', '协议与配置'], ['工程资料', '工程资料'], ['代码', '代码与脚本'], ['数据', '试验数据'],
  ['测试细则', '测试细则'], [COMMAND_CATEGORY, COMMAND_CATEGORY],
] as const;
