import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
const operation = z.enum(['status', 'api', 'pick_path', 'pick_protocol_source', 'pick_import_protocol', 'pick_save_protocol', 'export_packet_workbooks', 'resolve_path', 'locate', 'restart', 'synchronize', 'pending_pages', 'recover_recordings']);
const args = z.record(z.string(), z.json()), result = z.object({ status: z.string() }).catchall(z.json());
export const telemetryRemote: TypertRemoteContribution = {
  package: '@vtsuite/telemetry-ui', descriptors: [{ id: '@vtsuite/telemetry-ui#vtsuiteTm/request', service: 'vtsuiteTelemetryUi', namespace: 'vtsuiteTm', method: 'request', invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
    parameters: [{ name: 'operation', wire: 'operation', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/telemetry-ui#operation', create: () => operation } }, { name: 'args', wire: 'args', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/telemetry-ui#args', create: () => args } }],
    result: { mode: 'strict', typeSymbol: '@vtsuite/telemetry-ui#result', create: () => result },
  }],
};
export interface TmResult { status: string; message?: string; [key: string]: any }
export type TmCall = (operation: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<TmResult>;
