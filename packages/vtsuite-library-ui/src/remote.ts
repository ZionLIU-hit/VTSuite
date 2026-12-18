import type { TelemetryFileKind } from './telemetry-file-kind.js';
import type { ResourceKind } from '../../vtsuite-library/src/resource-kinds.js';
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
export function uiResourceId(sourceId: string, relativePath = '') {
  const bytes = new TextEncoder().encode(JSON.stringify([sourceId, relativePath.replaceAll('\\', '/')]));
  return 'vts1.' + btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}
const operationSchema = z.string();
const argsSchema = z.record(z.string(), z.json());
const resultSchema = z.object({ status: z.string() }).catchall(z.json());
/** Explicit official Typert descriptor with strict schemas on both sides of the wire. */
export const libraryRemote: TypertRemoteContribution = {
  package: '@vtsuite/library-ui',
  descriptors: [{
    id: '@vtsuite/library-ui#vtsuiteLibrary/request', service: 'vtsuiteLibraryUi', namespace: 'vtsuiteLibrary', method: 'request',
    invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
    parameters: [
      { name: 'operation', wire: 'operation', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/library-ui#operation', create: () => operationSchema } },
      { name: 'args', wire: 'args', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/library-ui#args', create: () => argsSchema } },
    ],
    result: { mode: 'strict', typeSymbol: '@vtsuite/library-ui#result', create: () => resultSchema },
  }],
};
export interface UiModel { id: string; modelId: string; code: string; name: string; description: string; sourceCount: number; telemetryCategories?: string[]; agentSessionId?: string; rootPath?: string; workspaceId?: string; hasFiles?: boolean; contentUnknown?: boolean }
export interface UiSource { id: string; createdAt?: string; sourceId: string; modelId: string; absolutePath: string; type: 'file' | 'directory'; displayName: string; category: string; tags: string[]; resourceKind?: ResourceKind; telemetryKind?: TelemetryFileKind; telemetryName?: string; documentType?: string; documentValid?: boolean; documentError?: string; exists: boolean; status: string }
export interface UiResource { resourceId: string; filename: string; absolutePath: string; modifiedAt: string; size: number; extension: string }
export interface UiResult { status: string; message?: string; models?: UiModel[]; sources?: UiSource[]; results?: UiResource[]; text?: string; partial?: boolean; reasons?: string[]; modelId?: string; path?: string | null; sessionId?: string; sessions?: { sessionId: string; legacy: boolean }[]; gitStatus?: string; nextOffset?: number | null; [key: string]: unknown }
