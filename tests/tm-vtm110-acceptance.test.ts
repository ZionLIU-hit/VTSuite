import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId as encodeResourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';
import { definitionReferences } from '../packages/vtsuite-telemetry-ui/src/controller.js';

const runtime = path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe');

function protocol(id: string, position: number) {
  return {
    schemaVersion: '2.0', protocolId: id, protocolName: id,
    telemetryModel: {
      schemaVersion: '1.0', offsetBase: 'payload_start',
      datagramFraming: { lengthPrefix16: true, markerLength32: true, concatenatedPackets: true },
      templates: [{ id: 'common', payload: { offsetBit: 48 }, fields: [
        { id: 'apid', role: 'packet_identifier', startBit: 0, width: 16, byteOrder: 'BigEndian' },
        { id: 'length', role: 'packet_length', startBit: 32, width: 16, byteOrder: 'BigEndian', lengthInterpretation: 'data_bytes_minus_one' },
      ] }],
      packets: [{ id: 'packet', name: '遥测分包', templateId: 'common',
        match: [{ fieldId: 'apid', value: '0x0610' }] }],
    },
    telemetry: [{ id: 'VALUE', name: '测量值', dataType: 'UInt8', streamPosition: position,
      declaredLength: 1, packetBindings: [{ packetId: 'packet' }] }],
  };
}

function frame(value: number, position: number, marker: boolean) {
  const bytes = Buffer.alloc(9);
  bytes.writeUInt16BE(0x0610);
  bytes.writeUInt16BE(bytes.length - 7, 4);
  bytes[6 + position] = value;
  if (!marker) return bytes;
  const header = Buffer.from('FEFEFEFE00000000', 'hex');
  header.writeUInt32LE(bytes.length + header.length, 4);
  return Buffer.concat([header, bytes]);
}

const close = (socket: Socket) => new Promise<void>(resolve => socket.close(() => resolve()));
async function awaitStatus<T>(read: () => Promise<T>, accept: (status: T) => boolean): Promise<T> {
  const deadline = performance.now() + 10_000;
  do {
    const status = await read();
    if (accept(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 30));
  } while (performance.now() < deadline);
  throw new Error('未观察到预期的 UDP 或当前值状态');
}

test('five physical receivers isolate the same APID and capture one rejected datagram on the selected receiver', async () => {
  const root = path.resolve('.local/tests/tm-110-multiport', randomUUID());
  await mkdir(root, { recursive: true });
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '五路遥测回环' }, signal);
  await library.catalog.change(signal, catalog => { catalog.models.find(item => item.id === model.id)!.rootPath = root; });
  await library.catalog.bindSession(model.id, 'tm-110-five-receivers', signal);
  const directory = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol' }, signal);
  const setPath = path.join(root, 'five-receivers.protocol-set.json');
  const original = JSON.stringify({
    documentType: 'vtm.protocol-set', schemaVersion: '1.0', protocolSetId: 'set-5',
    protocolSetName: '相同 APID 分源',
    sources: ['A', 'B'].map((sourceId, index) => ({ sourceId, groupName: sourceId,
      originalFilename: sourceId + '.json', protocol: protocol(sourceId, index) })),
  }, null, 2);
  await writeFile(setPath, original);
  const registered = await library.catalog.register({ modelId: model.id, path: setPath, resourceKind: 'tm_protocol' }, signal);
  const resourceId = encodeResourceId(registered.id, '');
  const manager = new RuntimeManager({ executable: runtime, stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library);
  const sender = createSocket('udp4');
  const call = (method: string, args: Record<string, unknown> = {}) =>
    service.forModel('tm.' + method, { modelId: model.id, resourceId, ...args }, signal) as Promise<Record<string, any>>;
  const definitions = createTelemetryTools(service, async () => true);
  const agent = (name: string, args: Record<string, unknown>) =>
    definitions.find(tool => tool.name === 'vtsuite_tm_' + name)!.execute(args, {
      signal, agent: { id: 'tm-110-five-receivers' },
    } as never) as Promise<Record<string, any>>;
  const reference = (sourceId: string) => ({ sourceId, packetId: 'packet', telemetryId: 'VALUE' });
  const send = (packet: Buffer, port: number) => new Promise<void>((resolve, reject) => {
    sender.send(packet, port, '127.0.0.1', error => error ? reject(error) : resolve());
  });
  try {
    await service.initialize();
    const sockets = Array.from({ length: 5 }, () => createSocket('udp4'));
    const ports: number[] = [];
    try {
      for (const socket of sockets) {
        await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
        ports.push(socket.address().port);
      }
    } finally {
      for (const socket of sockets) await close(socket);
    }

    // The protocol set is registered but has never been activated.
    for (const [i, port] of ports.entries()) {
      const list = await call('source.list');
      const configured = await call('source.configure', {
        expectedRevision: list.revision,
        configuration: {
          id: 'port-' + i, name: '通道 ' + i, listenAddress: '127.0.0.1', port,
          enabled: true, shareAddress: false, protocolResourceId: resourceId,
          protocolSourceIds: [i === 1 ? 'B' : 'A'],
        },
      });
      assert.equal(configured.status, 'OK', JSON.stringify(configured));
    }

    const opened = await call('protocol.open');
    assert.equal(opened.total, 2);
    const visibleRefs = opened.definitions.flatMap(definitionReferences);
    assert.deepEqual(visibleRefs, [reference('A'), reference('B')]);
    assert.ok(!JSON.stringify(opened.definitions).includes('__vtm_source_'));
    const listed = await call('telemetry.search', { query: 'VALUE' });
    assert.deepEqual(listed.items.map((item: any) => item.identity), [reference('A'), reference('B')]);
    assert.equal((await readFile(setPath, 'utf8')), original, '读取不应写回内部生成的身份');

    for (let i = 0; i < ports.length; ++i) {
      const started = await call('source.start', { configurationId: 'port-' + i, recordingSourceId: directory.id });
      assert.equal(started.status, 'OK', JSON.stringify(started));
    }
    await awaitStatus(() => call('source.status'), s => s.receivers?.filter((r: any) => r.running).length === 5);
    await send(frame(17, 0, true), ports[0]);
    await send(frame(99, 1, false), ports[1]);

    const values = () => agent('current_values', { protocolResourceId: resourceId, references: visibleRefs });
    const rows = await awaitStatus(values, result => result.items?.some((r: any) => r.rawValue === '17') &&
      result.items?.some((r: any) => r.rawValue === '99'));
    const lookup = (result: Record<string, any>, source: string) =>
      result.items.find((row: any) => row.identity.sourceId === source);
    assert.deepEqual(lookup(rows, 'A').identity, reference('A'));
    assert.deepEqual(lookup(rows, 'B').identity, reference('B'));
    assert.equal(lookup(rows, 'A').engineeringValue, '17');
    assert.equal(lookup(rows, 'B').engineeringValue, '99');
    assert.equal(lookup(rows, 'A').quality, 'VALID');
    assert.equal(lookup(rows, 'B').quality, 'VALID');

    await call('source.stop', { configurationId: 'port-1' });
    await send(frame(18, 0, false), ports[0]);
    const uninterrupted = await awaitStatus(values, result => lookup(result, 'A')?.rawValue === '18');
    assert.deepEqual(lookup(uninterrupted, 'B'), lookup(rows, 'B'));
    assert.ok(BigInt(lookup(uninterrupted, 'A').updateSequence) > BigInt(lookup(rows, 'A').updateSequence));

    await call('source.start', { configurationId: 'port-1', recordingSourceId: directory.id });
    await send(frame(100, 1, true), ports[1]);
    const restored = await awaitStatus(values, result => lookup(result, 'B')?.rawValue === '100');
    assert.deepEqual(lookup(restored, 'A'), lookup(uninterrupted, 'A'));

    await send(frame(19, 0, false), ports[4]);
    const sharedSource = await awaitStatus(values, result => lookup(result, 'A')?.rawValue === '19');
    assert.deepEqual(lookup(sharedSource, 'B'), lookup(restored, 'B'));
    assert.equal((await call('source.status')).receivers.filter((r: any) => r.running).length, 5);
    const waiting = await call('source.captureNextRejected', {
      configurationId: 'port-0', saveTo: { sourceId: directory.id, relativePath: 'rejected.bin' },
    });
    assert.equal(waiting.state, 'WAITING');
    const capture = () => call('source.captureStatus', { captureId: waiting.captureId });
    const foreignFailure = Buffer.from('FEFEFEFE', 'hex');
    await send(foreignFailure, ports[1]);
    await awaitStatus(() => call('source.status'), s =>
      s.receivers.some((item: any) => item.configurationId === 'port-1' && item.rejectedFrames > 0));
    assert.equal((await capture()).capture.state, 'WAITING');

    const unknown = frame(0, 0, false);
    unknown.writeUInt16BE(0x0655);
    const body = Buffer.concat([frame(24, 0, false), unknown, frame(25, 0, false)]);
    const prefix = Buffer.alloc(2);
    prefix.writeUInt16BE(body.length);
    const mixed = Buffer.concat([prefix, body]);
    await send(mixed, ports[0]);
    const captured = await awaitStatus(capture, result => result.capture.state === 'CAPTURED');
    assert.equal(captured.capture.diagnostic.channelId, 'port-0');
    assert.equal(captured.capture.diagnostic.sliceOffset, 11);
    assert.equal(captured.capture.diagnostic.sliceLength, unknown.length);
    assert.equal(captured.capture.diagnostic.apidOrFrameHex, '0655');
    const rejectedReceiver = (await call('source.status')).receivers.find((item: any) => item.configurationId === 'port-0');
    assert.equal(rejectedReceiver.rejectionReasons[captured.capture.diagnostic.reasonCode], 1);
    assert.ok(captured.capture.diagnostic.reason);
    assert.deepEqual(await readFile(path.join(root, 'rejected.bin')), mixed);
    const deferred = await call('source.captureNextRejected', {
      configurationId: 'port-0', saveTo: { sourceId: directory.id, relativePath: 'cancelled.bin' },
    });
    assert.equal((await call('source.captureCancel', { captureId: deferred.captureId })).capture.state, 'CANCELLED');
    await assert.rejects(readFile(path.join(root, 'cancelled.bin')), { code: 'ENOENT' });
    const final = await awaitStatus(values, result => lookup(result, 'A')?.rawValue === '25');
    assert.equal(lookup(final, 'B').rawValue, '100');
    await call('source.stop');

    const list = await call('source.list');
    await assert.rejects(call('source.configure', {
      expectedRevision: list.revision,
      configuration: { id: 'port-0', name: '歧义来源', listenAddress: '127.0.0.1',
        port: ports[0], enabled: true, shareAddress: false, protocolResourceId: resourceId,
        protocolSourceIds: ['A', 'B'] },
    }), error => (error as { code?: string }).code === 'DECODER_CONFIGURATION_FAILED');

    const distinguishable = JSON.parse(original);
    for (const [index, source] of distinguishable.sources.entries()) {
      source.protocol.telemetryModel.templates[0].fields.push({ id: 'kind', startBit: 16, width: 8 });
      source.protocol.telemetryModel.packets[0].match.push({ fieldId: 'kind', value: index + 1 });
    }
    const disjointPath = path.join(root, 'disjoint.protocol-set.json');
    await writeFile(disjointPath, JSON.stringify(distinguishable));
    const disjointEntry = await library.catalog.register({ modelId: model.id, path: disjointPath, resourceKind: 'tm_protocol' }, signal);
    const disjointId = encodeResourceId(disjointEntry.id, '');
    const disjointList = await call('source.list');
    const distinct = await call('source.configure', {
      expectedRevision: disjointList.revision,
      configuration: { id: 'port-0', name: '同 APID、固定选择器不同', listenAddress: '127.0.0.1',
        port: ports[0], enabled: true, shareAddress: false, protocolResourceId: disjointId,
        protocolSourceIds: ['A', 'B'] },
    });
    assert.equal(distinct.status, 'OK');
  } finally {
    try { await close(sender); } catch {}
    await service.dispose();
    await manager.stop();
  }
});

test('realtime samples preserve exact values and independent batches and report a cursor gap', async () => {
  const root = path.resolve('.local/tests/tm-110-sample-buffer', randomUUID());
  await mkdir(root, { recursive: true });
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '实时样本缓冲验收' }, signal);
  await library.catalog.change(signal, catalog => { catalog.models.find(item => item.id === model.id)!.rootPath = root; });
  const directory = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol' }, signal);
  const document = protocol('samples', 0);
  document.telemetryModel.packets.push({
    ...document.telemetryModel.packets[0], id: 'second', match: [{ fieldId: 'apid', value: '0x0611' }],
  });
  document.telemetry = ['X', 'Y'].map((id, index) => ({
    id, name: id, dataType: 'UInt64', streamPosition: 0, declaredLength: 8,
    packetBindings: [{ packetId: index ? 'second' : 'packet' }],
  }));
  const file = path.join(root, 'samples.json');
  await writeFile(file, JSON.stringify(document));
  const entry = await library.catalog.register({ modelId: model.id, path: file, resourceKind: 'tm_protocol' }, signal);
  const resourceId = encodeResourceId(entry.id, '');
  const manager = new RuntimeManager({ executable: runtime, stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library);
  const sender = createSocket('udp4');
  const call = (method: string, args: Record<string, unknown> = {}) =>
    service.forModel('tm.' + method, { modelId: model.id, resourceId, ...args }, signal) as Promise<Record<string, any>>;
  const packet = (apid: number, value: bigint) => {
    const data = Buffer.alloc(14);
    data.writeUInt16BE(apid);
    data.writeUInt16BE(data.length - 7, 4);
    data.writeBigUInt64BE(value, 6);
    return data;
  };
  const timestampOne = '1760000000000000011', timestampTwo = '1760000000000000022';
  const x = packet(0x0610, 18446744073709551614n);
  const y = packet(0x0611, 7n);
  try {
    await service.initialize();
    assert.equal((await call('protocol.open')).total, 2);
    for (const [data, timestampNs] of [[x, timestampOne], [y, timestampTwo]] as const)
      assert.equal((await call('decode', { hex: data.toString('hex'), timestampNs, apply: true })).status, 'OK');
    const initial = await call('samples.read', { limit: 10 });
    assert.equal(initial.items.length, 2);
    assert.deepEqual(initial.items.map((item: any) => item.timestampNs), [timestampOne, timestampTwo]);
    assert.deepEqual(initial.items.map((item: any) => item.samples.map((value: any) => value.identity.telemetryId)),
      [['X'], ['Y']], '不同真实批次不能拼接成一个 XY 点');
    assert.equal(initial.items[0].samples[0].rawValue, '18446744073709551614');
    assert.equal(initial.items[0].samples[0].quality, 'VALID');
    assert.equal(typeof initial.nextCursor, 'string');
    const filtered = await call('samples.read', { references: [{ sourceId: '', packetId: 'second', telemetryId: 'Y' }] });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0].samples[0].rawValue, '7');
    const empty = await call('samples.read', { references: [{ sourceId: '', packetId: 'none', telemetryId: 'missing' }] });
    assert.equal(empty.items.length, 0);
    assert.equal(empty.nextCursor, initial.nextCursor);

    // Serialization happens on read. A later update must not overwrite an
    // earlier frame's exact UInt64 value, timestamps, or update sequence.
    await call('decode', { hex: packet(0x0610, 42n).toString('hex'), timestampNs: timestampTwo, apply: true });
    const xOnly = await call('samples.read', { references: [{ telemetryId: 'X' }] });
    assert.deepEqual(xOnly.items.map((item: any) => item.samples[0].rawValue), ['18446744073709551614', '42']);
    assert.deepEqual(xOnly.items[0], initial.items[0]);
    const following = await call('samples.read', { cursor: initial.nextCursor });
    assert.deepEqual(following.items, [xOnly.items[1]]);
    assert.equal(following.items[0].samples[0].receiveTimeNs, timestampTwo);
    assert.equal(following.items[0].samples[0].updateSequence, '2');
    assert.equal(following.items[0].samples[0].engineeringValue, '42');

    const temporary = createSocket('udp4');
    await new Promise<void>(resolve => temporary.bind(0, '127.0.0.1', resolve));
    const port = temporary.address().port;
    await close(temporary);
    const list = await call('source.list');
    await call('source.configure', { expectedRevision: list.revision, configuration: {
      id: 'samples', name: '样本流', listenAddress: '127.0.0.1', port, enabled: true, shareAddress: false,
    } });
    assert.equal((await call('source.start', { configurationId: 'samples', recordingSourceId: directory.id })).status, 'OK');
    const frameCount = 4200;
    const aggregate = Buffer.alloc(frameCount * x.length);
    for (let i = 0; i < frameCount; i++) x.copy(aggregate, i * x.length);
    await new Promise<void>((resolve, reject) =>
      sender.send(aggregate, port, '127.0.0.1', error => error ? reject(error) : resolve()));
    await awaitStatus(() => call('source.status'), result => result.decodedPackets === frameCount);
    const gap = await call('samples.read', { cursor: initial.nextCursor, limit: 8 });
    assert.equal(gap.gap, true);
    assert.ok(gap.items.length > 0 && gap.items.length <= 8);
    assert.ok(Buffer.byteLength(JSON.stringify(gap)) < 1024 * 1024);
    assert.ok(BigInt(gap.items[0].batchSequence) > 2n);
    assert.ok(gap.bufferedBatches <= 4096);
    assert.ok(gap.bufferedBytes > 0 && gap.bufferedBytes <= 16 * 1024 * 1024);
    console.log(JSON.stringify({
      sentLogicalFrames: frameCount,
      bufferedBatches: gap.bufferedBatches,
      accountedPayloadBytes: gap.bufferedBytes,
      responseBytes: Buffer.byteLength(JSON.stringify(gap)),
      firstRetainedSequence: gap.items[0].batchSequence,
    }));

    await call('source.stop');
    await call('protocol.close');
    await call('protocol.open');
    const switched = await call('samples.read', { cursor: gap.nextCursor, epoch: gap.streamEpoch });
    assert.equal(switched.gap, true);
    assert.notEqual(switched.streamEpoch, gap.streamEpoch);
  } finally {
    try { await close(sender); } catch {}
    await service.dispose();
    await manager.stop();
  }
});
