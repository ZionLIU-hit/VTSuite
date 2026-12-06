import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { apply as installTelecommandPlugin } from '../packages/vtsuite-telecommand/src/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { setup } from './telecommand-tools.test.js';
const code = (expected: string) => (error: any) => error.code === expected;

test('prepare-by-name directly prepares a unique full name without a prior command list', async () => {
  const f = await setup();
  try {
    const prepareTool = f.tools.find(tool => tool.name === 'vtsuite_tc_command_prepare_by_name')!;
    assert.match(prepareTool.description, /完整指令名称时直接调用/);
    assert.match((prepareTool.parameters as any).properties.protocolResourceId.description, /当前型号上下文.*已知时直接使用/);
    const direct = await f.run('command_prepare_by_name', { protocolResourceId: f.protocol, commandName: '测试指令', parameters: { Mode: 1, Value: 7 } });
    assert.equal(direct.status, 'OK'); assert.equal(direct.commandId, 'TC-DEMO'); assert.equal(direct.sent, false); assert.equal(direct.createsSendRequest, false);
  } finally { await f.dispose(); }
});

test('prepare-by-name requires exact names and disambiguates duplicates; Native rejects illegal fields without sending', async () => {
  const f = await setup();
  try {
    const source = JSON.parse(await readFile(f.protocolPath, 'utf8'));
    source.commands.push({ ...source.commands[0], command_id: 'TC-OTHER' }); await writeFile(f.protocolPath, JSON.stringify(source));
    const q = { protocolResourceId: f.protocol, commandName: '测试指令', parameters: { Mode: 1, Value: 7 } };
    const ambiguous = await f.run('command_prepare_by_name', q); assert.equal(ambiguous.status, 'COMMAND_AMBIGUOUS'); assert.equal(ambiguous.detail.candidates.length, 2);
    const prepared = await f.run('command_prepare_by_name', { ...q, commandId: 'TC-OTHER' });
    assert.equal(prepared.status, 'OK'); assert.equal(prepared.commandId, 'TC-OTHER'); assert.equal(prepared.sent, false); assert.equal(prepared.createsSendRequest, false); assert.equal(prepared.fieldCount, 2);
    const missing = await f.run('command_prepare_by_name', { ...q, commandId: 'TC-OTHER', parameters: {} }); assert.equal(missing.status, 'VT_INPUT_REQUIRED'); assert.equal(missing.fields.length, 2); assert.equal(missing.hex, undefined);
    const native = await f.service.forAgent('tc.command.preview', { protocolResourceId: f.protocol, commandId: 'TC-OTHER', parameters: q.parameters }, 'session-tool-a', f.signal); assert.equal(prepared.hex, native.hex);
    assert.notEqual((await f.run('command_prepare_by_name', { ...q, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 1001 } })).status, 'OK');
    assert.equal((await f.run('command_prepare_by_name', { ...q, protocolResourceId: resourceId(f.foreign.id, '') })).status, 'MODEL_SCOPE_DENIED');
    assert.equal((await f.run('command_prepare_by_name', { ...q, commandName: '测试' })).status, 'COMMAND_NOT_FOUND');
    assert.equal((await f.run('event_query')).events.filter((e: any) => e.type === 'tc.send.requested').length, 0);
  } finally { await f.dispose(); }
});

test('JSON proposal preserves source, metadata and diff; only trusted approval applies the immutable draft atomically', async () => {
  const f = await setup();
  try {
    const original = await readFile(f.protocolPath); const opened = await f.run('protocol_describe', { protocolResourceId: f.protocol });
    const proposal = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, categories: ['新分类'], changes: [{ commandId: 'TC-DEMO', commandPatch: { category: '新分类', description: '审批后保存' }, fieldEdits: [{ index: 1, patch: { unit: 'V', remark: '范围保持不变' } }] }] });
    assert.equal(proposal.status, 'PROPOSED'); assert.equal(proposal.validation.status, 'OK'); assert.ok(proposal.diff[0].changes.some((d: any) => d.path.includes('/parameters/1/unit'))); assert.deepEqual(await readFile(f.protocolPath), original);
    const q = { draftId: proposal.draftId, expectedVersion: proposal.expectedVersion };
    assert.equal((await f.run('protocol_edit_apply', { ...q, approved: true, operatorProof: 'fake' })).status, 'HUMAN_APPROVAL_REQUIRED'); assert.deepEqual(await readFile(f.protocolPath), original);
    // Exercise the plugin's official approval.request seam with a controlled approver.
    let outcome = 'rejected', prompted = 0; const registered: any[] = [], cleanup: (() => Promise<void>)[] = [];
    const context = { vtsuiteRuntime: f.manager, vtsuiteEvents: f.service.events,
      get: (name: string) => name === 'vtsuiteLibrary' ? f.library : name === 'approval' ? { request: async (request: any) => { prompted++; assert.equal(request.toolName, 'vtsuite_tc_protocol_edit_apply'); assert.ok(request.reason.includes(proposal.draftId)); assert.ok(request.reason.includes('范围保持不变')); return outcome; } } : undefined,
      provide: () => {}, inject: () => () => {}, effect: (effect: () => () => Promise<void>) => cleanup.push(effect()), tools: { register: (tool: any) => { registered.push(tool); return () => { const index = registered.indexOf(tool); if (index >= 0) registered.splice(index, 1); }; } } };
    installTelecommandPlugin(context as never);
    const apply = () => registered.find(t => t.name.endsWith('_protocol_edit_apply')).execute(q, { name: 'vtsuite_tc_protocol_edit_apply', callId: 'controlled-approval-call', signal: f.signal, agent: { id: 'session-tool-a' } }) as Promise<any>;
    let applied: any;
    try {
      assert.equal((await apply()).status, 'HUMAN_APPROVAL_REQUIRED'); assert.deepEqual(await readFile(f.protocolPath), original);
      outcome = 'allowed-once'; applied = await apply(); assert.equal(applied.status, 'OK'); assert.equal(applied.sent, false); assert.equal((await apply()).alreadyApplied, true); assert.equal(prompted, 2);
    } finally { for (const dispose of cleanup) await dispose(); }
    const saved = JSON.parse(await readFile(f.protocolPath, 'utf8')); assert.equal(saved.commands[0].category, '新分类'); assert.equal(saved.commands[0].parameters[1].unit, 'V'); assert.equal(saved.commands[0].parameters[1].max, 1000);
    await assert.rejects(f.service.forAgent('tc.protocol.update', { protocolResourceId: f.protocol, expectedVersion: applied.version, commands: [] }, 'session-tool-a', f.signal), code('OPERATOR_ONLY'));
    await assert.rejects(f.service.forAgent('tc.command.inputs.clear', { protocolResourceId: f.protocol, commandId: 'TC-DEMO' }, 'session-tool-a', f.signal), code('OPERATOR_ONLY'));
  } finally { await f.dispose(); }
});

test('proposal reads long command fields by page and preserves unloaded tail metadata', async () => {
  const f = await setup();
  try {
    const source = JSON.parse(await readFile(f.protocolPath, 'utf8'));
    source.commands[0].parameters = Array.from({ length: 501 }, (_, index) => ({ name: `Field${index}`, input_type: 'uint08', output_type: 'uint08', required: true, metadata: { retained: index } }));
    await writeFile(f.protocolPath, JSON.stringify(source));
    const opened = await f.run('protocol_describe', { protocolResourceId: f.protocol });
    const draft = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, changes: [{ commandId: 'TC-DEMO', fieldEdits: [{ index: 500, patch: { unit: 'ms' } }] }] });
    assert.equal(draft.status, 'PROPOSED'); assert.equal(draft.commandChanges[0].definition.parameters.length, 501); assert.equal(draft.commandChanges[0].definition.parameters[500].metadata.retained, 500);
    const applied = await f.service.applyAgentProposal({ draftId: draft.draftId, expectedVersion: draft.expectedVersion }, 'session-tool-a', f.signal, async () => true); assert.equal(applied.status, 'OK');
    const saved = JSON.parse(await readFile(f.protocolPath, 'utf8')); assert.equal(saved.commands[0].parameters.length, 501); assert.equal(saved.commands[0].parameters[500].unit, 'ms'); assert.equal(saved.commands[0].parameters[0].metadata.retained, 0);
  } finally { await f.dispose(); }
});

test('Agent proposal validation does not cancel an in-flight UI protocol upload', async () => {
  const f = await setup();
  try {
    const q = { modelId: f.model.id, protocolResourceId: f.protocol };
    const opened = await f.service.forModel('tc.protocol.open', q, f.signal);
    const upload = await f.service.forModel('tc.protocol.patch.begin', { ...q, expectedVersion: opened.version }, f.signal);
    const definition = (await f.service.forModel('tc.command.describe', { ...q, commandId: 'TC-DEMO' }, f.signal)).definition as any;
    definition.name = 'UI 草稿';
    await f.service.forModel('tc.protocol.patch.append', { ...q, uploadId: upload.uploadId, commandChanges: [{ commandId: 'TC-DEMO', definition }] }, f.signal);
    const agent = await f.run('protocol_edit_propose', { ...q, expectedVersion: opened.version, changes: [{ commandId: 'TC-DEMO', commandPatch: { name: 'Agent 草稿' } }] }); assert.equal(agent.status, 'PROPOSED');
    const result = await f.service.forModel('tc.protocol.update', { ...q, expectedVersion: opened.version, uploadId: upload.uploadId }, f.signal); assert.equal(result.status, 'OK');
    assert.equal(JSON.parse(await readFile(f.protocolPath, 'utf8')).commands[0].name, 'UI 草稿');
    await assert.rejects(f.service.applyAgentProposal({ draftId: agent.draftId, expectedVersion: agent.expectedVersion }, 'session-tool-a', f.signal, async () => true), code('VERSION_CONFLICT'));
  } finally { await f.dispose(); }
});

test('repointing a registered source to identical bytes invalidates the old proposal even after Runtime restart', async () => {
  const f = await setup();
  try {
    const original = await readFile(f.protocolPath), opened = await f.run('protocol_describe', { protocolResourceId: f.protocol });
    const draft = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, changes: [{ commandId: 'TC-DEMO', commandPatch: { name: '不得写入重定位文件' } }] }); assert.equal(draft.status, 'PROPOSED');
    const relocated = path.join(f.resources, 'same-bytes.json'); await copyFile(f.protocolPath, relocated);
    await f.library.catalog.updateSource({ sourceId: f.source.id, path: relocated }, f.signal); await f.manager.restart();
    await assert.rejects(f.service.applyAgentProposal({ draftId: draft.draftId, expectedVersion: draft.expectedVersion }, 'session-tool-a', f.signal, async () => true), code('VERSION_CONFLICT'));
    assert.deepEqual(await readFile(f.protocolPath), original); assert.deepEqual(await readFile(relocated), original);
  } finally { await f.dispose(); }
});

test('invalid proposals and external version conflicts retain drafts across Host/Runtime restart; XML is never silently converted', async () => {
  const f = await setup();
  f.scope.sources.find(source => source.id === 'source-dir')!.resourceKind = 'tc_protocol';
  try {
    const before = await readFile(f.protocolPath), source = JSON.parse(before.toString()); const opened = await f.run('protocol_describe', { protocolResourceId: f.protocol });
    const invalid = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, changes: [{ commandId: 'NEW', definition: { ...source.commands[0], packet_format: 'tw2', generator_type: 'normal', version: '1.0', format: { ...source.commands[0].format, checksum_bytes: 1, include_header: true, auto_reserve: false, fill_byte: '00' }, parameters: source.commands[0].parameters.map((field: any) => ({ ...field, input_mode: 'parameter', byte_order: field.byte_order ?? 'big' })) } }] });
    assert.equal(invalid.status, 'DRAFT_INVALID'); assert.equal(invalid.draftPreserved, true); assert.deepEqual(await readFile(f.protocolPath), before);
    const valid = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, changes: [{ commandId: 'TC-DEMO', commandPatch: { name: '草稿名称' } }] }); assert.equal(valid.status, 'PROPOSED');
    source.commands[0].name = '外部保存'; await writeFile(f.protocolPath, JSON.stringify(source)); const external = await readFile(f.protocolPath);
    await f.manager.restart();
    const replacement = new TelecommandService(f.manager, f.library, f.service.events);
    try {
      await replacement.initialize();
      await assert.rejects(replacement.applyAgentProposal({ draftId: valid.draftId, expectedVersion: valid.expectedVersion }, 'session-tool-a', f.signal, async () => true), code('VERSION_CONFLICT'));
      const scope = await replacement.access.forAgent('session-tool-a', undefined, f.signal);
      assert.equal((await replacement.agentWorkflows.review({ draftId: valid.draftId }, scope, f.signal)).state, 'CONFLICT');
      await assert.rejects(replacement.applyAgentProposal({ draftId: valid.draftId, expectedVersion: valid.expectedVersion }, 'session-tool-b', f.signal, async () => true), code('DRAFT_NOT_FOUND'));
    } finally { await replacement.dispose(); }
    assert.deepEqual(await readFile(f.protocolPath), external);
    const xmlPath = path.join(f.resources, 'catalog.xml');
    await f.call('tc.protocol.export', { protocolResourceId: f.protocolResourceId, sourceId: 'source-dir', relativePath: 'catalog.xml', format: 'xml' });
    const registered = await f.library.catalog.register({ modelId: f.model.id, path: xmlPath, resourceKind: 'tc_protocol' }, f.signal); const rid = resourceId(registered.id, ''); const xml = await readFile(xmlPath);
    assert.equal((await f.run('protocol_edit_propose', { protocolResourceId: rid, expectedVersion: '', changes: [] })).status, 'JSON_LIBRARY_REQUIRED'); assert.deepEqual(await readFile(xmlPath), xml);
  } finally { await f.dispose(); }
});

test('explicit firmware searches do not change persistent selection; same symbol names stay version and resource bound', async () => {
  const f = await setup();
  try {
    const a = path.join(f.resources, 'a.elf'), b = path.join(f.resources, 'b.elf');
    await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', a); await copyFile(a, b); await appendFile(b, Buffer.from([0]));
    const sa = await f.library.catalog.register({ modelId: f.model.id, path: a }, f.signal), sb = await f.library.catalog.register({ modelId: f.model.id, path: b }, f.signal);
    const ar = resourceId(sa.id, ''), br = resourceId(sb.id, '');
    await f.service.forModel('tc.firmware.select', { modelId: f.model.id, firmwareResourceId: ar }, f.signal);
    const results = await f.run('symbol_search', { firmwareResourceId: br, query: 'NavSensorCalib.theta0_sum' }); assert.equal(results.status, 'OK'); assert.equal(results.symbols.length, 3);
    assert.equal((await f.service.forModel('tc.firmware.status', { modelId: f.model.id }, f.signal)).resourceId, ar);
    await f.manager.restart(); assert.equal((await f.service.forModel('tc.firmware.status', { modelId: f.model.id }, f.signal)).resourceId, ar);
    await appendFile(b, Buffer.from([0]));
    await assert.rejects(f.service.forModel('tc.symbol.search', { modelId: f.model.id, firmwareResourceId: br, firmwareVersion: results.firmwareVersion, query: 'Nav' }, f.signal), code('FIRMWARE_CHANGED'));
    const fresh = await f.run('symbol_search', { firmwareResourceId: br, query: 'NavSensorCalib.theta0_sum[0]' }); assert.equal(fresh.status, 'OK'); assert.notEqual(fresh.firmwareVersion, results.firmwareVersion);
    assert.equal((await f.service.forModel('tc.firmware.status', { modelId: f.model.id }, f.signal)).resourceId, ar);
  } finally { await f.dispose(); }
});

test('memory generation returns actual registered BINs in Native physical order, rejects old versions and mismatched symbol IDs', async () => {
  const f = await setup();
  try {
    const format = { packet_id: '16 01', packet_control: 'C0 00' };
    await writeFile(f.protocolPath, JSON.stringify({ commands: [
      { command_id: 'MW', name: '修改', generator_type: 'memory_write', target_type: 'standard', format: { ...format, packet_type: '16' }, parameters: [] },
      { command_id: 'MD', name: '下卸', generator_type: 'memory_dump', target_type: 'standard', format: { ...format, packet_type: '17' }, parameters: [] },
    ] }));
    const file = path.join(f.resources, 'symbols.elf'); await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', file); const source = await f.library.catalog.register({ modelId: f.model.id, path: file }, f.signal); const firmwareResourceId = resourceId(source.id, '');
    const names = ['NavSensorCalib.theta0_sum[0]', 'MutableMatrix6x3[0][0]', 'NestedArrayContainer.nested[0][0]'];
    const pages = await Promise.all(names.map(query => f.run('symbol_search', { firmwareResourceId, query })));
    const found = pages[0]; assert.equal(found.status, 'OK');
    const symbols = names.map((name, index) => pages[index].symbols.find((s: any) => s.qualified_name === name)); assert.ok(symbols.every(Boolean));
    const common = { protocolResourceId: f.protocol, firmwareResourceId, firmwareVersion: found.firmwareVersion };
    const ops = symbols.map(s => ({ symbolId: s.id, qualifiedName: s.qualified_name }));
    const preview = await f.run('memory_preview', { ...common, operation: 'dump', commandId: 'MD', operations: ops }); assert.equal(preview.status, 'OK'); assert.ok(preview.total > 1);
    const generated = await f.run('memory_generate', { ...common, operation: 'dump', commandId: 'MD', operations: ops }); assert.equal(generated.status, 'OK'); assert.equal(generated.sent, false); assert.equal(generated.artifacts.length, preview.total);
    for (let index = 0; index < generated.artifacts.length; index++) {
      const artifact = generated.artifacts[index]; assert.equal(artifact.physicalIndex, index); assert.ok(artifact.resourceId);
      const bytes = await readFile(artifact.path); assert.equal(bytes.toString('hex').toUpperCase(), preview.previews[index].hex.replaceAll(' ', ''));
    }
    const written = await f.run('memory_generate', { ...common, operation: 'write', commandId: 'MW', operations: [{ ...ops[0], value: 18 }] }); assert.equal(written.status, 'OK'); assert.equal(written.sent, false);
    assert.equal((await f.run('memory_generate', { ...common, operation: 'write', commandId: 'MW', operations: [{ symbolId: ops[0].symbolId, qualifiedName: ops[1].qualifiedName, value: 1 }] })).status, 'SYMBOL_NOT_FOUND');
    assert.equal((await f.run('memory_generate', { ...common, firmwareVersion: 'stale', operation: 'write', commandId: 'MW', operations: [{ ...ops[0], value: 1 }] })).status, 'FIRMWARE_CHANGED');
    assert.equal((await f.run('event_query')).events.filter((e: any) => e.type === 'tc.send.requested').length, 0);
  } finally { await f.dispose(); }
});

test('GUI inputs aliases share CommandValueStore across restart without editing definitions; no Agent input API is exposed', async () => {
  const f = await setup();
  try {
    const before = await readFile(f.protocolPath), q = { modelId: f.model.id, protocolResourceId: f.protocol, commandId: 'TC-DEMO' };
    const put = await f.service.forModel('tc.command.inputs.put', { ...q, values: { Mode: '-', Value: '0x' }, bindings: { Mode: { input_type: 'uint08', data_type: 'uint08', input_mode: 'parameter' }, Value: { input_type: 'uint16', data_type: 'uint16Inv', input_mode: 'parameter' } } }, f.signal);
    assert.equal(put.status, 'OK'); await f.manager.restart(); assert.deepEqual((await f.service.forModel('tc.command.inputs.get', q, f.signal)).values, { Mode: '-', Value: '0x' });
    assert.deepEqual((await f.service.forModel('tc.command.values.get', q, f.signal)).values, put.values);
    await f.service.forModel('tc.command.inputs.clear', q, f.signal); assert.deepEqual((await f.service.forModel('tc.command.values.get', q, f.signal)).values, {}); assert.deepEqual(await readFile(f.protocolPath), before);
    await assert.rejects(f.service.forAgent('tc.command.inputs.put', q, 'session-tool-a', f.signal), code('OPERATOR_ONLY'));
  } finally { await f.dispose(); }
});

test('read-only send status and event describe recover original bytes after BIN edits; duplicates and denied approval never resend', async () => {
  const f = await setup(), receiver = createSocket('udp4'), received: Buffer[] = [];
  receiver.on('message', bytes => received.push(bytes)); await new Promise<void>(resolve => receiver.bind(0, '127.0.0.1', resolve));
  try {
    await f.service.forModel('tc.interface.update', { modelId: f.model.id, configuration: { host: '127.0.0.1', port: receiver.address().port, mode: 'simulation' } }, f.signal);
    const q = { protocolResourceId: f.protocol, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 2 } };
    const generated = await f.run('command_generate', q), bin = generated.artifacts[0];
    const requestId = randomUUID(); const prepared = await f.run('send_prepare', { resourceId: bin.resourceId, requestId });
    assert.equal((await f.run('send_status', { requestId })).request.state, 'PENDING_AUTH');
    const denied = await f.service.confirmForOperator({ modelId: f.model.id, requestId, bindingMessage: prepared.request.bindingMessage, decision: 'deny' }, f.signal); assert.equal(denied.status, 'AUTH_REJECTED');
    assert.equal((await f.run('send_prepare', { resourceId: bin.resourceId, requestId })).request.state, 'AUTH_REJECTED');
    const sentId = randomUUID(); const ready = await f.run('send_prepare', { resourceId: bin.resourceId, requestId: sentId });
    const sent = await f.service.confirmForOperator({ modelId: f.model.id, requestId: sentId, bindingMessage: ready.request.bindingMessage, decision: 'approve' }, f.signal); assert.equal(sent.status, 'LOCAL_UDP_WRITTEN');
    await writeFile(bin.path, Buffer.from([1, 2, 3])); await f.manager.restart();
    assert.equal((await f.run('send_prepare', { resourceId: bin.resourceId, requestId: sentId })).request.state, 'LOCAL_UDP_WRITTEN'); assert.equal(received.length, 1);
    const list = await f.run('event_query', { type: 'tc.send.udpWritten' }); assert.equal(list.events.length, 1); assert.equal(list.events[0].details.hex, undefined);
    const detail = await f.run('event_describe', { eventId: list.events[0].eventId }); assert.equal(detail.status, 'OK'); assert.equal(detail.event.details.hex, ready.request.hex); assert.equal(detail.event.details.deviceResult, 'UNKNOWN');
    assert.equal((await f.run('event_describe', { eventId: list.events[0].eventId }, 'session-tool-b')).status, 'EVENT_NOT_FOUND');
  } finally { receiver.close(); await f.dispose(); }
});
