import { randomUUID } from 'node:crypto';

export function newTelemetryProtocol(input: { protocolId?: string; protocolName: string }) {
  return { schemaVersion: '2.0', protocolId: input.protocolId || randomUUID(), protocolName: input.protocolName || '新遥测协议', version: '1.0', createdAt: new Date().toISOString(), telemetry: [] };
}
