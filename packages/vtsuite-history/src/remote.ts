import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';

const operation = z.enum([
  'sources.list', 'variables.list',
  'query.open', 'query.describe', 'query.page', 'query.plot', 'query.sample', 'query.change', 'query.statistics', 'query.packet', 'query.close',
  'query.replay.open', 'query.replay.seek', 'query.replay.close',
  'query.plotScript',
  'query.export', 'query.report',
  'report.templates.list', 'report.templates.save', 'report.templates.remove',
]);
const args = z.record(z.string(), z.json());
const result = z.object({ status: z.string() }).catchall(z.json());

export const historyRemote: TypertRemoteContribution = {
  package: '@vtsuite/history',
  descriptors: [{
    id: '@vtsuite/history#vtsuiteHistoryUi/request',
    service: 'vtsuiteHistoryUi',
    namespace: 'vtsuiteHistory',
    method: 'request',
    invocation: { kind: 'direct' },
    cancellation: { parameter: 'signal' },
    parameters: [
      { name: 'operation', wire: 'operation', source: 'json', codec: {
        mode: 'strict', typeSymbol: '@vtsuite/history#operation', create: () => operation,
      } },
      { name: 'args', wire: 'args', source: 'json', codec: {
        mode: 'strict', typeSymbol: '@vtsuite/history#args', create: () => args,
      } },
    ],
    result: { mode: 'strict', typeSymbol: '@vtsuite/history#result', create: () => result },
  }],
};

export interface HistoryResult {
  status: string;
  message?: string;
  [key: string]: any;
}

export type HistoryCall = (
  operation: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<HistoryResult>;
