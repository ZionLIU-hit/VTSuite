import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';

const args = z.record(z.string(), z.json());
const result = z.object({ status: z.string() }).catchall(z.json());
const namespace = 'vtsuiteTesting';
const packageName = '@vtsuite/testing';

export const testingRemote: TypertRemoteContribution = {
  package: packageName,
  descriptors: (['request', 'approvePublication', 'startExecution', 'confirmStep'] as const).map(method => ({
    id: packageName + '#' + namespace + '/' + method,
    service: 'vtsuiteTestingUi',
    namespace,
    method,
    invocation: { kind: 'direct' },
    cancellation: { parameter: 'signal' },
    parameters: [
      { name: 'modelId', wire: 'modelId', source: 'json', codec: { mode: 'strict', typeSymbol: packageName + '#modelId', create: () => z.string() } },
      ...(method === 'request' ? [{ name: 'method', wire: 'method', source: 'json', codec: { mode: 'strict' as const, typeSymbol: packageName + '#method', create: () => z.string() } } as const] : []),
      { name: 'args', wire: 'args', source: 'json', codec: { mode: 'strict', typeSymbol: packageName + '#args', create: () => args } },
    ],
    result: { mode: 'strict', typeSymbol: packageName + '#result', create: () => result },
  })),
};
