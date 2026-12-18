import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';

async function fixture() {
  const root = path.resolve('.local/tests/tm-runtime', randomUUID()); await mkdir(root, { recursive: true });
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '合成遥测集成测试' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  await library.catalog.bindSession(model.id, 'tm-integration-session', signal);
  const source = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol', category: '协议与配置' }, signal);
  const manager = new RuntimeManager({ executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'), stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library); await service.initialize();
  const tools = createTelemetryTools(service, async () => true);
  const run = async (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === 'vtsuite_tm_' + name)!.execute(args, { signal, agent: { id: 'tm-integration-session' } } as never) as Promise<Record<string, any>>;
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel('tm.' + method, { ...args, modelId: model.id }, signal);
  return { root, signal, library, model, source, manager, service, run, call, async dispose() { await service.dispose(); await manager.stop(); } };
}
const definition = (id: string, position: number) => ({ id, name: '中文' + id, dataType: 'UInt8', streamPosition: position, declaredLength: 1 });
const protocol = (telemetry: unknown[]) => ({ schemaVersion: '2.0', protocolId: 'integration', protocolName: '合成协议', telemetry });

test('TM tools and UI service share Native protocol, values, pages and reviewed edits; TC keeps the process alive', async () => {
  const f = await fixture();
  try {
    const created = await f.run('protocol_create', { protocol: protocol([definition('A', 0), definition('B', 1)]), saveTo: { sourceId: f.source.id, relativePath: 'tm.json' }, activate: true });
    assert.equal(created.status, 'OK', JSON.stringify(created)); const rid = created.resourceId;
    const values = await f.run('current_values', { protocolResourceId: rid, references: [{ sourceId: '', packetId: '', telemetryId: 'A' }] });
    assert.equal(values.items[0].hasData, false); assert.equal(values.items[0].rawValue, null);
    const snapshot = await f.run('live_snapshot', { variableIds: ['A', 'missing'] });
    assert.equal(snapshot.status, 'PARTIAL', JSON.stringify(snapshot));
    assert.equal(snapshot.protocolResourceId, rid);
    assert.equal(snapshot.values[0].telemetryId, 'A');
    assert.equal(snapshot.values[0].hasData, false);
    assert.deepEqual(snapshot.unresolved[0], { telemetryId: 'missing', reason: 'NOT_FOUND', candidates: [] });
    assert.deepEqual(snapshot, JSON.parse(JSON.stringify(snapshot)));
    const decoded = await f.run('decode', { protocolResourceId: rid, hex: '2A07' });
    assert.equal(decoded.status, 'OK', JSON.stringify(decoded)); assert.equal(decoded.items.find((v: any) => v.telemetryId === 'A').rawValue, '42');
    assert.equal((await f.run('current_values', { protocolResourceId: rid })).items[0].hasData, false, 'offline decode must not alter live values');
    const page = await f.run('page_create', { name: 'Agent临时页面', references: [{ sourceId: '', packetId: '', telemetryId: 'A' }], protocolResourceId: rid });
    assert.equal((await f.call('page.list')).pages.find((p: any) => p.id === page.page.id).name, 'Agent临时页面');
    const draft = await f.run('protocol_edit_propose', { protocolResourceId: rid, expectedVersion: created.version, changes: [{ index: 0, definition: { ...definition('A', 0), name: 'Agent修改中文名称' } }] });
    assert.equal(draft.status, 'PROPOSED', JSON.stringify(draft));
    const applied = await f.run('protocol_edit_apply', { draftId: draft.draftId, expectedVersion: created.version });
    assert.equal(applied.status, 'OK', JSON.stringify(applied));
    assert.equal((await f.call('protocol.snapshot', { resourceId: rid })).definitions[0].name, 'Agent修改中文名称');
    await f.manager.acquire('tc-stays-alive', ['tc']); const pid = f.manager.status().pid;
    await f.service.dispose(); assert.equal(f.manager.status().state, 'READY'); assert.equal(f.manager.status().pid, pid);
    assert.equal((await f.manager.call('runtime.health')).status, 'OK'); await f.manager.release('tc-stays-alive');
  } finally { await f.dispose(); }
});

test('TM receives actual loopback UDP and updates latest values without any UI refresh', async () => {
  const f = await fixture(), socket = createSocket('udp4');
  try {
    const created = await f.call('protocol.create', { protocol: protocol([definition('A', 0)]), saveTo: { sourceId: f.source.id, relativePath: 'udp.json' }, activate: true });
    assert.equal(created.status, 'OK');
    await new Promise<void>(r => socket.bind(0, '127.0.0.1', r)); const port = socket.address().port; await new Promise<void>(r => socket.close(r));
    const settings = await f.call('source.list');
    const configured = await f.call('source.configure', { expectedRevision: settings.revision, configuration: { id: 'loopback', channel: 'telemetry', bindAddress: '127.0.0.1', port } });
    assert.equal(configured.status, 'OK');
    const start = await f.call('source.start', { configurationId: 'loopback', protocolResourceId: created.resourceId }); assert.equal(start.running, true);
    assert.equal(start.recording.active, true);
    await assert.rejects(f.call('protocol.close', { resourceId: created.resourceId }), { code: 'RECEIVER_RUNNING' });
    const saved = await f.call('protocol.patch', { resourceId: created.resourceId, version: created.version, changes: [{ index: 1, definition: definition('B', 1) }] });
    assert.equal(saved.pendingApply, true);
    assert.equal(saved.activeVersion, created.version);
    assert.notEqual(saved.savedVersion, created.version);
    assert.equal((await f.call('protocol.snapshot', { resourceId: created.resourceId })).total, 1);
    assert.equal((await f.call('protocol.snapshot', { resourceId: created.resourceId, saved: true })).total, 2);
    const proposed = await f.run('protocol_edit_propose', {
      protocolResourceId: created.resourceId, expectedVersion: saved.savedVersion,
      changes: [{ index: 1, definition: { ...definition('B', 1), conversion: { scale: 2 } } }],
    });
    assert.equal(proposed.status, 'PROPOSED', JSON.stringify(proposed));
    const applied = await f.run('protocol_edit_apply', { draftId: proposed.draftId, expectedVersion: saved.savedVersion });
    assert.equal(applied.status, 'OK', JSON.stringify(applied));
    assert.equal(applied.pendingApply, true);
    assert.equal(applied.activeVersion, created.version);
    const sender = createSocket('udp4'); await new Promise<void>((resolve, reject) => sender.send(Buffer.from([77]), port, '127.0.0.1', e => { sender.close(); e ? reject(e) : resolve(); }));
    // One bounded wait gives the independently scheduled UDP worker time to run.
    await new Promise(r => setTimeout(r, 150));
    const status = await f.call('source.status'); assert.equal(status.receivedDatagrams, 1); assert.equal(status.decodedPackets, 1); assert.equal(status.recording.path, start.recording.path);
    const value = (await f.call('telemetry.values', { resourceId: created.resourceId })).items[0];
    assert.equal(value.rawValue, '77'); assert.equal(value.quality, 'VALID'); assert.ok(BigInt(value.receiveTimeNs) > 0n);
    const stopped = await f.call('source.stop', { configurationId: 'loopback' });
    assert.equal(stopped.recording.active, false);
    assert.equal(stopped.pendingApply, true);
    const recordedV1 = JSON.parse(await readFile(start.recording.path.replace(/\.sqlite$/, '.protocol.json'), 'utf8'));
    assert.deepEqual(recordedV1.telemetry.map((item: any) => item.id), ['A']);
    await f.call('preferences.update', { preferences: { saveLocations: { record: { sourceId: f.source.id, relativeDirectory: 'missing-directory' } } } });
    await assert.rejects(f.call('source.start', { configurationId: 'loopback' }));
    const afterFailure = await f.call('source.status');
    assert.equal(afterFailure.running, false);
    assert.equal(afterFailure.activeVersion, created.version);
    assert.equal(afterFailure.pendingApply, true);
    const recordingEvents = await f.manager.call('event.query', {
      modelId: f.model.id, scope: { modelId: f.model.id }, category: 'alert', type: 'tm.recording.failed',
    });
    assert.equal((recordingEvents.events as any[]).length, 1);
    await f.call('preferences.update', { preferences: { saveLocations: { record: { sourceId: f.source.id, relativeDirectory: '' } } } });
    const restarted = await f.call('source.start', { configurationId: 'loopback', protocolResourceId: created.resourceId });
    assert.equal(restarted.activeVersion, applied.savedVersion);
    assert.equal(restarted.pendingApply, false);
    assert.equal(restarted.recording.active, true);
    assert.notEqual(restarted.recording.path, start.recording.path);
    const recordedV2 = JSON.parse(await readFile(restarted.recording.path.replace(/\.sqlite$/, '.protocol.json'), 'utf8'));
    assert.deepEqual(recordedV2.telemetry.map((item: any) => item.id), ['A', 'B']);
    const next = createSocket('udp4'); await new Promise<void>((resolve, reject) => next.send(Buffer.from([80, 91]), port, '127.0.0.1', error => { next.close(); error ? reject(error) : resolve(); }));
    await new Promise(resolve => setTimeout(resolve, 150));
    const nextValues = await f.call('telemetry.values', { resourceId: created.resourceId });
    const newField = nextValues.items.find((item: any) => item.telemetryId === 'B');
    assert.equal(newField.rawValue, '91');
    assert.equal(Number(newField.engineeringValue), 182);
    await f.call('source.stop', { configurationId: 'loopback' });
  } finally { try { socket.close(); } catch {} await f.dispose(); }
});

test('Large definition pages stay within the RPC limit and continue without gaps', async () => {
  const f = await fixture();
  try {
    const count = 1100;
    const filename = path.join(f.root, 'wide-definitions.json');
    const definitions = Array.from({ length: count }, (_, index) => ({
      ...definition('W' + index, index), description: '遥测定义说明'.repeat(100),
    }));
    await writeFile(filename, JSON.stringify(protocol(definitions)));
    const id = resourceId(f.source.id, 'wide-definitions.json');
    let page = await f.call('protocol.open', { resourceId: id, limit: 1000 });
    assert.ok(page.definitions.length > 0 && page.definitions.length < 1000);
    const loaded: string[] = [];
    while (true) {
      assert.equal(page.offset, loaded.length);
      loaded.push(...page.definitions.map((item: any) => item.id));
      if (page.nextOffset == null) break;
      assert.equal(page.nextOffset, loaded.length);
      page = await f.call('protocol.snapshot', { resourceId: id, offset: page.nextOffset, limit: 1000 });
    }
    assert.deepEqual(loaded, definitions.map(item => item.id));
  } finally { await f.dispose(); }
});

test('TM loads 6000 definitions, searches and saves one field without dropping the rest', async () => {
  const f = await fixture();
  try {
    const filename = path.join(f.root, 'large.json');
    await writeFile(filename, JSON.stringify(protocol(Array.from({ length: 6000 }, (_, i) => definition('T' + String(i).padStart(4, '0'), i)))));
    const source = await f.library.catalog.register({ modelId: f.model.id, path: filename, resourceKind: 'tm_protocol', category: '协议与配置' }, f.signal);
    const resource = resourceId(source.id, '');
    const started = performance.now(); const opened = await f.call('protocol.open', { resourceId: resource, limit: 1 }); const loadMs = performance.now() - started;
    assert.equal(opened.total, 6000); assert.equal(opened.definitions.length, 1);
    const searchAt = performance.now(); const found = await f.call('telemetry.search', { resourceId: resource, query: 'T5999' }); const searchMs = performance.now() - searchAt;
    assert.equal(found.total, 1);
    const changed = { ...definition('T5999', 5999), name: '局部更新' };
    const result = await f.call('protocol.patch', { resourceId: resource, version: opened.version, changes: [{ index: 5999, definition: changed }], limit: 1 });
    assert.equal(result.total, 6000);
    const saved = JSON.parse(await readFile(filename, 'utf8')); assert.equal(saved.telemetry.length, 6000); assert.equal(saved.telemetry[0].id, 'T0000'); assert.equal(saved.telemetry[5999].name, '局部更新');
    await writeFile(path.join(f.root, 'timings.json'), JSON.stringify({ definitionCount: 6000, loadMs, searchMs }, null, 2));
  } finally { await f.dispose(); }
});

test('bundled Word, XLS, XLSX and XML adapters export and import Chinese protocol definitions without system Python', async () => {
  const f = await fixture();
  try {
    const created = await f.call('protocol.create', { protocol: protocol([{ ...definition('TM001', 0), sourceOrder: 1, sourceSymbol: 'U', unit: 'V' }]), saveTo: { sourceId: f.source.id, relativePath: 'document-source.json' } });
    for (const extension of ['docx', 'xls', 'xlsx', 'xml']) {
      const filename = '协议导入导出.' + extension;
      const exported = await f.call('protocol.export', { resourceId: created.resourceId, saveTo: { sourceId: f.source.id, relativePath: filename } });
      assert.equal(exported.status, 'OK', JSON.stringify(exported));
      const imported = await f.call('protocol.import', { resourceId: resourceId(f.source.id, filename) });
      assert.equal(imported.status, 'OK', JSON.stringify(imported));
      assert.equal(imported.requiresConfirmation, true);
      assert.ok(imported.protocol.telemetry.some((d: any) => d.id === 'TM001' && d.name === '中文TM001'), JSON.stringify(imported));
      assert.equal(imported.protocol.telemetry[0].dataType, 'UInt8');
    }
  } finally { await f.dispose(); }
});

test('Word, XLS, XLSX and XML round trips retain canonical conversion and independent bitfields', async () => {
  const f = await fixture();
  try {
    const fields = [
      { ...definition('SC', 0), dataType: 'UInt16', declaredLength: 2, sourceOrder: 1, conversion: { scale: 2, bias: 3 } },
      { ...definition('LIN', 2), sourceOrder: 2, conversion: { formula: { type: 'Linear', parameters: { k: 4, b: 5 }, dependencies: ['raw'] } } },
      { ...definition('EXPR', 3), sourceOrder: 3, conversion: { formula: { type: 'ArithmeticExpression', expression: 'raw * 3 + 2', parameters: {}, dependencies: ['raw'] } } },
      { ...definition('BITS', 4), sourceOrder: 4, streamBit: 3, bitWidth: 3, semanticType: 'BitField' },
    ];
    const original = await f.call('protocol.create', { protocol: protocol(fields), saveTo: { sourceId: f.source.id, relativePath: 'conversions.json' } });
    for (const extension of ['docx', 'xls', 'xlsx', 'xml']) {
      const filename = 'conversions.' + extension;
      await f.call('protocol.export', { resourceId: original.resourceId, saveTo: { sourceId: f.source.id, relativePath: filename } });
      const imported = await f.call('protocol.import', { resourceId: resourceId(f.source.id, filename) });
      const confirmed = await f.call('protocol.importConfirm', { draftId: imported.draftId, saveTo: { sourceId: f.source.id, relativePath: extension + '-restored.json' } });
      assert.equal(confirmed.status, 'OK', JSON.stringify(confirmed));
      const result = await f.call('decode', { resourceId: confirmed.resourceId, hex: '000702031A' });
      const values = Object.fromEntries(result.items.map((item: any) => [item.telemetryId, Number(item.engineeringValue)]));
      assert.deepEqual(values, { SC: 17, LIN: 13, EXPR: 11, BITS: 5 }, extension + ' must retain conversion/bit extraction behavior');
      assert.ok(result.items.every((item: any) => item.quality === 'VALID'));
    }
  } finally { await f.dispose(); }
});
