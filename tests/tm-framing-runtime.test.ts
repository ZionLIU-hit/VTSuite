import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';

const execute = promisify(execFile);
const runtimeFile = path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe');
async function savedRecording(filename: string): Promise<{ packets: string[]; samples: number }> {
  const python = path.join(path.dirname(runtimeFile), 'python', 'python.exe');
  const inspect = `import json, sqlite3, sys, zlib
from pathlib import Path
raw = Path(sys.argv[1])
observations = raw.parent / ".observations-v2" / raw.name
with sqlite3.connect(raw.as_uri() + "?mode=ro", uri=True) as packets:
    assert packets.execute("PRAGMA user_version").fetchone() == (4,)
    payloads = []
    for data, length in packets.execute("SELECT raw, raw_length FROM packet ORDER BY seq"):
        if len(data) < length:
            assert int.from_bytes(data[:4], "big") == length
            data = zlib.decompress(data[4:])
        assert len(data) == length
        payloads.append(data.hex())
    assert packets.execute("SELECT state,rejected FROM session").fetchone() == ("CLOSED", 0)
parts = observations.with_name(observations.name + ".parts")
archive = parts / "archive.sqlite"
count = 0
archived = set()
if archive.exists():
    with sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True) as db:
        archived = {row[0] for row in db.execute("SELECT id FROM archived_shard")}
        count, = db.execute("SELECT COALESCE(sum(samples),0) FROM compact_block").fetchone()
with sqlite3.connect(observations.as_uri() + "?mode=ro", uri=True) as typed:
    for shard, in typed.execute("SELECT id FROM hot_shard"):
        if shard in archived:
            continue
        hot = parts / f"hot-{shard:08d}.sqlite"
        with sqlite3.connect(hot.as_uri() + "?mode=ro", uri=True) as db:
            count += db.execute("SELECT COALESCE(sum(samples),0) FROM compact_block").fetchone()[0]
print(json.dumps({"packets": payloads, "samples": count}))`;
  const { stdout } = await execute(python, ['-c', inspect, filename], { windowsHide: true });
  return JSON.parse(stdout);
}
async function fixture() {
  const root = path.resolve('.local/tests/tm-framing', randomUUID()); await mkdir(root, { recursive: true });
  const signal = new AbortController().signal, library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '协议包长拆帧集成' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  await library.catalog.bindSession(model.id, 'framing-session', signal);
  const source = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol' }, signal);
  const manager = new RuntimeManager({ executable: runtimeFile, stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library); await service.initialize();
  const tools = createTelemetryTools(service, async () => true);
  const run = (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === 'vtsuite_tm_' + name)!.execute(args, { signal, agent: { id: 'framing-session' } } as never) as Promise<Record<string, any>>;
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel('tm.' + method, { ...args, modelId: model.id }, signal);
  return { root, source, call, run, async dispose() { await service.dispose(); await manager.stop(); } };
}
function protocol(dynamics = false) {
  const packetId = dynamics ? 'dynamic' : 'primary', templateId = dynamics ? 'dynamic-header' : 'primary-header';
  return {
    schemaVersion: '2.0', protocolId: packetId, protocolName: dynamics ? '动力学包长协议' : '主遥测包长协议',
    telemetryModel: { schemaVersion: '1.0', offsetBase: 'payload_start',
      templates: [{ id: templateId, fields: dynamics ? [
        { id: 'id', startBit: 32, width: 32, role: 'packet_identifier', byteOrder: 'BigEndian' },
        { id: 'length', startBit: 64, width: 32, role: 'packet_length', byteOrder: 'LittleEndian', lengthInterpretation: 'frame_bytes' },
      ] : [
        { id: 'id', startBit: 0, width: 16, role: 'packet_identifier', byteOrder: 'BigEndian' },
        { id: 'sequence', startBit: 16, width: 16, role: 'sequence_counter' },
        { id: 'length', startBit: 32, width: 16, role: 'packet_length', byteOrder: 'BigEndian' },
      ], payload: { offsetBit: dynamics ? 96 : 48 } }],
      packets: [{ id: packetId, name: packetId, templateId, match: [{ fieldId: 'id', value: dynamics ? '0x44594E31' : '0x0610' }] }],
    },
    telemetry: [{ id: dynamics ? 'D_VALUE' : 'M_VALUE', name: '载荷值', dataType: 'UInt8', streamPosition: 0, streamBit: 7, bitWidth: 8, declaredLength: 1, packetBindings: [{ packetId }] }],
  };
}
function frame(bytes: number, value: number, dynamics = false) {
  const data = Buffer.alloc(bytes);
  if (dynamics) { Buffer.from('4e31000144594e31', 'hex').copy(data); data.writeUInt32LE(bytes, 8); data[12] = value; }
  else { data.writeUInt16BE(0x0610); data.writeUInt16BE(bytes - 7, 4); data[6] = value; }
  return data;
}
function prefix16(frames: Buffer[]) { const body = Buffer.concat(frames), header = Buffer.alloc(2); header.writeUInt16BE(body.length); return Buffer.concat([header, body]); }
function marker32(data: Buffer) { const header = Buffer.from('fefefefe00000000', 'hex'); header.writeUInt32LE(data.length + 8, 4); return Buffer.concat([header, data]); }
async function port() { const socket = createSocket('udp4'); await new Promise<void>(r => socket.bind(0, '127.0.0.1', r)); const value = socket.address().port; await new Promise<void>(r => socket.close(r)); return value; }
async function until<T>(action: () => Promise<T>, accepted: (value: T) => boolean) {
  const deadline = performance.now() + 5000;
  do { const value = await action(); if (accepted(value)) return value; await new Promise(r => setTimeout(r, 25)); } while (performance.now() < deadline);
  throw new Error('真实 UDP/录制未在 5 秒内达到期望状态');
}

test('packet export preserves the selected wire definition and excludes unrelated packets', async () => {
  const f = await fixture();
  try {
    const document = protocol();
    document.telemetryModel.packets.push({ ...document.telemetryModel.packets[0], id: 'second', name: 'second', match: [{ fieldId: 'id', value: '0x0611' }] });
    document.telemetry.push({ ...document.telemetry[0], id: 'SECOND', packetBindings: [{ packetId: 'second' }] });
    const original = await f.call('protocol.create', { protocol: document, saveTo: { sourceId: f.source.id, relativePath: 'packet-source.json' } });
    const moved = await f.call('protocol.patch', { resourceId: original.resourceId, version: original.version,
      metadata: { telemetryModel: { ...document.telemetryModel, packets: [...document.telemetryModel.packets].reverse() } },
    });
    assert.equal(moved.status, 'OK');
    const reordered = JSON.parse(await readFile(path.join(f.root, 'packet-source.json'), 'utf8'));
    assert.deepEqual(reordered.telemetryModel.packets.map((item: any)=>item.id), ['second', 'primary']);
    assert.deepEqual(reordered.telemetry.map((item: any)=>item.id), ['M_VALUE', 'SECOND']);
    const exported = await f.call('protocol.export', { resourceId: original.resourceId, packetId: 'primary', saveTo: { sourceId: f.source.id, relativePath: 'primary-only.json' } });
    const saved = JSON.parse(await readFile(path.join(f.root, 'primary-only.json'), 'utf8'));
    assert.deepEqual(saved.telemetryModel.packets.map((item: any)=>item.id), ['primary']);
    assert.deepEqual(saved.telemetry.map((item: any)=>item.id), ['M_VALUE']);
    const result = await f.call('decode', { resourceId: exported.resourceId, hex: frame(16, 55).toString('hex') });
    assert.equal(result.items[0].rawValue, '55');
  } finally { await f.dispose(); }
});

test('semantic decode preserves complete protocol-sized frames, mixed aggregates and atomic rejection', async () => {
  const f = await fixture();
  try {
    const created = await f.run('protocol_create', { protocol: protocol(), activate: true, saveTo: { sourceId: f.source.id, relativePath: 'main.json' } });
    assert.equal(created.status, 'OK', JSON.stringify(created));
    const decode = (data: Buffer) => f.run('decode', { protocolResourceId: created.resourceId, channel: 'telemetry', hex: data.toString('hex') });
    for (const bytes of [86, 182, 204, 1024]) {
      const result = await decode(frame(bytes, 17));
      assert.equal(result.status, 'OK', `${bytes} 字节完整单帧不能按 182 字节切分: ${JSON.stringify(result)}`);
      assert.equal(result.logicalFrames, 1); assert.equal(result.items[0].rawValue, '17');
    }
    for (const [data, count, value] of [
      [prefix16([frame(182, 3), frame(204, 8), frame(86, 11)]), 3, '11'],
      [prefix16(Array.from({ length: 10 }, (_, index) => frame(86, index + 1))), 10, '10'],
      [Buffer.concat([frame(182, 3), frame(204, 8), Buffer.alloc(2)]), 2, '8'],
    ] as const) {
      const result = await decode(data); assert.equal(result.status, 'OK', JSON.stringify(result));
      assert.equal(result.logicalFrames, count); assert.equal(result.items[0].rawValue, value);
    }
    const truncated = prefix16([frame(182, 3), frame(204, 8)]).subarray(0, -1); truncated.writeUInt16BE(truncated.length - 2);
    for (const data of [truncated, Buffer.concat([frame(182, 3), frame(204, 8), Buffer.from([0, 1])])]) {
      const result = await decode(data); assert.equal(result.status, 'DECODE_FAILED', JSON.stringify(result));
    }
    assert.equal((await f.run('current_values', { protocolResourceId: created.resourceId })).items[0].hasData, false, '预览与拒绝报文不应污染 live Store');
    const shortProtocol = protocol(); shortProtocol.telemetryModel.packets[0].match[0].value = '0x0618';
    const shortSource = await f.run('protocol_create', { protocol: shortProtocol, saveTo: { sourceId: f.source.id, relativePath: 'short-0618.json' } });
    const shortFrame = frame(86, 41); shortFrame.writeUInt16BE(0x0618);
    const shortResult = await f.run('decode', { protocolResourceId: shortSource.resourceId, channel: 'telemetry', hex: shortFrame.toString('hex') });
    assert.equal(shortResult.status, 'OK', JSON.stringify(shortResult)); assert.equal(shortResult.logicalFrames, 1); assert.equal(shortResult.items[0].rawValue, '41', '正式协议声明的短0618帧不得按旧固定动力学长度猜测丢弃');
  } finally { await f.dispose(); }
});

test('formal JSON round trip retains inferred primary length semantics and explicit framing controls', async () => {
  const f = await fixture();
  try {
    const created = await f.call('protocol.create', { protocol: protocol(), saveTo: { sourceId: f.source.id, relativePath: 'normalized.json' } });
    assert.equal(created.status, 'OK', JSON.stringify(created));
    const saved = JSON.parse(await readFile(path.join(f.root, 'normalized.json'), 'utf8'));
    assert.equal(saved.telemetryModel.templates[0].fields.find((field: any) => field.id === 'length').lengthInterpretation, 'data_bytes_minus_one');
    assert.deepEqual(saved.telemetryModel.datagramFraming, { lengthPrefix16: true, markerLength32: true, concatenatedPackets: true, trailingZeroPaddingBytes: 2 });
    await f.run('protocol_export', { protocolResourceId: created.resourceId, saveTo: { sourceId: f.source.id, relativePath: 'roundtrip.json' } });
    const imported = await f.run('protocol_import', { resourceId: (await f.run('protocol_list')).items.find((item: any) => item.name === 'roundtrip.json').resourceId });
    const confirmed = await f.run('import_edit', { operation: 'confirm', draftId: imported.draftId, saveTo: { sourceId: f.source.id, relativePath: 'confirmed.json' } });
    assert.equal(confirmed.status, 'OK', JSON.stringify(confirmed));
    const copied = JSON.parse(await readFile(path.join(f.root, 'confirmed.json'), 'utf8'));
    assert.deepEqual(copied.telemetryModel, saved.telemetryModel);
    const explicit = protocol(); Object.assign(explicit.telemetryModel, { datagramFraming: { lengthPrefix16: false, markerLength32: false, concatenatedPackets: false, trailingZeroPaddingBytes: 0 } });
    const disabled = await f.call('protocol.create', { protocol: explicit, saveTo: { sourceId: f.source.id, relativePath: 'disabled.json' } });
    const result = await f.run('decode', { protocolResourceId: disabled.resourceId, hex: prefix16([frame(182, 1), frame(204, 2)]).toString('hex'), channel: 'telemetry' });
    assert.equal(result.status, 'DECODE_FAILED', JSON.stringify(result));
  } finally { await f.dispose(); }
});

test('dynamics marker envelopes accept protocol-declared variable lengths and reject inconsistent totals', async () => {
  const f = await fixture();
  try {
    const created = await f.run('protocol_create', { protocol: protocol(true), saveTo: { sourceId: f.source.id, relativePath: 'dynamic.json' } });
    for (const bytes of [24, 84, 163, 268, 524, 904, 3338]) {
      const result = await f.run('decode', { protocolResourceId: created.resourceId, channel: 'dynamics', hex: marker32(frame(bytes, 71, true)).toString('hex') });
      assert.equal(result.status, 'OK', `${bytes} 字节动力学: ${JSON.stringify(result)}`); assert.equal(result.logicalFrames, 1); assert.equal(result.items[0].rawValue, '71');
    }
    const malformed = marker32(frame(163, 71, true)); malformed.writeUInt32LE(malformed.length - 1, 4);
    const result = await f.run('decode', { protocolResourceId: created.resourceId, channel: 'dynamics', hex: malformed.toString('hex') });
    assert.equal(result.status, 'DECODE_FAILED', JSON.stringify(result));
    const zeroLength = frame(163, 71, true); zeroLength.writeUInt32LE(0, 8);
    const zeroResult = await f.run('decode', { protocolResourceId: created.resourceId, channel: 'dynamics', hex: marker32(zeroLength).toString('hex') });
    assert.equal(zeroResult.status, 'DECODE_FAILED', '已匹配正式包头的非法零包长不能退回无长度规则并发布有效值');
  } finally { await f.dispose(); }
});

test('two live channels share semantic framing, capture inner frame and record complete UDP bytes', async () => {
  const f = await fixture(), sender = createSocket('udp4');
  try {
    const main = await f.run('protocol_create', { protocol: protocol(), saveTo: { sourceId: f.source.id, relativePath: 'main.json' } });
    const dynamic = await f.run('protocol_create', { protocol: protocol(true), saveTo: { sourceId: f.source.id, relativePath: 'dynamic.json' } });
    let set = await f.run('protocol_set', { operation: 'create', name: '双来源拆帧', saveTo: { sourceId: f.source.id, relativePath: 'set.json' } });
    for (const [protocolSourceId, channel, sourceResourceId] of [['main', 'onboard', main.resourceId], ['dynamic', 'dynamics', dynamic.resourceId]]) {
      const proposal = await f.run('protocol_set', { operation: 'add', protocolResourceId: set.resourceId, expectedVersion: set.version, protocolSourceId, channel, sourceResourceId });
      assert.equal(proposal.status, 'PROPOSED', JSON.stringify(proposal));
      const applied = await f.run('protocol_edit_apply', { draftId: proposal.draftId, expectedVersion: set.version });
      assert.equal(applied.status, 'OK', JSON.stringify(applied)); set = { ...set, ...applied };
    }
    await f.run('protocol_describe', { protocolResourceId: set.resourceId, activate: true });
    const mainPort = await port(), dynamicPort = await port();
    for (const [id, channel, listen] of [['main', 'telemetry', mainPort], ['dynamic', 'dynamics', dynamicPort]] as const) {
      const configurations = await f.call('source.list');
      await f.call('source.configure', { expectedRevision: configurations.revision, configuration: { id, channel, bindAddress: '127.0.0.1', port: listen, enabled: true } });
      const started = await f.run('source_control', { operation: 'start', configurationId: id, protocolResourceId: set.resourceId }); assert.equal(started.status, 'OK', JSON.stringify(started));
    }
    const recording = await f.call('recording.status');
    assert.equal(recording.recording.active, true);
    await f.call('source.captureNext', { configurationId: 'main', saveTo: { sourceId: f.source.id, relativePath: 'inner.bin' } });
    const first = frame(182, 31), rawMain = prefix16([first, frame(204, 32)]), rawDynamic = marker32(frame(163, 71, true));
    const brokenMain = Buffer.from(rawMain.subarray(0, -1)); brokenMain.writeUInt16BE(brokenMain.length - 2);
    await new Promise<void>((resolve, reject) => sender.send(brokenMain, mainPort, '127.0.0.1', error => error ? reject(error) : resolve()));
    const rejected = await until(() => f.run('source_status'), result => result.receivedDatagrams >= 1);
    assert.equal(rejected.decodedPackets, 0); assert.ok(rejected.rejectedPackets >= 1);
    assert.ok((await f.run('current_values', { protocolResourceId: set.resourceId })).items.every((item: any) => !item.hasData), '截断组合包不能发布前半包或污染 live 值');
    await assert.rejects(readFile(path.join(f.root, 'inner.bin')), { code: 'ENOENT' }, '拒绝报文不能消耗下一成功内部帧抓取');
    await new Promise<void>((resolve, reject) => sender.send(rawMain, mainPort, '127.0.0.1', error => error ? reject(error) : resolve()));
    const mainValues = await until(() => f.run('current_values', { protocolResourceId: set.resourceId }), result => result.items.some((item: any) => item.telemetryId === 'M_VALUE' && item.rawValue === '32'));
    assert.equal(mainValues.items.find((item: any) => item.telemetryId === 'D_VALUE').hasData, false);
    const previousMain = mainValues.items.find((item: any) => item.telemetryId === 'M_VALUE');
    await new Promise<void>((resolve, reject) => sender.send(rawDynamic, dynamicPort, '127.0.0.1', error => error ? reject(error) : resolve()));
    const values = await until(() => f.run('current_values', { protocolResourceId: set.resourceId }), result => result.items.some((item: any) => item.telemetryId === 'D_VALUE' && item.rawValue === '71'));
    assert.deepEqual(values.items.find((item: any) => item.telemetryId === 'M_VALUE'), previousMain, '动力学通道不能改写主遥测的值、时间或序号');
    assert.deepEqual(await readFile(path.join(f.root, 'inner.bin')), first, '下一帧导出必须保存第一条成功内部帧，不能保存整个UDP或固定182字节切片');
    const raw = await f.call('source.raw'); assert.equal(raw.hex, rawDynamic.toString('hex').toUpperCase());
    const status = await until(() => f.run('source_status'), result => Number(result.recording.typed.stored_rows) >= 3);
    assert.equal(status.receivedDatagrams, 3); assert.equal(status.decodedPackets, 3);
    await f.call('source.stop');
    const stored = await savedRecording(recording.recording.path);
    assert.deepEqual(stored.packets, [brokenMain.toString('hex'), rawMain.toString('hex'), rawDynamic.toString('hex')]);
    assert.equal(stored.samples, 3);
    await writeFile(path.join(f.root, 'verified-framing.json'), JSON.stringify({ udpBytes: [rawMain.length, rawDynamic.length], capturedBytes: first.length, storedSamples: stored.samples }));
  } finally { try { sender.close(); } catch {} await f.dispose(); }
});


test('recording keeps every accepted synthetic datagram during receiver startup and burst', async () => {
  const f = await fixture(), sender = createSocket('udp4');
  let burst: ReturnType<typeof setInterval> | undefined;
  try {
    const created = await f.call('protocol.create', { protocol: protocol(), activate: true, saveTo: { sourceId: f.source.id, relativePath: 'startup.json' } });
    const listen = await port();
    const configurations = await f.call('source.list');
    await f.call('source.configure', { expectedRevision: configurations.revision, configuration: { id: 'startup', channel: 'telemetry', bindAddress: '127.0.0.1', port: listen, enabled: true } });
    let sequence = 0;
    const send = () => sender.send(frame(16, sequence++ % 255), listen, '127.0.0.1');
    burst = setInterval(() => { for (let i = 0; i < 8; i++) send(); }, 2);
    const started = await f.call('source.start', { configurationId: 'startup', resourceId: created.resourceId });
    await new Promise(resolve=>setTimeout(resolve, 150));
    clearInterval(burst); burst = undefined;
    const received = await until(() => f.call('source.status'), value => value.receivedDatagrams >= 8);
    const stopped = await f.call('source.stop');
    assert.equal(stopped.running, false);
    assert.ok(stopped.receivedDatagrams >= received.receivedDatagrams);
    assert.equal(stopped.receivedDatagrams, stopped.decodedPackets);
    const saved = await savedRecording(started.recording.path);
    assert.deepEqual([saved.packets.length, saved.samples], [stopped.receivedDatagrams, stopped.decodedPackets]);
  } finally { if (burst) clearInterval(burst); try { sender.close(); } catch {} await f.dispose(); }
});
