import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
const operation = z.enum(['protocol_selection','catalog_edit','scene','injection_formats','vtc_catalog', 'split_store', 'parameter_table', 'status', 'api', 'confirm_send', 'confirm_interface', 'resolve_path', 'pick_path', 'inspect_local_bin', 'import_local_bin', 'protocol_folders', 'bin_folders', 'create_model_protocol', 'prepare_picked_protocol_import', 'commit_picked_protocol_import', 'cancel_picked_protocol_import', 'locate', 'restart', 'vt_policy_get', 'vt_policy_set', 'synchronize']);
const args = z.record(z.string(), z.json()); const result = z.object({ status: z.string() }).catchall(z.json());
export const telecommandRemote: TypertRemoteContribution = {
  package: '@vtsuite/telecommand-ui', descriptors: [{ id: '@vtsuite/telecommand-ui#vtsuiteTc/request', service: 'vtsuiteTelecommandUi', namespace: 'vtsuiteTc', method: 'request', invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
    parameters: [{ name: 'operation', wire: 'operation', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/telecommand-ui#operation', create: () => operation } }, { name: 'args', wire: 'args', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/telecommand-ui#args', create: () => args } }],
    result: { mode: 'strict', typeSymbol: '@vtsuite/telecommand-ui#result', create: () => result },
  }],
};
export interface TcResult { status: string; message?: string; [key: string]: any }
export type TcCall = (operation: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<TcResult>;
