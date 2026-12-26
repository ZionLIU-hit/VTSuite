import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { tcFixture } from './tc-fixtures.js';
import { createServices, createTools } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { createTelecommandTools } from '../packages/vtsuite-telecommand/src/tools.js';

export async function setup() {
  const f = await tcFixture(), signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(f.root, 'tool-library/catalog.json') });
  const model = await library.catalog.create({ name: '工具型号甲' }, signal), other = await library.catalog.create({ name: '工具型号乙' }, signal);
  const modelRoot = path.join(f.root, 'tool-library/model-a'), otherRoot = path.join(f.root, 'tool-library/model-b');
  await mkdir(modelRoot, { recursive: true }); await mkdir(otherRoot, { recursive: true });
  await library.catalog.change(signal, data => {
    data.models.find(row => row.id === model.id)!.rootPath = modelRoot;
    data.models.find(row => row.id === other.id)!.rootPath = otherRoot;
  });
  await library.catalog.bindSession(model.id, 'session-tool-a', signal); await library.catalog.bindSession(other.id, 'session-tool-b', signal);
  const source = await library.catalog.register({ modelId: model.id, path: f.protocolPath, resourceKind: 'tc_protocol', category: '协议与配置' }, signal);
  const foreign = await library.catalog.register({ modelId: other.id, path: f.protocolPath, resourceKind: 'tc_protocol', category: '协议与配置' }, signal);
  const service = new TelecommandService(f.manager, library, new EventsService(f.manager, library)); await service.initialize();
  const tools = createTelecommandTools(service);
  const run = (name: string, args: Record<string, unknown> = {}, actor = 'session-tool-a', executionSignal = signal) => tools.find(t => t.name === 'vtsuite_tc_' + name)!.execute(args, { signal: executionSignal, agent: { id: actor } } as never) as Promise<Record<string, any>>;
  return { ...f, library, model, other, source, foreign, service, tools, run, signal, protocol: resourceId(source.id, ''), async dispose() { await service.dispose(); await f.dispose(); } };
}
async function configureSimulation(f: Awaited<ReturnType<typeof setup>>, port = 50321) {
  const { communications } = f.service;
  const current = await communications.get(f.model.id, f.signal);
  assert.equal(current.settings!.routes?.length ?? 0, 0);
  const catalog = {
    endpoints: [port, port === 50322 ? 50323 : 50322].map((port, i) => ({
      id: randomUUID(), name: '合成接口' + (i + 1), mode: 'simulation', enabled: true, host: '127.0.0.1', port,
    })),
    envelopes: [{ id: randomUUID(), name: '直发', wrapStandard: false }],
  };
  const saved = await communications.changeSplit(f.model.id, catalog, current.settings!.revision, true, [], f.signal);
  assert.equal(saved.status, 'OK');
  const route = saved.settings!.routes!.find(r => r.port === port)!;
  return { interfaceId: route.interfaceId, interfaceRevision: saved.settings!.revision };
}

test('25 default tools call real Native TC, register artifacts in the original Catalog and preserve all 11 library tools', async () => {
  const f = await setup();
  try {
    assert.equal(f.tools.find(tool => tool.name === 'vtsuite_tc_runtime_status')?.isConcurrencySafe?.({}), true);
    assert.notEqual(f.tools.find(tool => tool.name === 'vtsuite_tc_send_prepare')?.isConcurrencySafe?.({}), true);
    assert.equal(f.tools.length, 25); assert.ok(!f.tools.some(tool => tool.name === 'vtsuite_tc_send_confirm')); const libraryTools = createTools(f.library); assert.equal(libraryTools.length, 11); assert.equal(new Set([...libraryTools, ...f.tools].map(t => t.name)).size, 36);
    const q = { protocolResourceId: f.protocol, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 2 } };
    assert.equal((await f.run('runtime_status')).status, 'OK');
    assert.ok((await f.run('protocol_list')).protocols.length);
    assert.equal((await f.run('protocol_describe', q)).commandCount, 1);
    assert.equal((await f.run('command_search', { ...q, query: '测试' })).commands.length, 1);
    assert.equal((await f.run('command_describe', q)).fieldCount, 2);
    const preview = await f.run('command_preview', q); assert.equal(preview.status, 'OK'); assert.match(preview.payloadHash, /^[a-f0-9]{64}$/);
    const generated = await f.run('command_generate', q); assert.equal(generated.status, 'OK'); const artifact = generated.artifacts[0]; assert.ok(artifact.sourceId); assert.ok(artifact.resourceId.startsWith('vts1.'));
    const data = await f.library.catalog.load(f.signal); assert.ok(data.sources.some(s => s.id === artifact.sourceId && s.modelId === f.model.id && s.absolutePath === artifact.path));
    const listed = await f.run('bin_list'); assert.ok(listed.items.some((r: any) => r.resourceId === artifact.resourceId));
    assert.equal((await f.run('bin_describe', { resourceId: artifact.resourceId })).status, 'OK');
    assert.equal((await f.run('bin_metadata', { resourceId: artifact.resourceId, operation: 'get' })).metadata.targetType, 'standard');
    assert.equal((await f.run('bin_metadata', { resourceId: artifact.resourceId, operation: 'update', metadata: { targetType: 'dynamics', payloadSemantics: 'full_datagram' } })).metadata.targetType, 'dynamics');
    assert.equal((await f.run('interface', { operation: 'list' })).interfaces.length, 0);
    await configureSimulation(f);
    assert.equal((await f.run('interface', { operation: 'list' })).interfaces.length, 2);
    assert.equal((await f.run('bin_read', { resourceId: artifact.resourceId })).hex, preview.hex);
    assert.equal((await f.run('bin_verify', { resourceId: artifact.resourceId })).payloadHash, preview.payloadHash);
    const decoded = await f.run('bin_decode', { resourceId: artifact.resourceId, protocolResourceId: f.protocol }); assert.equal(decoded.decoded.candidate_count, 1);
    const definitions = JSON.parse(await readFile(f.protocolPath, 'utf8')); definitions.commands.push({ command_id: 'MEM-WRITE', name: '内存修改', generator_type: 'memory_write', target_type: 'standard', format: { packet_id: '16 01', packet_control: 'C0 00', packet_type: '16' }, parameters: [] }); await writeFile(f.protocolPath, JSON.stringify(definitions));
    assert.equal((await f.run('protocol_describe', { protocolResourceId: f.protocol, reload: true })).commandCount, 2);
    const firmwarePath = path.join(f.resources, 'tool-fixture.elf'); await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', firmwarePath); const firmware = await f.library.catalog.register({ modelId: f.model.id, path: firmwarePath }, f.signal); const firmwareResourceId = resourceId(firmware.id, '');
    const symbols = await f.run('symbol_search', { firmwareResourceId, query: 'NavSensorCalib.theta0_sum[0]' }); assert.equal(symbols.status, 'OK'); assert.ok(symbols.symbols.length);
    const memory = await f.run('memory_preview', { protocolResourceId: f.protocol, firmwareResourceId, operation: 'write', commandId: 'MEM-WRITE', qualifiedName: 'NavSensorCalib.theta0_sum[0]', value: 17 }); assert.equal(memory.status, 'OK'); assert.equal(memory.sent, false);
    assert.ok((await f.run('event_query')).events.every((e: any) => e.modelId === f.model.id));
  } finally { await f.dispose(); }
});
async function verifyAgentAuthorization(port: number) {
  const f = await setup();
  try {
    assert.equal((await f.run('runtime_status', {}, 'unbound-session')).status, 'MODEL_CONTEXT_REQUIRED');
    assert.equal((await f.run('protocol_list', { modelId: f.other.id })).status, 'MODEL_SCOPE_DENIED');
    assert.equal((await f.run('protocol_describe', { protocolResourceId: resourceId(f.foreign.id, '') })).status, 'MODEL_SCOPE_DENIED');
    const q = { protocolResourceId: f.protocol, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 2 } };
    const route = await configureSimulation(f, port);
    const describe = () => f.service.forModel('tc.interface.describe', { modelId: f.model.id, interfaceId: route.interfaceId }, f.signal);
    const configuration = await describe();
    assert.equal((configuration.configuration as { port: number }).port, port);
    assert.equal((await f.run('interface', { operation: 'update', configuration: { mode: 'real', host: '127.0.0.1', port }, approved: true, operatorProof: 'forged' })).status, 'HUMAN_APPROVAL_REQUIRED');
    assert.deepEqual((await describe()).configuration, configuration.configuration);
    const requestId = randomUUID(), prepared = await f.run('send_prepare', { ...q, ...route, requestId, runId: 'future-run-reference', stepId: 'future-step-reference', scope: { modelId: f.other.id, actor: { kind: 'ui' } } }); assert.equal(prepared.status, 'PENDING_AUTH'); assert.equal(prepared.request.modelId, f.model.id);
    await assert.rejects(f.service.forAgent('tc.send.confirm', { requestId, bindingMessage: prepared.request.bindingMessage, decision: 'approve', approved: true, operatorProof: 'forged' }, 'session-tool-a', f.signal), { code: 'OPERATOR_ONLY' });
    const denied = await f.service.confirmForOperator({ modelId: f.model.id, requestId, bindingMessage: prepared.request.bindingMessage, decision: 'deny' }, f.signal); assert.equal(denied.status, 'AUTH_REJECTED');
    const cancelId = randomUUID(); await f.run('send_prepare', { ...q, ...route, requestId: cancelId }); assert.equal((await f.run('command_abort', { requestId: cancelId })).request.state, 'CANCELLED');
    const aborted = new AbortController(); aborted.abort(); assert.equal((await f.run('command_preview', q, 'session-tool-a', aborted.signal)).status, 'REQUEST_CANCELLED');
    const events = await f.run('event_query'); assert.ok(events.events.some((e: any) => e.type === 'tc.send.authorization' && e.status === 'AUTH_REJECTED' && e.runId === 'future-run-reference' && e.stepId === 'future-step-reference'));
    assert.ok(events.events.every((e: any) => e.type !== 'tc.send.udpWritten' && e.type !== 'tc.send.failed' && e.status !== 'AUTH_CONFIRMED'));
    assert.equal((await f.run('send_status', { requestId })).request.state, 'AUTH_REJECTED');
  } finally { await f.dispose(); }
}

test('Agent context cannot override model/source/operator; prepare/confirm/abort remain audited and cannot physically send',
  () => verifyAgentAuthorization(50321));

test('UDP loopback observes no packets on rejected or cancelled Agent sends', { skip: process.env.VTSUITE_SKIP_UDP === '1' }, async () => {
  const receiver = createSocket('udp4'), packets: Buffer[] = [];
  receiver.on('message', data => packets.push(data));
  try {
    await new Promise<void>(resolve => receiver.bind(0, '127.0.0.1', resolve));
    await verifyAgentAuthorization(receiver.address().port);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(packets.length, 0);
  } finally { receiver.close(); }
});
