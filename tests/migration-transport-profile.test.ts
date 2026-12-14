import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { tcFixture } from './tc-fixtures.js';

const signal = () => new AbortController().signal;
function expectedStandardWrapper(prefix: Buffer, payload: Buffer) {
  const header = Buffer.concat([prefix, Buffer.alloc(4), Buffer.from([0x01, 0x01]), payload]);
  let sum = 0; for (const byte of header) sum = (sum + byte) & 0xffff;
  const length = Buffer.alloc(4); length.writeUInt32BE(payload.length + 8);
  const checksum = Buffer.alloc(2); checksum.writeUInt16BE(sum);
  return Buffer.concat([prefix, length, Buffer.from([0x01, 0x01]), payload, checksum]);
}

test('model-root interface settings flow through Host and Native Runtime to a real loopback datagram', async t => {
  const f = await tcFixture(), root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-migration-transport-'));
  const receiver = createSocket('udp4'); const packets: Buffer[] = []; receiver.on('message', bytes => packets.push(bytes));
  await new Promise<void>(resolve => receiver.bind(0, '127.0.0.1', resolve));
  const signalValue = signal();
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  let workspaces = 0; library.project.runtime = { createWorkspace: async () => ({ workspaceId: `migration-transport-${++workspaces}` }), sessionWorkspace: async () => undefined };
  const modelRoot = path.join(root, 'model'); await mkdir(modelRoot, { recursive: true });
  const model = await library.catalog.create({ name: '接口传输验收型号' }, signalValue);
  await library.catalog.change(signalValue, data => { data.models.find(item => item.id === model.id)!.rootPath = modelRoot; });
  const protocol = await library.catalog.register({ modelId: model.id, path: f.protocolPath, resourceKind: 'tc_protocol', category: '协议与配置' }, signalValue);
  const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library));
  await service.initialize();
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel(method, { modelId: model.id, ...args }, signalValue);
  t.after(async () => { receiver.close(); await service.dispose(); await f.dispose(); await rm(root, { recursive: true, force: true }); });

  const first = await call('tc.interface.list'); assert.equal(first.status, 'OK'); assert.equal(first.persisted, true);
  const configPath = path.join(modelRoot, '.vtsuite', 'communications.json');
  const initialBytes = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(initialBytes.schemaVersion, 1); assert.equal(initialBytes.standard.mode, 'simulation');
  assert.equal(initialBytes.standard.maxDatagramBytes, undefined); assert.equal(initialBytes.allowReal, undefined);

  const resource = resourceId(protocol.id, '');
  const command = await call('tc.command.preview', { protocolResourceId: resource, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 513 } });
  const udpPort = (receiver.address() as any).port;
  const firstInterfaces = first.interfaces as any[];
  const hexPrefix = { ...firstInterfaces[0].configuration, host: '127.0.0.1', port: udpPort, mode: 'simulation', enabled: true, wrapStandard: true, standardEnvelope: 'eb65', standardPrefixEncoding: 'hex', standardPrefix: 'AA77' };
  const hexSaved = await call('tc.interface.update', { targetType: 'standard', configuration: hexPrefix, expectedRevision: first.revision });
  assert.equal(hexSaved.status, 'OK'); assert.equal(hexSaved.persisted, true);
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).standard.maxDatagramBytes, undefined);
  const live = await call('tc.interface.list'), liveInterfaces = live.interfaces as any[]; assert.equal(liveInterfaces[0].configuration.standardPrefix, 'AA77');

  const prepared = await call('tc.send.prepare', { requestId: randomUUID(), protocolResourceId: resource, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 513 } });
  assert.equal(prepared.status, 'PENDING_AUTH');
  const allowed = await service.confirmForOperator({ modelId: model.id, requestId: (prepared.request as any).requestId, bindingMessage: (prepared.request as any).bindingMessage, decision: 'approve' }, signalValue);
  assert.equal(allowed.status, 'LOCAL_UDP_WRITTEN'); await new Promise(resolve => setTimeout(resolve, 35));
  const payload = Buffer.from(String(command.hex).replaceAll(' ', ''), 'hex');
  assert.deepEqual(packets[0], expectedStandardWrapper(Buffer.from('AA77', 'hex'), payload));
  const events = await service.events.forModel('query', { modelId: model.id, type: 'tc.send.udpWritten' }, signalValue) as Record<string, any>, eventRows = events.events as any[];
  assert.equal(eventRows.length, 1); assert.equal(eventRows[0].details.deviceResult, 'UNKNOWN');

  const asciiSaved = await call('tc.interface.update', { targetType: 'standard', expectedRevision: live.revision, configuration: { ...liveInterfaces[0].configuration, host: '127.0.0.1', port: udpPort, mode: 'simulation', enabled: true, wrapStandard: true, standardPrefixEncoding: 'ascii', standardPrefix: 'ABK9999' } });
  assert.equal(asciiSaved.status, 'OK');
  const asciiPrepared = await call('tc.send.prepare', { requestId: randomUUID(), protocolResourceId: resource, commandId: 'TC-DEMO', parameters: { Mode: 0, Value: 7 } });
  const asciiPayload = Buffer.from(String((await call('tc.command.preview', { protocolResourceId: resource, commandId: 'TC-DEMO', parameters: { Mode: 0, Value: 7 } })).hex).replaceAll(' ', ''), 'hex');
  const asciiSent = await service.confirmForOperator({ modelId: model.id, requestId: (asciiPrepared.request as any).requestId, bindingMessage: (asciiPrepared.request as any).bindingMessage, decision: 'approve' }, signalValue);
  assert.equal(asciiSent.status, 'LOCAL_UDP_WRITTEN'); await new Promise(resolve => setTimeout(resolve, 35));
  assert.deepEqual(packets[1], expectedStandardWrapper(Buffer.from('ABK9999', 'ascii'), asciiPayload));

  const binaryPath = path.join(modelRoot, 'complete-wire.bin'); const wire = Buffer.from([0xEB, 0x65, 1, 2, 3]); await writeFile(binaryPath, wire);
  const binary = await library.catalog.register({ modelId: model.id, path: binaryPath, resourceKind: 'command_library', category: '协议与配置' }, signalValue);
  const binId = resourceId(binary.id, '');
  await call('tc.bin.metadata.update', { resourceId: binId, metadata: { targetType: 'standard', payloadSemantics: 'full_datagram' } });
  const rawPrepared = await call('tc.send.prepare', { requestId: randomUUID(), resourceId: binId });
  const rawSent = await service.confirmForOperator({ modelId: model.id, requestId: (rawPrepared.request as any).requestId, bindingMessage: (rawPrepared.request as any).bindingMessage, decision: 'approve' }, signalValue);
  assert.equal(rawSent.status, 'LOCAL_UDP_WRITTEN'); await new Promise(resolve => setTimeout(resolve, 35));
  assert.deepEqual(packets[2], wire, 'full_datagram BIN bytes are transmitted without a second outer wrapper');

  const stale = await call('tc.send.prepare', { requestId: randomUUID(), protocolResourceId: resource, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 9 } });
  const latest = await call('tc.interface.list');
  const latestInterfaces = latest.interfaces as any[];
  const next = await call('tc.interface.update', { targetType: 'standard', expectedRevision: latest.revision, configuration: { ...latestInterfaces[0].configuration, standardPrefix: 'CAFE' } });
  assert.equal(next.status, 'OK');
  await assert.rejects(service.confirmForOperator({ modelId: model.id, requestId: (stale.request as any).requestId, bindingMessage: (stale.request as any).bindingMessage, decision: 'approve' }, signalValue), (error: any) => error.code === 'INTERFACE_CHANGED');
  assert.equal(packets.length, 3, 'stale authorization must not reach the UDP socket');

  await f.manager.restart();
  const recovered = await call('tc.interface.list'); assert.equal((recovered.interfaces as any[])[0].configuration.standardPrefix, 'CAFE');
  assert.equal(recovered.realSendingAllowed, false, 'Profile real-send permission is separate from model-root interface settings');
  const finalBytes = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(finalBytes.standard.standardPrefix, 'CAFE'); assert.equal(finalBytes.allowReal, undefined); assert.equal(finalBytes.standard.maxDatagramBytes, undefined);
});
