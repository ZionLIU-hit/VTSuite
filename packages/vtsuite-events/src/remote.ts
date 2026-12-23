import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
const op = z.enum(['query', 'describe', 'subscribe', 'clear', 'export.options', 'export.resolve', 'export', 'run.names']);
const args = z.record(z.string(), z.json()); const result = z.object({ status: z.string() }).catchall(z.json());
export const eventsRemote: TypertRemoteContribution = {
  package: '@vtsuite/events', descriptors: [{ id: '@vtsuite/events#vtsuiteEvents/request', service: 'vtsuiteEventsUi', namespace: 'vtsuiteEvents', method: 'request', invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
    parameters: [{ name: 'operation', wire: 'operation', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/events#operation', create: () => op } }, { name: 'args', wire: 'args', source: 'json', codec: { mode: 'strict', typeSymbol: '@vtsuite/events#args', create: () => args } }],
    result: { mode: 'strict', typeSymbol: '@vtsuite/events#result', create: () => result },
  }],
};
