import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile, symlink, mkdir, stat, access, open } from 'node:fs/promises';
import { createSocket } from 'node:dgram';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tcFixture } from './tc-fixtures.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
const hasCode = (code: string) => (error: any) => error.code === code;

test('native TC is available without UI; multiple consumers share one process; disabled capability is explicit', async () => {
  const f = await tcFixture();
  try {
    const before = f.manager.status().pid; await f.manager.acquire('second-consumer', ['tc']);
    assert.equal(f.manager.status().pid, before);
    await f.manager.release('second-consumer'); assert.equal(f.manager.status().state, 'READY');
    assert.equal((await f.call('tc.interface.list')).status, 'OK');
    await f.manager.release('test-consumer-without-ui'); assert.equal(f.manager.status().state, 'STOPPED');
    const { RuntimeManager } = await import('../packages/vtsuite-runtime-host/src/manager.js');
    const disabled = new RuntimeManager({ executable: f.manager.options.executable, stateDirectory: path.join(f.root, 'disabled'), tcCoreEnabled: false });
    await assert.rejects(disabled.acquire('consumer', ['tc']), hasCode('CAPABILITY_DISABLED')); assert.equal(disabled.status().state, 'STOPPED');
    await disabled.dispose();
  } finally { await f.dispose(); }
});

test('native TC and TM switches keep offline services available and gate their own transport independently', async () => {
  const f = await tcFixture();
  try {
    await f.manager.release('test-consumer-without-ui');
    const { RuntimeManager } = await import('../packages/vtsuite-runtime-host/src/manager.js');
    for (const tcEnabled of [false, true]) for (const tmEnabled of [false, true]) {
      const offline = new RuntimeManager({ executable: f.manager.options.executable,
        stateDirectory: path.join(f.root, 'offline-' + tcEnabled + '-' + tmEnabled), tcEnabled, tmEnabled });
      try {
        await offline.acquire('offline', ['tc', 'tm', 'test']);
        const request = { scope: f.scope, modelId: f.scope.modelId };
        const protocol = { ...request, protocolResourceId: f.protocolResourceId };
        assert.equal((await offline.call('tc.interface.list', request)).status, 'OK');
        assert.equal((await offline.call('tc.protocol.open', protocol)).commandCount, 1);
        const preview = await offline.call('tc.command.preview', { ...protocol, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 513 } });
        assert.equal(preview.checksumValid, true);
        assert.equal((await offline.call('tm.source.status', request)).status, 'OK');
        // No request ID, receiver configuration or active TM protocol. Enabled
        // paths must stop at argument validation before any network operation.
        for (const method of ['tc.send.prepare', 'tc.command.send', 'tc.bin.send', 'tc.artifact.send'])
          await assert.rejects(offline.call(method, request), hasCode(tcEnabled ? 'REQUEST_ID_REQUIRED' : 'CAPABILITY_DISABLED'), method);
        await assert.rejects(offline.call('tm.source.start', request), hasCode(tmEnabled ? 'PROTOCOL_REQUIRED' : 'CAPABILITY_DISABLED'));
        if (!tmEnabled) await assert.rejects(offline.call('tm.source.startAll', request), hasCode('CAPABILITY_DISABLED'));
      } finally { await offline.dispose(); }
    }
  } finally { await f.dispose(); }
});
test('protocol open, metadata/search, preview, generation, readback, optimistic edits and export use native Core', async () => {
  const f = await tcFixture();
  f.scope.sources.find(source => source.id === 'source-dir')!.resourceKind = 'tc_protocol';
  try {
    const q = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 513 } };
    const opened = await f.call('tc.protocol.open', q); assert.equal(opened.commandCount, 1); assert.match(String(opened.version), /^[a-f0-9]{64}$/);
    const commands = await f.call('tc.command.search', { ...q, query: '测试' }); assert.equal((commands.commands as any[]).length, 1);
    const described = await f.call('tc.command.describe', q); assert.equal(described.fieldCount, 2);
    const preview = await f.call('tc.command.preview', q); assert.equal(preview.checksumValid, true); assert.match(String(preview.hex), /01 01 02/); assert.ok((preview.fieldMap as any[]).length >= 2);
    const decoded = await f.call('tc.command.decode', { ...q, hex: preview.hex }); assert.ok((decoded.decoded as any).matches.length);
    const generated = await f.call('tc.command.generate', q); const artifact = (generated.artifacts as any[])[0]; assert.ok(artifact.artifact_id);
    assert.equal((await f.call('tc.artifact.verify', { artifactId: artifact.artifact_id })).status, 'OK');
    const read = await f.call('tc.artifact.read', { artifactId: artifact.artifact_id }); assert.equal(read.hex, preview.hex);
    const readback = await f.call('tc.artifact.decode', { ...q, artifactId: artifact.artifact_id }); assert.ok((readback.decoded as any).matches.length);
    const definition = (described.definition as any); definition.name = '已编辑指令';
    const updated = await f.call('tc.protocol.update', { ...q, definition, expectedVersion: opened.version }); assert.notEqual(updated.version, opened.version);
    await assert.rejects(f.call('tc.protocol.update', { ...q, definition, expectedVersion: opened.version }), hasCode('VERSION_CONFLICT'));
    const exported = await f.call('tc.protocol.export', { ...q, sourceId: 'source-dir', relativePath: 'export.xml', format: 'xml' }); assert.ok(exported.resourceId);
    assert.equal((await f.call('tc.protocol.open', { protocolResourceId: exported.resourceId })).commandCount, 1);
    await writeFile(f.protocolPath, JSON.stringify({ commands: [{ ...definition, name: '外部已保存' }] }));
    await assert.rejects(f.call('tc.command.preview', q), hasCode('PROTOCOL_CHANGED'));
    assert.equal((await f.call('tc.protocol.open', q)).status, 'OK');
    const reloaded = await f.call('tc.command.describe', q); assert.equal((reloaded.definition as any).name, '外部已保存');
  } finally { await f.dispose(); }
});

test('recent command inputs persist by model, registered protocol identity and compatible field identity without changing protocol files', async () => {
  const f = await tcFixture();
  try {
    await f.call('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    const before = await readFile(f.protocolPath);
    const query = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    assert.deepEqual((await f.call('tc.command.values.get', query)).values, {});
    const raw = { Mode: '  ', Value: '1e' };
    const definition = (await f.call('tc.command.describe', query)).definition as any;
    const bindings = Object.fromEntries(definition.parameters.map((field: any) => [field.name, { input_type: field.input_type, data_type: field.output_type, input_mode: field.input_mode ?? 'parameter' }]));
    await assert.rejects(f.call('tc.command.values.update', { ...query, values: { Value: '7' }, bindings: { Value: { ...bindings.Value, input_type: 'uint32', data_type: 'uint32' } } }), hasCode('FIELD_DEFINITION_CHANGED'));
    assert.deepEqual((await f.call('tc.command.values.update', { ...query, values: raw, bindings })).values, raw);
    assert.deepEqual(await readFile(f.protocolPath), before);
    await f.manager.restart();
    assert.deepEqual((await f.call('tc.command.values.get', query)).values, raw);

    const duplicateProtocol = path.join(f.resources, 'same-command-new-resource.json');
    await copyFile(f.protocolPath, duplicateProtocol);
    const secondResourceId = resourceId('source-protocol-2', '');
    const secondScope = { ...f.scope, sources: [...f.scope.sources, { id: 'source-protocol-2', modelId: f.scope.modelId, absolutePath: duplicateProtocol, type: 'file', displayName: '另一协议文件', category: 'protocol', resourceKind: 'tc_protocol' }] };
    const secondCall = (method: string, args: Record<string, unknown> = {}) => f.manager.call(method, { ...args, modelId: f.scope.modelId, scope: secondScope });
    await secondCall('tc.protocol.open', { protocolResourceId: secondResourceId });
    assert.deepEqual((await secondCall('tc.command.values.get', { protocolResourceId: secondResourceId, commandId: 'TC-DEMO' })).values, {});

    const otherId = resourceId('source-protocol', '');
    const otherScope = { ...f.scope, modelId: 'model-b', sources: f.scope.sources.map(source => ({ ...source, modelId: 'model-b' })) };
    const otherCall = (method: string, args: Record<string, unknown> = {}) => f.manager.call(method, { ...args, modelId: 'model-b', scope: otherScope });
    await otherCall('tc.protocol.open', { protocolResourceId: otherId });
    assert.deepEqual((await otherCall('tc.command.values.get', { protocolResourceId: otherId, commandId: 'TC-DEMO' })).values, {});

    const changed = JSON.parse(before.toString('utf8'));
    changed.commands[0].parameters[1].input_type = 'uint32'; changed.commands[0].parameters[1].output_type = 'uint32'; changed.commands[0].parameters[1].type = 'uint32';
    await writeFile(f.protocolPath, JSON.stringify(changed));
    await f.call('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    assert.deepEqual((await f.call('tc.command.values.get', query)).values, { Mode: '  ' });
    changed.commands[0].parameters[0].name = 'RenamedMode';
    await writeFile(f.protocolPath, JSON.stringify(changed));
    await f.call('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    assert.deepEqual((await f.call('tc.command.values.get', query)).values, {}, 'a field rename never maps the previous value by row position');
    await f.call('tc.command.values.clear', query);
    assert.deepEqual((await f.call('tc.command.values.get', query)).values, {});
    await assert.rejects(f.call('tc.command.values.update', { ...query, values: { Missing: '1' } }), hasCode('FIELD_NOT_FOUND'));
    await assert.rejects(f.call('tc.command.values.get', { protocolResourceId: resourceId('foreign-source', ''), commandId: 'TC-DEMO' }), hasCode('MODEL_SCOPE_DENIED'));
    assert.deepEqual(await readFile(f.protocolPath), Buffer.from(JSON.stringify(changed)));
  } finally { await f.dispose(); }
});

test('the API never uses ordinary protocol definition defaults as missing command inputs', async () => {
  const f = await tcFixture();
  try {
    const protocol = JSON.parse(await readFile(f.protocolPath, 'utf8'));
    protocol.commands[0].parameters[0] = { ...protocol.commands[0].parameters[0], input_value: 77, definition_default: '77', metadata: { definition_default: '77' }, required: true };
    protocol.commands[0].parameters[1] = { ...protocol.commands[0].parameters[1], input_value: 513, definition_default: '513', metadata: { definition_default: '513' }, required: false };
    const bytesBefore = Buffer.from(JSON.stringify(protocol)); await writeFile(f.protocolPath, bytesBefore);
    const q = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    await f.call('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    await assert.rejects(f.call('tc.command.preview', { ...q, parameters: { Value: '513' } }), hasCode('PARAMETER_REQUIRED'));
    await assert.rejects(f.call('tc.send.prepare', { ...q, parameters: { Value: '513' }, requestId: randomUUID() }), hasCode('PARAMETER_REQUIRED'));
    const omittedOptional = await f.call('tc.command.preview', { ...q, parameters: { Mode: 1 } });
    const explicitZero = await f.call('tc.command.preview', { ...q, parameters: { Mode: 1, Value: 0 } });
    assert.equal(omittedOptional.hex, explicitZero.hex, 'optional missing data zero-fills rather than using definition_default');
    assert.deepEqual(await readFile(f.protocolPath), bytesBefore, 'preview and send validation never rewrite user protocol definitions');
  } finally { await f.dispose(); }
});

test('a saved command ID edit atomically replaces the old definition ID and does not transfer its recent-input scope', async () => {
  const f = await tcFixture();
  try {
    const opened = await f.call('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    const oldQuery = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    const old = (await f.call('tc.command.describe', oldQuery)).definition as any;
    const raw = { Mode: '1', Value: '42' }, bindings = Object.fromEntries(old.parameters.map((field: any) => [field.name, { input_type: field.input_type, data_type: field.output_type, input_mode: field.input_mode ?? 'parameter' }]));
    await f.call('tc.command.values.update', { ...oldQuery, values: raw, bindings });
    assert.deepEqual((await f.call('tc.command.values.get', oldQuery)).values, raw);
    const definition = { ...old, command_id: 'TC-DEMO-RENAMED', name: '重命名指令' };
    const saved = await f.call('tc.protocol.update', {
      protocolResourceId: f.protocolResourceId,
      expectedVersion: opened.version,
      commandChanges: [
        { commandId: definition.command_id, definition },
        { commandId: old.command_id, remove: true },
      ],
    });
    const commands = await f.call('tc.command.list', { protocolResourceId: f.protocolResourceId, limit: 10 });
    assert.deepEqual((commands.commands as any[]).map(row => row.command_id), ['TC-DEMO-RENAMED']);
    assert.equal(((await f.call('tc.command.describe', { ...oldQuery, commandId: definition.command_id })).definition as any).name, '重命名指令');
    assert.deepEqual((await f.call('tc.command.values.get', { ...oldQuery, commandId: definition.command_id })).values, {});
    await assert.rejects(f.call('tc.command.describe', oldQuery), hasCode('COMMAND_NOT_FOUND'));
    assert.equal((await f.call('tc.command.values.clear', oldQuery)).status, 'OK', 'committing the rename removes the unreachable old input scope');
    assert.equal((await f.call('tc.command.values.get', { ...oldQuery, commandId: definition.command_id })).status, 'OK');
    const disk = JSON.parse(await readFile(f.protocolPath, 'utf8'));
    assert.deepEqual(disk.commands.map((command: any) => command.command_id), ['TC-DEMO-RENAMED']);
    assert.ok(saved.version);
  } finally { await f.dispose(); }
});

test('protocol command subset export emits only the explicitly selected IDs and preserves JSON metadata', async () => {
  const f = await tcFixture();
  f.scope.sources.find(source => source.id === 'source-dir')!.resourceKind = 'tc_protocol';
  try {
    const root = JSON.parse(await readFile(f.protocolPath, 'utf8'));
    root.catalogNote = { owner: 'preserved' };
    root.commands[0].parameters[0].metadata = { source: 'preserved-field-metadata' };
    root.commands.push({ ...structuredClone(root.commands[0]), command_id: 'TC-OTHER', name: '另一条指令' });
    await writeFile(f.protocolPath, JSON.stringify(root));
    const opened = await f.call('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    const sourceDefinition = ((await f.call('tc.protocol.snapshot', { protocolResourceId: f.protocolResourceId, offset: 0, limit: 20 })).commands as any[]).find(command => command.command_id === 'TC-DEMO');
    const draftDefinition = structuredClone(sourceDefinition); draftDefinition.name = '草稿中的单指令导出'; draftDefinition.category = '验证/草稿分类'; draftDefinition.parameters[0].metadata.exportNote = '草稿字段说明';
    const sourceBytes = await readFile(f.protocolPath);
    const json = await f.call('tc.protocol.export', { protocolResourceId: f.protocolResourceId, expectedVersion: opened.version, commandIds: ['TC-DEMO'], commandChanges: [{ commandId: 'TC-DEMO', definition: draftDefinition }], categories: ['验证/草稿分类', '验证'], sourceId: 'source-dir', relativePath: 'selected-command.json', format: 'json' });
    const jsonFile = JSON.parse(await readFile(String((json.file as any).path), 'utf8'));
    assert.deepEqual(jsonFile.commands.map((command: any) => command.command_id), ['TC-DEMO']);
    assert.equal(jsonFile.commands[0].name, '草稿中的单指令导出');
    assert.equal(jsonFile.commands[0].parameters[0].metadata.exportNote, '草稿字段说明');
    assert.deepEqual(jsonFile.catalogNote, { owner: 'preserved' });
    assert.deepEqual(jsonFile.commands[0].parameters[0].metadata, { source: 'preserved-field-metadata', exportNote: '草稿字段说明' });
    assert.deepEqual(jsonFile.categories, ['验证', '验证/草稿分类']);
    assert.deepEqual(await readFile(f.protocolPath), sourceBytes, 'exporting an unsaved draft leaves the source protocol untouched');

    const xml = await f.call('tc.protocol.export', { protocolResourceId: f.protocolResourceId, commandIds: ['TC-DEMO'], sourceId: 'source-dir', relativePath: 'selected-command.xml', format: 'xml' });
    const xmlText = await readFile(String((xml.file as any).path), 'utf8');
    assert.match(xmlText, /TC-DEMO/); assert.doesNotMatch(xmlText, /TC-OTHER/);
    const docx = await f.call('tc.protocol.export', { protocolResourceId: f.protocolResourceId, commandIds: ['TC-DEMO'], sourceId: 'source-dir', relativePath: 'selected-command.docx', format: 'docx' });
    const docxBytes = await readFile(String((docx.file as any).path)); assert.equal(docxBytes.subarray(0, 2).toString(), 'PK');
    await assert.rejects(f.call('tc.protocol.export', { protocolResourceId: f.protocolResourceId, commandIds: [], sourceId: 'source-dir', relativePath: 'empty-selection.json', format: 'json' }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(f.call('tc.protocol.export', { protocolResourceId: f.protocolResourceId, commandIds: ['NOT-IN-LIBRARY'], sourceId: 'source-dir', relativePath: 'foreign-selection.json', format: 'json' }), hasCode('COMMAND_NOT_FOUND'));
    const all = await f.call('tc.protocol.export', { protocolResourceId: f.protocolResourceId, sourceId: 'source-dir', relativePath: 'whole-library.json', format: 'json' });
    assert.deepEqual(JSON.parse(await readFile(String((all.file as any).path), 'utf8')).commands.map((command: any) => command.command_id), ['TC-DEMO', 'TC-OTHER']);
  } finally { await f.dispose(); }
});

test('BIN worksets are metadata-only, paged and persistent; verify/read see actual external bytes', async () => {
  const f = await tcFixture();
  try {
    for (let i = 0; i < 75; ++i) await writeFile(path.join(f.resources, `file-${i}.bin`), Buffer.from([i, 1, 2, 3]));
    const opened = await f.call('tc.bin.workset.openDirectory', { resourceId: resourceId('source-dir', '') }); assert.equal(opened.openedCount, 75); assert.equal(opened.payloadsRead, 0);
    const listed = await f.call('tc.bin.workset.list', { limit: 50 }); assert.equal((listed.items as any[]).length, 50); assert.equal(listed.payloadsRead, 0);
    assert.equal((await f.call('tc.bin.workset.list', { offset: 50 })).total, 75);
    const rid = resourceId('source-dir', 'file-0.bin'); const verified = await f.call('tc.bin.verify', { resourceId: rid });
    assert.equal((await f.call('tc.bin.read', { resourceId: rid, expectedVersion: verified.payloadHash })).hex, '00 01 02 03');
    await f.call('tc.bin.metadata.update', { resourceId: rid, metadata: { targetType: 'dynamics', payloadSemantics: 'full_datagram' } });
    await writeFile(path.join(f.resources, 'file-0.bin'), Buffer.from([9, 1, 2, 3]));
    await assert.rejects(f.call('tc.bin.read', { resourceId: rid, expectedVersion: verified.payloadHash }), hasCode('RESOURCE_CHANGED'));
    assert.equal((await f.call('tc.bin.read', { resourceId: rid })).hex, '09 01 02 03');
    await f.manager.restart(); assert.equal((await f.call('tc.bin.workset.list')).total, 75);
    assert.equal(((await f.call('tc.bin.metadata.get', { resourceId: rid })).metadata as any).targetType, 'dynamics');
    await f.call('tc.bin.workset.remove', { resourceId: rid }); assert.equal((await stat(path.join(f.resources, 'file-0.bin'))).isFile(), true);
    await f.call('tc.bin.workset.clear'); assert.equal((await f.call('tc.bin.workset.list')).total, 0);
  } finally { await f.dispose(); }
});
test('native resource resolution rejects traversal, foreign sources and Windows Junctions', async () => {
  const f = await tcFixture();
  try {
    await assert.rejects(f.call('tc.bin.describe', { resourceId: resourceId('foreign', '') }), hasCode('MODEL_SCOPE_DENIED'));
    await assert.rejects(f.call('tc.bin.describe', { resourceId: resourceId('source-dir', '../outside.bin') }), hasCode('OUTSIDE_REGISTERED_SCOPE'));
    const outside = path.join(f.root, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'private.bin'), 'outside'); await symlink(outside, path.join(f.resources, 'junction'), 'junction');
    await assert.rejects(f.call('tc.bin.read', { resourceId: resourceId('source-dir', 'junction/private.bin') }), hasCode('OUTSIDE_REGISTERED_SCOPE'));
    await assert.rejects(f.manager.call('tc.protocol.list', { modelId: 'another', scope: f.scope }), hasCode('MODEL_SCOPE_DENIED'));
    await assert.rejects(f.call('tc.protocol.create', { sourceId: 'source-dir', relativePath: 'not-authorized.json', path: f.protocolPath }), hasCode('INVALID_ARGUMENT'));
    await assert.rejects(access(path.join(f.resources, 'not-authorized.json')));
  } finally { await f.dispose(); }
});
test('persistent send authorization binds bytes, target and action; only one loopback datagram across restart', async () => {
  const f = await tcFixture(), receiver = createSocket('udp4'); const received: Buffer[] = [];
  receiver.on('message', b => received.push(b)); await new Promise<void>(resolve => receiver.bind(0, '127.0.0.1', resolve));
  try {
    await f.call('tc.interface.update', { targetType: 'standard', configuration: { host: '127.0.0.1', port: receiver.address().port, mode: 'simulation' } });
    const input = { requestId: randomUUID(), protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 513 } };
    const preview = await f.call('tc.command.preview', input);
    const prepared = await f.call('tc.send.prepare', input); assert.equal(prepared.status, 'PENDING_AUTH'); const request = prepared.request as any;
    await assert.rejects(f.call('tc.send.confirm', { requestId: input.requestId, approved: true, decision: 'approve', bindingMessage: request.bindingMessage }), hasCode('HUMAN_APPROVAL_REQUIRED'));
    assert.equal(received.length, 0);
    await assert.rejects(f.operator({ requestId: input.requestId, decision: 'approve', bindingMessage: request.bindingMessage + ' ' }), hasCode('HUMAN_APPROVAL_REQUIRED'));
    const confirmed = await f.operator({ requestId: input.requestId, decision: 'approve', bindingMessage: request.bindingMessage }); assert.equal(confirmed.status, 'LOCAL_UDP_WRITTEN'); assert.equal((confirmed.request as any).deviceResult, 'UNKNOWN');
    await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(received.length, 1); assert.equal(received[0].toString('hex'), String(preview.hex).replaceAll(' ', '').toLowerCase());
    assert.equal((await f.call('tc.send.prepare', input)).status, 'EXISTING_REQUEST');
    await assert.rejects(f.call('tc.send.prepare', { ...input, parameters: { Mode: 0, Value: 513 } }), hasCode('REQUEST_ID_CONFLICT'));
    await f.manager.restart(); assert.equal((await f.call('tc.send.prepare', input)).status, 'EXISTING_REQUEST');
    await f.operator({ requestId: input.requestId, decision: 'approve', bindingMessage: request.bindingMessage });
    await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(received.length, 1);
    const events = await f.call('event.query', { limit: 100 }); assert.ok((events.events as any[]).some(e => e.type === 'tc.send.udpWritten' && e.details.deviceResult === 'UNKNOWN'));
  } finally { receiver.close(); await f.dispose(); }
});
test('changed files/configuration, stale preview, expired approval, cancellation and oversized datagrams cannot send', async () => {
  const f = await tcFixture(), receiver = createSocket('udp4'); const received: Buffer[] = [];
  receiver.on('message', b => received.push(b)); await new Promise<void>(resolve => receiver.bind(0, '127.0.0.1', resolve));
  try {
    await f.call('tc.interface.update', { configuration: { host: '127.0.0.1', port: receiver.address().port } });
    const file = path.join(f.resources, 'one.bin'); await writeFile(file, Buffer.from([1, 2, 3])); const rid = resourceId('source-dir', 'one.bin');
    await f.call('tc.bin.metadata.update', { resourceId: rid, metadata: { targetType: 'standard', payloadSemantics: 'command_payload' } });
    const input = { requestId: randomUUID(), resourceId: rid }; let prepared = (await f.call('tc.send.prepare', input)).request as any;
    await writeFile(file, Buffer.from([4, 2, 3])); await assert.rejects(f.operator({ requestId: input.requestId, bindingMessage: prepared.bindingMessage, decision: 'approve' }), hasCode('RESOURCE_CHANGED'));
    const canceled = { ...input, requestId: randomUUID() }; prepared = (await f.call('tc.send.prepare', canceled)).request as any; await f.call('tc.command.abort', canceled); assert.equal((await f.operator({ requestId: canceled.requestId, bindingMessage: prepared.bindingMessage, decision: 'approve' })).status, 'EXISTING_REQUEST');
    const changed = { ...input, requestId: randomUUID() }; prepared = (await f.call('tc.send.prepare', changed)).request as any; await f.call('tc.interface.update', { configuration: { port: receiver.address().port + 1 } }); await assert.rejects(f.operator({ requestId: changed.requestId, bindingMessage: prepared.bindingMessage, decision: 'approve' }), hasCode('INTERFACE_CHANGED'));
    const expired = { ...input, requestId: randomUUID(), validityMs: 1 }; prepared = (await f.call('tc.send.prepare', expired)).request as any; await new Promise(resolve => setTimeout(resolve, 15)); await assert.rejects(f.operator({ requestId: expired.requestId, bindingMessage: prepared.bindingMessage, decision: 'approve' }), hasCode('APPROVAL_EXPIRED'));
    const command = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 513 } }; const preview = await f.call('tc.command.preview', command); await assert.rejects(f.call('tc.send.prepare', { ...command, requestId: randomUUID(), parameters: { Mode: 0, Value: 513 }, expectedPayloadHash: preview.payloadHash }), hasCode('PREVIEW_CHANGED'));
    await writeFile(file, Buffer.alloc(65508, 1)); await assert.rejects(f.call('tc.send.prepare', { resourceId: rid, requestId: randomUUID() }), hasCode('DATAGRAM_TOO_LARGE'));
    await assert.rejects(f.call('tc.interface.update', { configuration: { host: '192.0.2.1', mode: 'real' }, approved: true }), hasCode('HUMAN_APPROVAL_REQUIRED'));
    await assert.rejects(f.call('tc.interface.update', { configuration: { host: '192.0.2.1', mode: 'simulation' } }), hasCode('SIMULATION_TARGET_REQUIRED'));
    await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(received.length, 0);
  } finally { receiver.close(); await f.dispose(); }
});
test('long protocol field patches preserve unloaded rows; target overrides and parameter validation remain in Core', async () => {
  const f = await tcFixture();
  try {
    const data = JSON.parse(await readFile(f.protocolPath, 'utf8')); const definition = data.commands[0];
    definition.parameters = Array.from({ length: 1500 }, (_, i) => ({ name: `Field${i}`, input_type: 'uint16', output_type: 'uint16', input_value: 0 }));
    await writeFile(f.protocolPath, JSON.stringify(data));
    const q = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    const opened = await f.call('tc.protocol.open', q); const first = await f.call('tc.command.describe', { ...q, fieldLimit: 100 }); assert.equal((first.definition as any).parameters.length, 100); assert.equal(first.fieldCount, 1500);
    await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, fieldEdits: [{ action: 'update', index: 1499, patch: { definition_default: 99, remark: '最后一项已保存' } }] });
    const last = await f.call('tc.command.describe', { ...q, fieldOffset: 1499, fieldLimit: 1 }); assert.equal(last.fieldCount, 1500); assert.equal((last.definition as any).parameters[0].definition_default, 99);
    const saved = JSON.parse(await readFile(f.protocolPath, 'utf8')); assert.equal(saved.commands[0].parameters.length, 1500);
    const parameters = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`Field${i}`, 0]));
    const incomplete = { ...parameters }; delete incomplete.Field1499;
    await assert.rejects(f.call('tc.command.generate', { ...q, parameters: incomplete }), hasCode('PARAMETER_REQUIRED'));
    await assert.rejects(f.call('tc.command.generate', { ...q, parameters }), hasCode('COMMAND_TOO_LONG'));
    await assert.rejects(f.call('tc.command.preview', { ...q, parameters: { ...parameters, Field0: 'not a number' } }), hasCode('PARAMETER_INVALID'));
    saved.commands[0].parameters = saved.commands[0].parameters.slice(0, 2); await writeFile(f.protocolPath, JSON.stringify(saved)); await f.call('tc.protocol.open', q);
    const generated = await f.call('tc.command.generate', { ...q, parameters: { Field0: 1, Field1: 2 }, targetType: 'dynamics' }); assert.equal((generated.artifacts as any[])[0].target_type, 'dynamics');
  } finally { await f.dispose(); }
});
test('real ELF symbol parsing and address/symbol memory generation return ordered physical packets without sending', async () => {
  const f = await tcFixture();
  try {
    const format = { packet_id: '16 01', packet_control: 'C0 00' };
    const commands = [
      { command_id: 'MEM-WRITE', name: '内存修改', generator_type: 'memory_write', target_type: 'standard', format: { ...format, packet_type: '16' }, parameters: [] },
      { command_id: 'MEM-DUMP', name: '内存下卸', generator_type: 'memory_dump', target_type: 'standard', format: { ...format, packet_type: '17' }, parameters: [] },
    ];
    await writeFile(f.protocolPath, JSON.stringify({ commands }));
    const q = { protocolResourceId: f.protocolResourceId };
    const writeAt = (dataType: string, value: string, address = '0x20000000') => ({
      ...q, commandId: 'MEM-WRITE', addresses: [{ address, dataType, value }],
    });
    for (const type of ['uint8', 'int16']) {
      await assert.rejects(f.call('tc.memory.write.generate', writeAt(type, '1')), hasCode('MEMORY_GENERATE_FAILED'));
    }
    await assert.rejects(f.call('tc.memory.write.generate', writeAt('uint32', '1', '0x20000001')), hasCode('MEMORY_GENERATE_FAILED'));
    for (const [type, value] of [['uint32', '4294967296'], ['float32', '3.5e38'], ['float64', 'inf'], ['float32', 'nan']]) {
      await assert.rejects(f.call('tc.memory.write.generate', writeAt(type, value)), hasCode('INVALID_VALUE'));
    }
    const negative = await f.call('tc.memory.write.preview', writeAt('int32', '-0x1'));
    assert.match(String((negative.previews as any[])[0].hex), /FF FF FF FF/i);
    const written = await f.call('tc.memory.write.preview', { ...q, commandId: 'MEM-WRITE', addresses: [{ address: '0x20000000', dataType: 'uint32', value: 17 }] }); assert.equal(written.total, 1); assert.equal((written.previews as any[])[0].checksumValid, true);
    const dumped = await f.call('tc.memory.dump.preview', { ...q, commandId: 'MEM-DUMP', addresses: [{ address: '0x20000000', length: 200000 }] }); assert.ok(Number(dumped.total) > 1); assert.deepEqual((dumped.previews as any[]).map(p => p.physicalIndex), [0, 1, 2, 3]); assert.equal(dumped.sent, false);
    const generated = await f.call('tc.memory.dump.generate', { ...q, commandId: 'MEM-DUMP', addresses: [{ address: '0x20000000', length: 200000 }] }); assert.equal((generated.artifacts as any[]).length, 4); assert.equal(generated.sent, false);
    const firmware = path.join(f.resources, 'fixture.elf'); await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', firmware); const firmwareResourceId = resourceId('source-dir', 'fixture.elf');
    const selected = await f.call('tc.firmware.select', { firmwareResourceId }); assert.equal((selected.firmware as any).architecture, 'ARM');
    const symbols = await f.call('tc.symbol.search', { firmwareResourceId, query: 'NavSensorCalib.theta0_sum[0]' }); assert.ok((symbols.symbols as any[]).length);
    const symbol = (symbols.symbols as any[]).find(s => s.qualified_name === 'NavSensorCalib.theta0_sum[0]'); assert.ok(symbol);
    const symbolic = await f.call('tc.memory.write.preview', { ...q, firmwareResourceId, commandId: 'MEM-WRITE', qualifiedName: symbol.qualified_name, value: 18 }); assert.equal(symbolic.total, 1);
    const array = await f.call('tc.memory.write.preview', { ...q, firmwareResourceId, commandId: 'MEM-WRITE', operations: [{ qualifiedName: 'NavSensorCalib.theta0_sum', values: [18, 19], elementCount: 2 }] }); assert.equal(array.total, 1); assert.equal(array.sent, false); assert.match(String((array.previews as any[])[0].hex), /00 00 00 12 20 00 00 04 00 00 00 13/);
    await writeFile(firmware, Buffer.from('externally changed firmware')); await assert.rejects(f.call('tc.symbol.search', { firmwareResourceId, query: 'Nav' }), hasCode('FIRMWARE_CHANGED'));
  } finally { await f.dispose(); }
});
test('metadata list succeeds with actual Windows payload-read denial while explicit verify fails', async () => {
  const f = await tcFixture(); const file = path.join(f.resources, 'metadata-only.bin');
  const user = execFileSync('whoami', [], { encoding: 'utf8', windowsHide: true }).trim(); let denied = false;
  try {
    await writeFile(file, Buffer.alloc(128 * 1024, 7)); const rid = resourceId('source-dir', 'metadata-only.bin');
    await f.call('tc.bin.workset.openFile', { resourceId: rid });
    execFileSync('icacls', [file, '/deny', `${user}:(RD)`], { windowsHide: true, stdio: 'pipe' }); denied = true;
    const listed = await f.call('tc.bin.workset.refresh'); assert.equal((listed.items as any[]).length, 1); assert.equal((listed.items as any[])[0].file.size, 128 * 1024); assert.equal(listed.payloadsRead, 0);
    await assert.rejects(f.call('tc.bin.verify', { resourceId: rid }), hasCode('RESOURCE_READ_FAILED'));
  } finally {
    if (denied) execFileSync('icacls', [file, '/remove:d', user], { windowsHide: true, stdio: 'pipe' });
    await f.dispose();
  }
});
test('VTCBIN01 import reviews copies, preserves the source and extracts separate native-managed physical BINs', async () => {
  const f = await tcFixture();
  try {
    const q = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO' };
    const one = await f.call('tc.command.preview', { ...q, parameters: { Mode: 0, Value: 1 } });
    const two = await f.call('tc.command.preview', { ...q, parameters: { Mode: 1, Value: 2 } });
    const count = Buffer.alloc(4); count.writeUInt32BE(2); const parts = [Buffer.from('VTCBIN01'), count];
    for (const [name, preview] of [['first', one], ['second', two]] as const) { const id = Buffer.from(name), bytes = Buffer.from(String(preview.hex).replaceAll(' ', ''), 'hex'), idLength = Buffer.alloc(2), length = Buffer.alloc(4); idLength.writeUInt16BE(id.length); length.writeUInt32BE(bytes.length); parts.push(idLength, id, length, bytes); }
    const bytes = Buffer.concat(parts), source = path.join(f.resources, 'container.bin'); await writeFile(source, bytes); const rid = resourceId('source-dir', 'container.bin');
    const plan = await f.call('tc.bin.import', { resourceId: rid }); assert.equal(plan.status, 'IMPORT_REVIEW_REQUIRED'); assert.equal((plan.entries as any[]).length, 2);
    await assert.rejects(access(path.join(String(plan.destinationRoot), (plan.entries as any[])[0].relativePath)));
    await assert.rejects(f.call('tc.bin.import', { resourceId: rid, confirmCopy: true, expectedVersion: plan.sourceVersion }), hasCode('IMPORT_CONFIRMATION_REQUIRED'));
    f.scope.actor.kind = 'ui'; const imported = await f.call('tc.bin.import', { resourceId: rid, confirmCopy: true, expectedVersion: plan.sourceVersion }); assert.equal(imported.status, 'OK');
    for (const [index, entry] of (plan.entries as any[]).entries()) { const output = await readFile(path.join(String(plan.destinationRoot), entry.relativePath)); assert.equal(output.toString('hex'), String([one, two][index].hex).replaceAll(' ', '').toLowerCase()); }
    assert.deepEqual(await readFile(source), bytes);
    await assert.rejects(f.call('tc.send.prepare', { requestId: randomUUID(), resourceId: rid }), hasCode('BIN_CONTAINER_NOT_PHYSICAL'));
  } finally { await f.dispose(); }
});
test('public events page by cursor, filter, export and recover after an actual Runtime crash', async () => {
  const f = await tcFixture();
  try {
    const dataDirectory = path.join(f.resources, '数据'); await mkdir(dataDirectory, { recursive: true });
    f.scope.sources.push({ id: 'source-event-data', modelId: f.scope.modelId, absolutePath: dataDirectory, type: 'directory', displayName: '数据', category: '试验数据' });
    const request = { protocolResourceId: f.protocolResourceId, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 2 } };
    await f.call('tc.protocol.open', request);
    for (const requestId of ['event-page-first', 'event-page-interrupted'])
      assert.equal((await f.call('tc.send.prepare', { ...request, requestId })).status, 'PENDING_AUTH');
    const first = await f.call('event.query', { limit: 1 }); assert.equal((first.events as any[]).length, 1);
    const next = await f.call('event.subscribe', { after: first.cursor, limit: 1 }); assert.equal((next.events as any[]).length, 1); assert.ok(Number(next.cursor) > Number(first.cursor));
    const all = await f.call('event.query'); const ids = (all.events as any[]).map(e => e.seq); assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    const described = await f.call('event.describe', { eventId: (all.events as any[])[0].eventId }); assert.equal((described.event as any).modelId, 'model-a');
    const foreignScope = { ...f.scope, modelId: 'model-other', sources: [] }; const foreign = await f.manager.call('event.query', { modelId: 'model-other', scope: foreignScope }); assert.equal((foreign.events as any[]).length, 0);
    const destinations = await f.call('event.export.options'); assert.equal((destinations.default as any).sourceId, 'source-event-data');
    const exported = await f.call('event.export', { destination: { sourceId: 'source-event-data', relativePath: '事件记录' }, fileName: 'cursor_events.jsonl' }); assert.equal(exported.format, 'jsonl'); assert.ok(String(exported.path).replaceAll('\\', '/').toLowerCase().startsWith(dataDirectory.replaceAll('\\', '/').toLowerCase() + '/')); const rows = (await readFile(String(exported.path), 'utf8')).trim().split('\n').map(line => JSON.parse(line)); assert.equal(rows.length, (all.events as any[]).length); assert.ok(rows.every(row => row.modelId === 'model-a'));
    assert.equal((await f.call('event.query', { category: 'verdict' })).events instanceof Array, true); assert.equal((await f.call('event.query', { category: 'verdict' })).cursor, 0);
    const recovered = () => f.call('event.query', { category: 'diagnostic', type: 'runtime.recovered' });
    await f.manager.restart();
    assert.deepEqual((await recovered()).events, [], 'a graceful restart must not report a recovery');

    // Persist the state that exists just before a UDP write, without sending a datagram.
    const db = new DatabaseSync(path.join(f.root, 'runtime/events.sqlite'));
    try {
      const changed = db.prepare("UPDATE send_requests SET state='LOCAL_SENDING' WHERE requestId=?")
        .run('event-page-interrupted');
      assert.equal(changed.changes, 1);
    } finally { db.close(); }
    process.kill(f.manager.status().pid!);
    for (let attempts = 0; attempts < 100 && f.manager.status().state !== 'FAILED'; attempts++)
      await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.manager.status().state, 'FAILED');
    await f.manager.start();
    assert.equal(((await recovered()).events as any[]).length, 1);
    const business = (await f.call('event.query', { category: 'all' })).events as any[];
    const alerts = (await f.call('event.query', { category: 'alert' })).events as any[];
    assert.deepEqual(business.map(row => row.type), ['tc.send.requested', 'tc.send.requested', 'tc.send.uncertain']);
    assert.deepEqual(alerts.map(row => row.type), ['tc.send.uncertain']);
    assert.equal(alerts[0].status, 'STATE_UNCERTAIN');
    assert.deepEqual(
      ((await f.call('event.subscribe', { category: 'business', after: all.cursor })).events as any[]).map(row => row.type),
      ['tc.send.uncertain'],
    );
    await f.manager.restart();
    assert.equal(((await recovered()).events as any[]).length, 1, 'a clean restart leaves the historical recovery intact and adds no new one');
    assert.equal(((await f.call('event.query', { category: 'alert' })).events as any[]).length, 1, 'the interrupted request is not reopened or resent');
    await f.manager.stop(); const marker = JSON.parse(await readFile(path.join(f.root, 'runtime/run-state.json'), 'utf8')); assert.equal(marker.cleanShutdown, true);
    assert.match(await readFile(path.join(f.root, 'runtime/runtime.log'), 'utf8'), /Runtime process started/);
  } finally { await f.dispose(); }
});
test('IPC cancellation reaches an active native read and does not commit a verify result', async () => {
  const f = await tcFixture();
  try {
    const file = path.join(f.resources, 'cancel-read.bin'); const handle = await open(file, 'w'); await handle.truncate(256 * 1024 * 1024); await handle.close();
    const rid = resourceId('source-dir', 'cancel-read.bin'), cancellation = new AbortController();
    const reading = f.manager.call('tc.bin.verify', { modelId: f.scope.modelId, scope: f.scope, resourceId: rid }, cancellation.signal);
    const timer = setTimeout(() => cancellation.abort(), 5); await assert.rejects(reading, hasCode('REQUEST_CANCELLED')); clearTimeout(timer);
    const meta = await f.call('tc.bin.metadata.get', { resourceId: rid }); assert.equal((meta.metadata as any).lastVerifiedHash, undefined);
    assert.equal((await f.manager.call('runtime.health')).status, 'OK');
  } finally { await f.dispose(); }
});

 test('native protocol templates and command CRUD preserve all fields and support searched partial edits', async () => {
  const f = await tcFixture();
  f.scope.sources.find(source => source.id === 'source-dir')!.resourceKind = 'tc_protocol';
  try {
    const template = await f.call('tc.protocol.template', { generatorType: 'normal' });
    const definition = template.definition as any; definition.command_id = 'NEW'; definition.name = '新建指令';
    definition.parameters = Array.from({ length: 500 }, (_, i) => ({ name: `Field${i}`, input_type: 'uint08', output_type: 'uint08', definition_default: i % 256, metadata: { definition_default: i % 256 } }));
    let opened = await f.call('tc.protocol.create', { sourceId: 'source-dir', relativePath: 'created.json', definition });
    const q = { protocolResourceId: opened.resourceId, commandId: 'NEW' };
    const last = await f.call('tc.command.describe', { ...q, fieldQuery: 'Field499', fieldLimit: 10 }); assert.deepEqual(last.fieldIndices, [499]); assert.equal(last.matchedFieldCount, 1);
    opened = await f.call('tc.protocol.update', { ...q, expectedVersion: opened.version, fieldEdits: [{ action: 'update', index: 499, patch: { name: 'LastEdited' }, removeProperties: ['definition_default'] }] });
    const changed = await f.call('tc.command.describe', { ...q, fieldQuery: 'LastEdited' }); assert.equal(changed.fieldCount, 500); assert.equal((changed.definition as any).parameters[0].definition_default, undefined);
    opened = await f.call('tc.protocol.command.clone', { ...q, expectedVersion: opened.version, newCommandId: 'COPY', newName: '副本' }); assert.equal(opened.commandCount, 2);
    opened = await f.call('tc.protocol.command.remove', { ...q, commandId: 'COPY', expectedVersion: opened.version }); assert.equal(opened.commandCount, 1);
    opened = await f.call('tc.protocol.command.remove', { ...q, expectedVersion: opened.version }); assert.equal(opened.commandCount, 0);
    assert.equal((await f.call('tc.protocol.open', q)).commandCount, 0);
  } finally { await f.dispose(); }
 });



 test('large real UDP events page within IPC bounds while describe and export retain every actual byte', async () => {
  const f = await tcFixture(), receiver = createSocket('udp4'); let received = 0;
  receiver.on('message', b => { assert.equal(b.length, 65000); ++received; });
  try {
    const dataDirectory = path.join(f.resources, '数据'); await mkdir(dataDirectory, { recursive: true });
    f.scope.sources.push({ id: 'source-event-data', modelId: f.scope.modelId, absolutePath: dataDirectory, type: 'directory', displayName: '数据', category: '试验数据' });
    await new Promise<void>(resolve => receiver.bind(0,'127.0.0.1',resolve));
    const port = (receiver.address() as any).port;
    await assert.rejects(f.call('tc.interface.update', { config: { port } }), hasCode('INVALID_ARGUMENT'));
    await f.call('tc.interface.update', { targetType: 'standard', configuration: { host: '127.0.0.1', port, mode: 'simulation', enabled: true, wrapStandard: false } });
    const file = path.join(f.resources,'large-wire.bin'), resource = resourceId('source-dir','large-wire.bin');
    await writeFile(file,Buffer.alloc(65000,0x5a));
    await f.call('tc.bin.metadata.update',{resourceId:resource,metadata:{targetType:'standard',payloadSemantics:'full_datagram'}});
    for(let i=0;i<6;++i){const prepared = await f.call('tc.send.prepare',{resourceId:resource,requestId:randomUUID()});const request=prepared.request as any;const sent=await f.operator({requestId:request.requestId,bindingMessage:request.bindingMessage,decision:'approve'});assert.equal(sent.status,'LOCAL_UDP_WRITTEN');}
    await new Promise(resolve=>setTimeout(resolve,100));assert.equal(received,6);
    const page=await f.call('event.query',{limit:100});assert.ok(Buffer.byteLength(JSON.stringify(page))<1024*1024);
    const sent=(page.events as any[]).filter(e=>e.type==='tc.send.udpWritten');assert.equal(sent.length,6);assert.ok(sent.every(e=>e.detailsDeferred===true && !('hex' in e.details) && e.details.deviceResult==='UNKNOWN'));
    const full=await f.call('event.describe',{eventId:sent[0].eventId});assert.equal((full.event as any).details.hex.replaceAll(' ','').length,130000);
    const exported=await f.call('event.export',{category:'send',destination:{sourceId:'source-event-data',relativePath:'事件记录'},fileName:'udp_events.jsonl'});const rows=(await readFile(String(exported.path),'utf8')).trim().split('\n').map(s=>JSON.parse(s));assert.equal(rows.filter(e=>e.type==='tc.send.udpWritten' && e.details.hex.replaceAll(' ','').length===130000).length,6);
    await f.manager.restart();assert.equal(((await f.call('event.query',{type:'tc.send.udpWritten'})).events as any[]).length,6);
  } finally { receiver.close(); await f.dispose(); }
 });

 test('catalog source path changes invalidate cached protocol writes and approvals even for identical content', async () => {
  const f=await tcFixture();
  try{
    const opened=await f.call('tc.protocol.open',{protocolResourceId:f.protocolResourceId});const original=await readFile(f.protocolPath);
    const pending=await f.call('tc.send.prepare',{protocolResourceId:f.protocolResourceId,commandId:'TC-DEMO',parameters:{Mode:1,Value:2},requestId:randomUUID()});const request=pending.request as any;
    const replacement=path.join(f.resources,'relocated.json');await copyFile(f.protocolPath,replacement);
    const scope={...f.scope,sources:[{...f.scope.sources[1],absolutePath:replacement}]};
    const call=(method:string,args:Record<string,unknown>={})=>f.manager.call(method,{...args,scope,modelId:scope.modelId});
    await assert.rejects(call('tc.protocol.update',{protocolResourceId:f.protocolResourceId,commandId:'TC-DEMO',commandPatch:{name:'更新后'},expectedVersion:opened.version}),hasCode('PROTOCOL_CHANGED'));
    await assert.rejects(f.manager.confirmOperatorAction('tc.send.confirm',{requestId:request.requestId,bindingMessage:request.bindingMessage,decision:'approve',modelId:scope.modelId,scope}),hasCode('PROTOCOL_CHANGED'));
    assert.deepEqual(await readFile(f.protocolPath),original);assert.deepEqual(await readFile(replacement),original);
    const reopened=await call('tc.protocol.open',{protocolResourceId:f.protocolResourceId});
    await call('tc.protocol.update',{protocolResourceId:f.protocolResourceId,commandId:'TC-DEMO',commandPatch:{name:'更新后'},expectedVersion:reopened.version});
    assert.deepEqual(await readFile(f.protocolPath),original);assert.equal(JSON.parse(await readFile(replacement,'utf8')).commands[0].name,'更新后');
  }finally{await f.dispose();}
 });
