// The bridge carries UI selections and draft edits only. There is deliberately
// no arbitrary method invocation, send, run or recording operation.
export const panelForAction = {
  historyAppend: 'vtsuite-history',
  historyEvent: 'vtsuite-history',
  monitoringReport: 'vtsuite-testing',
  monitoringAdd: 'vtsuite-monitoring',
  testingTelemetry: 'vtsuite-testing',
  testingDestination: 'vtsuite-testing',
  testingCommands: 'vtsuite-testing',
  telemetryBrowse: 'vtsuite-telemetry',
  telemetrySearch: 'vtsuite-telemetry',
  telemetryResource: 'vtsuite-telemetry',
  telecommandResource: 'vtsuite-telecommand',
} as const;
export type WindowAction = keyof typeof panelForAction;
export interface WindowMessage {
  id: string;
  action: WindowAction;
  modelId: string;
  payload: Record<string, any>;
}
export interface WindowReply { id: string; value?: any; error?: string }
export const deliveryTimeout = 15_000;
export const selectionTimeout = 10 * 60_000;
