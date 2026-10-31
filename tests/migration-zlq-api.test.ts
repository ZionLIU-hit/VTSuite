import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { tcFixture } from './tc-fixtures.js';

const signal = () => new AbortController().signal;
function byRole(definition: any, role: string) {
  return definition.parameters.find((field: any) => field.packet_role === role);
}
const fixedHeader = { packet_version: 5, packet_type: 1, secondary_header_flag: 1, primary_apid: 0x05a3, sequence_flags: 2, sequence_count: 0, packet_counter: 0, spare: 0, secondary_apid: 0, source_address: 0, pus_version: 3, pus_flags: 0x0b };
function configureZlq(definition: any, id: string, name: string, common: Record<string, number>, includeBusiness = false) {
  definition.command_id = id;
  definition.name = name;
  definition.category = 'ZLQ验收';
  definition.target_type = 'standard';
  definition.packet_format = 'zlq';
  definition.format = { ...(definition.format ?? {}), packet_format: 'zlq' };
  for (const field of definition.parameters) {
    const role = field.packet_role;
    if (!role) continue;
    if (['service_type', 'service_subtype', 'destination_address'].includes(role)) {
      field.initial_value = common[role];
      field.input_mode = 'parameter';
      field.required = true;
      field.metadata = { ...(field.metadata ?? {}), definition_default: 0 };
    } else if (role === 'packet_checksum') {
      field.checksum = { algorithm: 'sum', start_field: 'packet[0]', end_field: 'payload[last]', result_type: 'uint16', byte_order: 'big' };
    } else if (role === 'packet_data_length') {
      field.input_mode = 'fixed';
      field.packet_field_automatic = true;
      field.packet_fixed_value_configured = false;
    } else {
      field.input_mode = 'fixed';
      field.fixed_value = fixedHeader[role as keyof typeof fixedHeader] ?? 0;
      field.packet_fixed_value_configured = true;
    }
  }
  definition.parameters = definition.parameters.filter((field: any) => field.packet_role || field.name !== '参数1');
  if (includeBusiness) definition.parameters.push({ name: 'PayloadWord', input_type: 'uint16', output_type: 'uint16', type: 'uint16', byte_order: 'big', required: true, input_mode: 'parameter' });
  return definition;
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-zlq-api-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const tc = await tcFixture(), library = createServices({ catalogPath: path.join(sandbox, 'catalog.json') });
  let workspace = 0;
  library.project.runtime = { createWorkspace: async () => ({ workspaceId: 'zlq-' + (++workspace) }), sessionWorkspace: async () => undefined };
  const modelRoot = path.join(sandbox, 'model'), protocolDirectory = path.join(modelRoot, '协议');
  await mkdir(protocolDirectory, { recursive: true });
  const model = await library.catalog.create({ name: 'ZLQ API闭环' }, signal());
  await library.catalog.change(signal(), data => { data.models.find(row => row.id === model.id)!.rootPath = modelRoot; });
  const source = await library.catalog.register({ modelId: model.id, path: protocolDirectory, category: '协议与配置' }, signal());
  const service = new TelecommandService(tc.manager, library, new EventsService(tc.manager, library));
  await service.initialize();
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel(method, { modelId: model.id, ...args }, signal());
  t.after(async () => { await service.dispose(); await tc.dispose(); });
  return { tc, sandbox, modelRoot, protocolDirectory, library, model, source, service, call };
}

test('Native JSON-RPC creates, previews, generates, reads and decodes a zlq protocol using only explicit header initial_value', async t => {
  const f = await fixture(t);
  try {
    const common = { service_type: 0xa5, service_subtype: 0x5a, destination_address: 0x89ab };
    const template = await f.call('tc.protocol.template', { generatorType: 'normal', packetFormat: 'zlq' });
    assert.equal((template.definition as any).packet_format, 'zlq');
    const definition = configureZlq(template.definition as any, 'ZLQ-NORMAL-API', 'ZLQ普通闭环', common, true);
    const memoryWriteTemplate = await f.call('tc.protocol.template', { generatorType: 'memory_write', packetFormat: 'zlq' });
    const memoryWrite = configureZlq(memoryWriteTemplate.definition as any, 'ZLQ-MEMORY-WRITE-ALTERNATE', 'ZLQ内存修改候选', common);
    const memoryDumpTemplate = await f.call('tc.protocol.template', { generatorType: 'memory_dump', packetFormat: 'zlq' });
    const memoryDump = configureZlq(memoryDumpTemplate.definition as any, 'ZLQ-MEMORY-DUMP-ALTERNATE', 'ZLQ内存下卸候选', common);
    const missingHeader = structuredClone(definition);
    missingHeader.command_id = 'ZLQ-MISSING-INITIAL';
    const serviceField = byRole(missingHeader, 'service_type');
    delete serviceField.initial_value;
    const created = await f.call('tc.protocol.create', {
      sourceId: f.source.id,
      relativePath: 'zlq.json',
      commands: [definition, memoryWrite, memoryDump],
    });
    assert.equal(created.status, 'OK');
    const protocolResourceId = created.resourceId as string;
    const reopened = await f.call('tc.command.describe', { protocolResourceId, commandId: 'ZLQ-NORMAL-API' });
    for (const [role, expected] of Object.entries(common)) {
      const field = (reopened.definition as any).parameters.find((row: any) => row.packet_role === role);
      assert.ok(field, 'stored packet role ' + role);
      assert.equal(field.initial_value, expected, 'initial_value persists for packet role ' + role);
    }
    const missingCreated = await f.call('tc.protocol.create', { sourceId: f.source.id, relativePath: 'zlq-no-initial.json', definition: missingHeader });
    assert.equal(missingCreated.status, 'OK');

    const args = { protocolResourceId, commandId: 'ZLQ-NORMAL-API', parameters: { PayloadWord: 0x1234 } };
    const preview = await f.call('tc.command.preview', args);
    assert.equal(preview.status, 'OK');
    assert.equal(preview.sendable, true);
    assert.equal(preview.checksumValid, true);
    // Independent golden copied from the fixed VTC CCSDS/PUS reference vector.
    const golden = 'BDA38000000D3BA55A000000000089AB123404A1';
    assert.equal(String(preview.hex).replaceAll(' ', '').toUpperCase(), golden);
    assert.equal(preview.totalBytes, 20);
    assert.equal(preview.protocolVersion, created.version);

    const before = await f.call('tc.artifact.list');
    await assert.rejects(
      f.call('tc.command.preview', { ...args, protocolResourceId: missingCreated.resourceId, commandId: 'ZLQ-MISSING-INITIAL' }),
      (error: any) => error.code === 'PARAMETER_REQUIRED'
    );
    await assert.rejects(
      f.call('tc.command.generate', { ...args, protocolResourceId: missingCreated.resourceId, commandId: 'ZLQ-MISSING-INITIAL' }),
      (error: any) => error.code === 'PARAMETER_REQUIRED'
    );
    const after = await f.call('tc.artifact.list');
    assert.equal((after.artifacts as any[]).length, (before.artifacts as any[]).length, 'missing required header value creates no BIN artifact');

    const generated = await f.call('tc.command.generate', args);
    assert.equal((generated.artifacts as any[]).length, 1);
    const artifact = (generated.artifacts as any[])[0];
    const read = await f.call('tc.bin.read', { resourceId: artifact.resourceId, offset: 0, length: 128 });
    assert.equal(String(read.hex).replaceAll(' ', '').toUpperCase(), golden);
    const decoded = await f.call('tc.bin.decode', { resourceId: artifact.resourceId, protocolResourceId });
    assert.equal((decoded.decoded as any).candidate_count, 1);
    assert.equal((decoded.decoded as any).status, 'UNIQUE_MATCH');
    assert.deepEqual((decoded.decoded as any).diagnostics, []);
    const match = (decoded.decoded as any).match;
    assert.equal(match.checksum_valid, true);
    assert.equal(match.parameters.PayloadWord, 0x1234);
    const businessField = (match.fields as any[]).find(value => value.name === 'PayloadWord');
    assert.ok(businessField);
    assert.equal(businessField.business_value, 0x1234);
    assert.equal(businessField.is_parameter, true);
    const businessRows = match.businessRows as any[];
    assert.equal(businessRows.length, 4);
    assert.deepEqual(businessRows.find(value => value.name === 'PayloadWord'), {
      name: 'PayloadWord', value: '4660', remark: '',
    });
    const decodedFields = (decoded.decoded as any).matches[0].fields as any[];
    for (const role of ['service_type', 'service_subtype', 'destination_address']) {
      const field = decodedFields.find(value => value.role === role);
      assert.ok(field, 'decoded field role ' + role);
      assert.equal(Number(field.raw_value), common[role as keyof typeof common]);
    }
  } finally {
    await f.service.dispose();
    await f.tc.dispose();
  }
});

test('Native zlq memory dump applies headerParameters to multiple ordered physical BINs without sending', async t => {
  const f = await fixture(t);
  try {
    const template = await f.call('tc.protocol.template', { generatorType: 'memory_dump', packetFormat: 'zlq' });
    const definition = configureZlq(template.definition as any, 'ZLQ-MEM-DUMP', 'ZLQ内存下卸', { service_type: 0x11, service_subtype: 0x22, destination_address: 0x3456 });
    const created = await f.call('tc.protocol.create', { sourceId: f.source.id, relativePath: 'memory-zlq.json', definition });
    assert.equal(created.status, 'OK');
    const firmwarePath = path.join(f.modelRoot, 'fixture.elf');
    await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', firmwarePath);
    const registered = await f.library.catalog.register({ modelId: f.model.id, path: firmwarePath, category: '代码与脚本' }, signal());
    const firmwareResourceId = resourceId(registered.id, '');
    const firmware = await f.call('tc.firmware.select', { firmwareResourceId });
    assert.equal(firmware.status, 'OK');
    const names = ['NavSensorCalib.theta0_sum[0]', 'MutableMatrix6x3[0][0]', 'NestedArrayContainer.nested[0][0]'];
    const results = await Promise.all(names.map(query => f.call('tc.symbol.search', { firmwareResourceId, firmwareVersion: (firmware as any).version, query })));
    const operations = names.map((name, index) => {
      const symbol = (results[index].symbols as any[]).find(value => value.qualified_name === name);
      assert.ok(symbol, 'fixture symbol ' + name);
      return { symbolId: symbol.id, qualifiedName: name, length: 4 };
    });
    const headerParameters = { service_type: 0x11, service_subtype: 0x22, destination_address: 0x3456 };
    const generated = await f.call('tc.memory.dump.generate', {
      protocolResourceId: created.resourceId as string,
      commandId: definition.command_id,
      firmwareResourceId,
      firmwareVersion: (firmware as any).version,
      operations,
      headerParameters,
    });
    assert.equal(generated.status, 'OK');
    assert.equal(generated.sent, false);
    const artifacts = generated.artifacts as any[];
    assert.ok(artifacts.length > 1);
    assert.deepEqual(artifacts.map(value => value.physical_index), artifacts.map((_, index) => index));
    for (const artifact of artifacts) {
      const read = await f.call('tc.bin.read', { resourceId: artifact.resourceId, offset: 0, length: 4096 });
      assert.equal(read.status, 'OK');
      const decoded = await f.call('tc.bin.decode', { resourceId: artifact.resourceId, protocolResourceId: created.resourceId as string });
      assert.equal((decoded.decoded as any).status, 'UNIQUE_MATCH');
      const fields = (decoded.decoded as any).matches[0].fields.filter((value: any) => value.role);
      const roleValues = Object.fromEntries(fields.map((value: any) => [value.role, Number(value.rawValue?.value ?? value.raw_value ?? value.value)]));
      assert.equal(roleValues.service_type, headerParameters.service_type, JSON.stringify(fields));
      assert.equal(roleValues.service_subtype, headerParameters.service_subtype, JSON.stringify(fields));
      assert.equal(roleValues.destination_address, headerParameters.destination_address, JSON.stringify(fields));
    }
    const events = await f.service.events.forModel('query', { modelId: f.model.id, type: 'tc.send.requested' }, signal()) as Record<string, any>;
    assert.equal(events.events.length, 0);
  } finally {
    await f.service.dispose();
    await f.tc.dispose();
  }
});

test('Native zlq memory write applies headerParameters and returns ordered decodable BIN artifacts without sending', async t => {
  const f = await fixture(t);
  try {
    const template = await f.call('tc.protocol.template', { generatorType: 'memory_write', packetFormat: 'zlq' });
    const definition = configureZlq(template.definition as any, 'ZLQ-MEM-WRITE', 'ZLQ内存修改', { service_type: 0x31, service_subtype: 0x42, destination_address: 0x8765 });
    const created = await f.call('tc.protocol.create', { sourceId: f.source.id, relativePath: 'memory-write-zlq.json', definition });
    assert.equal(created.status, 'OK');
    const firmwarePath = path.join(f.modelRoot, 'fixture-write.elf');
    await copyFile('native/vtsuite-runtime/tests/fixtures/firmware_fixture.elf', firmwarePath);
    const registered = await f.library.catalog.register({ modelId: f.model.id, path: firmwarePath, category: '代码与脚本' }, signal());
    const firmwareResourceId = resourceId(registered.id, '');
    const firmware = await f.call('tc.firmware.select', { firmwareResourceId });
    assert.equal(firmware.status, 'OK');
    const names = ['NavSensorCalib.theta0_sum[0]', 'MutableMatrix6x3[0][0]'];
    const results = await Promise.all(names.map(query => f.call('tc.symbol.search', { firmwareResourceId, firmwareVersion: (firmware as any).version, query })));
    const operations = names.map((name, index) => {
      const symbol = (results[index].symbols as any[]).find(value => value.qualified_name === name);
      assert.ok(symbol, 'fixture symbol ' + name);
      return { symbolId: symbol.id, qualifiedName: name, value: index === 0 ? 18 : 0x1234 };
    });
    const headerParameters = { service_type: 0x31, service_subtype: 0x42, destination_address: 0x8765 };
    const generated = await f.call('tc.memory.write.generate', {
      protocolResourceId: created.resourceId as string,
      commandId: definition.command_id,
      firmwareResourceId,
      firmwareVersion: (firmware as any).version,
      operations,
      headerParameters,
    });
    assert.equal(generated.status, 'OK');
    assert.equal(generated.sent, false);
    const artifacts = generated.artifacts as any[];
    assert.ok(artifacts.length >= 1);
    assert.deepEqual(artifacts.map(value => value.physical_index), artifacts.map((_, index) => index));
    for (const artifact of artifacts) {
      const read = await f.call('tc.bin.read', { resourceId: artifact.resourceId, offset: 0, length: 4096 });
      assert.equal(read.status, 'OK');
      const decoded = await f.call('tc.bin.decode', { resourceId: artifact.resourceId, protocolResourceId: created.resourceId as string });
      assert.equal((decoded.decoded as any).status, 'UNIQUE_MATCH');
      assert.equal((decoded.decoded as any).hex, read.hex);
      const fields = (decoded.decoded as any).matches[0].fields as any[];
      const roleValues = Object.fromEntries(fields.filter(value => value.role).map(value => [value.role, Number(value.raw_value)]));
      assert.equal(roleValues.service_type, headerParameters.service_type, JSON.stringify(fields));
      assert.equal(roleValues.service_subtype, headerParameters.service_subtype, JSON.stringify(fields));
      assert.equal(roleValues.destination_address, headerParameters.destination_address, JSON.stringify(fields));
    }
    const events = await f.service.events.forModel('query', { modelId: f.model.id, type: 'tc.send.requested' }, signal()) as Record<string, any>;
    assert.equal(events.events.length, 0);
  } finally {
    await f.service.dispose();
    await f.tc.dispose();
  }
});
