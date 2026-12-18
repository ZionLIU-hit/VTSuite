import type { ResourceKind } from './resource-kinds.js';
export interface Model {
  id: string; code: string; name: string; description: string; createdAt: string; updatedAt: string;
  agentSessionId?: string;
  rootPath?: string;
  workspaceId?: string;
  agentSessionIds?: string[];
  telemetryCategories?: string[];
}
export interface Source {
  id: string; modelId: string; type: 'file' | 'directory'; absolutePath: string;
  displayName: string; category: string; tags: string[]; resourceKind?: ResourceKind; previousBinPath?: string; createdAt: string; updatedAt: string;
}
export interface Catalog { schemaVersion: 1; models: Model[]; sources: Source[]; revokedSessionIds?: string[]; revokedWorkspaceIds?: string[] }
export interface Resource {
  resourceId: string; sourceId: string; modelId: string; filename: string; relativePath: string;
  absolutePath: string; extension: string; size: number; modifiedAt: string; exists: boolean;
}
export type Result = { status: string; [key: string]: unknown };
export class LibraryError extends Error {
  constructor(public status: string, message: string) { super(message); }
}
export function fail(status: string, message: string): never { throw new LibraryError(status, message); }
export function checkSignal(signal: AbortSignal) {
  if (signal.aborted) fail('CANCELLED', '操作已取消。');
}
export function errorResult(error: unknown, signal?: AbortSignal): Result {
  if (signal?.aborted) return { status: 'CANCELLED', message: '操作已取消。' };
  if (error instanceof LibraryError) return { status: error.status, message: error.message };
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') return { status: 'PERMISSION_DENIED', message: 'Host 无权访问此文件或登记数据。' };
  if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'NOT_FOUND', message: '文件已删除或移动。' };
  return { status: 'READ_FAILED', message: error instanceof Error ? error.message : '操作失败。' };
}
export function text(value: unknown, field: string, required = false, max = 2048): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail('INVALID_ARGUMENT', `${field} 必须是${required ? '非空' : ''}字符串（最多 ${max} 字符）。`);
  return value.trim();
}
export function tags(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) fail('INVALID_ARGUMENT', 'tags 必须是最多 32 项的字符串数组。');
  return value.map(v => text(v, 'tag', true, 128));
}
export function integer(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_ARGUMENT', `${field} 必须是 ${min} 到 ${max} 的整数。`);
  return value;
}
