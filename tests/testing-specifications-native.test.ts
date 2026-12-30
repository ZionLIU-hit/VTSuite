import { binLinkRows, rebindBins } from '../packages/vtsuite-testing-ui/src/bin-links.js';
import { loadBinFiles } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { nativeCommunicationSettings, parseSaved } from '../packages/vtsuite-library/src/catalog/communication-settings.js';
import { exportDelivery, type FrozenPublication } from '../packages/vtsuite-testing/src/delivery.js';
import { parseJsonSpecification } from '../packages/vtsuite-testing-ui/src/json-import.js';
import { tcFixture } from './tc-fixtures.js';

const textStep = (step_id: string) => ({ step_id, step_kind: 'TEXT', step_name: step_id });
const callStep = (step_id: string, specification_id: string, publication_revision?: number) => ({
  ...textStep(step_id),
  step_kind: 'CALL',
  payload: { specification_id, publication_revision },
});

async function fixture() {
  const native = await tcFixture();
  await native.manager.acquire('testing-specifications', ['test']);
  const privateDir = path.join(native.resources, '.vtsuite');
  await mkdir(privateDir, { recursive:true });
  const file = path.join(privateDir, 'communications.json');
  const endpoint = { host:'127.0.0.1', port:50321, mode:'simulation', enabled:true, wrapStandard:false };
  const scope = { ...native.scope, actor: { kind: 'ui' }, interfaceConfigurations:nativeCommunicationSettings(undefined) };
  const configure = async (settings: object) => {
    const bytes = Buffer.from(JSON.stringify(settings));
    scope.interfaceConfigurations = nativeCommunicationSettings(parseSaved(bytes));
    await writeFile(file, bytes);
  };
  await configure({ schemaVersion:1, revision:'legacy', dynamics:{...endpoint,port:50322},
    standard:{...endpoint,standardPrefix:'EB65EB65',standardPrefixEncoding:'hex'} });
  const call = (method: string, args: Record<string, unknown> = {}) =>
    native.manager.call(method, { ...args, scope, modelId: scope.modelId });
  const save = async (id: string, steps: unknown[], expectedRevision?: string) =>
    (await call('test.spec.saveDraft', {
      specification: { specification_id: id, name: id, steps }, expectedRevision,
    })).specification as Record<string, any>;
  const publish = async (specificationId: string, revision: string) => {
    const pending = await call('test.spec.submitReview', { specificationId, expectedRevision: revision });
    const args = { specificationId, expectedRevision: (pending.specification as Record<string, any>).revision };
    const review = await call('test.publish.review', args);
    return (await native.manager.confirmOperatorAction('test.publish.approve', {
      ...args, bindingMessage: review.bindingMessage, scope, modelId: scope.modelId,
    })).publication as Record<string, any>;
  };
  return { ...native, scope, call, save, publish, configure, file };
}

test('approval freezes protocol commands without creating BINs and explicit export preserves each interface', { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const specificationId = 'spec-legacy-name';
    const payload = {
      command_source: 'protocol_command', protocol_resource_id: f.protocolResourceId,
      command_id: 'TC-DEMO', parameters: { Mode: 1, Value: 513 },
    };
    const steps = [{
      ...textStep('command'), step_kind: 'COMMAND',
      payload: { physical_commands: [payload, { ...payload, parameters: { Mode: 0, Value: 123 } }] },
    }];
    const original = await f.save(specificationId, steps);
    const draftFolder = path.join(f.resources, '测试细则');
    const oldFolder = path.join(f.resources, '.vtsuite', 'testing', 'drafts');
    await assert.rejects(readdir(oldFolder), { code: 'ENOENT' });
    await mkdir(oldFolder, { recursive: true });
    const [originalFile] = await readdir(draftFolder);
    assert.match(originalFile, /^spec-legacy-name_\d{8}-\d{6}_[A-F0-9]{8}\.vtspec\.json$/);
    const legacyFile = path.join(oldFolder, specificationId + '.vtspec.json');
    await rename(path.join(draftFolder, originalFile), legacyFile);
    assert.deepEqual((await f.call('test.spec.get', { specificationId })).specification, original);

    const specification = { ...original, name: '姿态/速率:复核' };
    await assert.rejects(f.call('test.spec.saveDraft', { specification, expectedRevision: 'stale' }),
      { code: 'VERSION_CONFLICT' });
    const edited = (await f.call('test.spec.saveDraft', {
      specification, expectedRevision: original.revision,
    })).specification as Record<string, any>;
    assert.deepEqual(await readdir(oldFolder), []);
    const namedFiles = await readdir(draftFolder);
    assert.equal(namedFiles.length, 1);
    assert.match(namedFiles[0], /^姿态_速率_复核_\d{8}-\d{6}_[A-F0-9]{8}\.vtspec\.json$/);
    const stem = namedFiles[0].slice(0, -'.vtspec.json'.length);
    assert.equal(((await f.call('test.spec.list')).specifications as Array<Record<string, unknown>>)[0].specification_id,
      specificationId);

    const commandFolder = path.join(f.resources, '指令', stem);
    await f.call('test.spec.preflight', { specificationId });
    await assert.rejects(readdir(commandFolder), { code: 'ENOENT' });
    const publication = await f.publish(specificationId, edited.revision);
    assert.equal(publication.bin_directory, undefined);
    await assert.rejects(readdir(commandFolder), { code: 'ENOENT' });
    assert.deepEqual(await readdir(draftFolder), namedFiles);
    const snapshot = publication as FrozenPublication;
    const signal = new AbortController().signal;
    const out = await exportDelivery(snapshot, f.root, signal, path.dirname(f.manager.options.executable));
    const manifest = JSON.parse(await readFile(path.join(out.directory, 'manifest.json'), 'utf8'));
    assert.equal(out.count, 2);
    assert.equal(manifest.publication_revision, publication.publication_revision);
    assert.equal(manifest.commands.length, 2);
    const frozen = publication.frozen_steps[0].compiled_commands;
    for (const [index, item] of manifest.commands.entries()) {
      assert.match(item.file, /\.bin$/);
      assert.deepEqual(await readFile(path.join(out.directory, item.file)), Buffer.from(frozen[index].command_payload_hex, 'hex'));
      assert.deepEqual(item.interface_snapshot, frozen[index].interface_snapshot);
      assert.ok(item.interface_snapshot.host);
    }
    const plan = JSON.parse(await readFile(path.join(out.directory, 'testplan.json'), 'utf8'));
    assert.deepEqual(plan.steps[0].business_presentation.published_bins, manifest.commands);
    assert.deepEqual(JSON.parse(await readFile(path.join(out.directory, 'resources/release-snapshot.json'), 'utf8')), snapshot);
    assert.equal((await readFile(path.join(out.directory, '测试细则.docx'))).subarray(0, 2).toString(), 'PK');
    await assert.rejects(readdir(commandFolder), { code: 'ENOENT' });
  } finally { await f.dispose(); }
});

test('preflight freezes the declared command source and blocks empty triggers', { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const payload = {
      command_source: 'protocol_command', protocol_resource_id: f.protocolResourceId,
      command_id: 'TC-DEMO', parameters: { Mode: 1, Value: 513 },
      bin_resource_id: 'stale-bin-resource', memory_writes: [{ qualifiedName: 'stale_symbol', value: 1 }],
    };
    const command = { ...textStep('command'), step_kind: 'COMMAND', payload };
    const preflight = async (specificationId: string) =>
      (await f.call('test.spec.preflight', { specificationId })).preflight as Record<string, any>;

    const saved = await f.save('declared-source', [command, {
      ...textStep('plain-note'), payload: { dispatch_mode: 'CONDITIONAL_SINGLE', conditional_branches: [{ payload }] },
    }]);
    const declared = await preflight('declared-source');
    assert.deepEqual(declared.errors, []);
    assert.equal(declared.frozen_steps[0].compiled_commands[0].command_id, 'TC-DEMO');
    assert.deepEqual(declared.frozen_steps[1].compiled_branches, []);

    await f.save('empty-triggers', [{
      ...command, dispatch: { mode: 'CONDITION', criteria_group: { logic: 'AND', atoms: [] } },
    }, {
      ...textStep('branch'), step_kind: 'CONDITIONAL_SINGLE',
      payload: { conditional_branches: [{ branch_id: 'only', criteria_group: { atoms: [] }, payload }] },
    }]);
    const blocked = await preflight('empty-triggers');
    assert.deepEqual(blocked.errors.map((issue: Record<string, unknown>) => issue.code),
      ['TEST_DISPATCH_CRITERION_REQUIRED', 'TEST_BRANCH_CRITERION_REQUIRED']);

    const specificationId = 'declared-source';
    const pending = await f.call('test.spec.submitReview', { specificationId, expectedRevision: saved.revision });
    const args = { specificationId, expectedRevision: (pending.specification as Record<string, any>).revision };
    const review = await f.call('test.publish.review', args);
    const privateDir = path.join(f.resources, '.vtsuite');
    await mkdir(privateDir, { recursive: true });
    const endpoint = { host: '127.0.0.1', port: 23055, mode: 'simulation', enabled: true, wrapStandard: true };
    await writeFile(path.join(privateDir, 'communications.json'), JSON.stringify({
      schemaVersion: 1, revision: 'changed-after-review', standard: endpoint,
      dynamics: { ...endpoint, wrapStandard: false },
    }));
    await assert.rejects(f.manager.confirmOperatorAction('test.publish.approve', {
      ...args, bindingMessage: review.bindingMessage, scope: { ...f.scope, actor: { kind: 'ui' } }, modelId: f.scope.modelId,
    }), { code: 'TEST_PREFLIGHT_BLOCKED' });
  } finally { await f.dispose(); }
});

test('preflight binds duplicate public packet and telemetry IDs by protocol-set source', { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    await f.manager.acquire('testing-source-identity', ['tm']);
    const protocolPath = path.join(f.resources, 'set.protocol-set.json');
    await writeFile(protocolPath, JSON.stringify({
      documentType: 'vtm.protocol-set', schemaVersion: '1.0', protocolSetId: 'duplicate-source',
      protocolSetName: 'Duplicate source identities',
      sources: ['A', 'B'].map((sourceId, index) => ({
        sourceId, groupName: sourceId, originalFilename: sourceId + '.json',
        protocol: {
          schemaVersion: '2.0', protocolId: sourceId, protocolName: sourceId,
          telemetryModel: {
            schemaVersion: '1.0', offsetBase: 'payload_start',
            templates: [{ id: 'header', payload: { offsetBit: 16 }, fields: [
              { id: 'apid', role: 'packet_identifier', startBit: 0, width: 16, byteOrder: 'BigEndian' },
            ] }],
            packets: [{ id: 'packet', name: 'packet', templateId: 'header',
              match: [{ fieldId: 'apid', value: '0x0610' }] }],
          },
          telemetry: [{ id: 'VALUE', name: 'VALUE', dataType: 'UInt8', streamPosition: index,
            declaredLength: 1, packetBindings: [{ packetId: 'packet' }] }],
        },
      })),
    }));
    f.scope.sources.push({ id: 'source-tm', modelId: f.scope.modelId, absolutePath: protocolPath,
      type: 'file', displayName: 'set', category: 'protocol', resourceKind: 'tm_protocol' });
    const opened = await f.call('tm.protocol.open', { resourceId: resourceId('source-tm', '') });
    assert.equal(opened.total, 2);

    const preflight = async (id: string, atoms: unknown[]) => {
      await f.save(id, [{ ...textStep('verify'), step_kind: 'VERDICT', expectation: { atoms } }]);
      return (await f.call('test.spec.preflight', { specificationId: id })).preflight as Record<string, any>;
    };
    const qualified = await preflight('qualified', [
      { kind: 'STRUCTURED', telemetry_ref: { sourceId: 'B', packetId: 'packet', telemetryId: 'VALUE' },
        op: 'equal', value: 2 },
      { kind: 'FORMULA', expression: '`A/packet/VALUE`.value < `B/packet/VALUE`.value' },
    ]);
    assert.deepEqual(qualified.errors, []);
    const invalid = await preflight('wrong-source', [
      { kind: 'STRUCTURED', telemetry_ref: 'VALUE', source_id: 'missing', op: 'equal', value: 1 },
    ]);
    assert.ok(invalid.errors.some((issue: Record<string, unknown>) => issue.code === 'TEST_CRITERION_INVALID'));
  } finally { await f.dispose(); }
});

test('CALL freezes its complete expanded plan and rejects indirect cycles', { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const child = await f.save('child-test', [
      { ...textStep('child-jump'), step_kind: 'JUMP', target_step_id: 'child-note' },
      textStep('child-note'),
    ]);
    const childPublication = await f.publish('child-test', child.revision);
    const parent = await f.save('parent-test', [
      textStep('before'),
      callStep('invoke-child', 'child-test', childPublication.publication_revision),
      textStep('after'),
    ]);
    const result = await f.publish('parent-test', parent.revision);
    const expanded = result.specification.steps;
    assert.deepEqual(expanded.map((step: Record<string, any>) => step.step_kind), ['TEXT', 'TEXT', 'JUMP', 'TEXT', 'TEXT']);
    assert.equal(expanded[2].target_step_id, expanded[3].step_id);
    assert.equal(expanded[2].source_step_id, 'child-jump');
    assert.equal(result.source_specification.steps[1].step_kind, 'CALL');
    assert.equal(result.dependency_fingerprint.called_specifications[0].sha256, childPublication.snapshot_sha256);
    assert.deepEqual((await f.call('test.publish.get', {
      specificationId: 'parent-test', publicationRevision: result.publication_revision,
    })).publication, result);

    await f.save('cycle-a', [callStep('invoke-b', 'cycle-b')]);
    await f.save('cycle-b', [callStep('invoke-a', 'cycle-a')]);
    const cycle = (await f.call('test.spec.preflight', { specificationId: 'cycle-a' })).preflight as Record<string, any>;
    assert.ok(cycle.errors.some((issue: Record<string, unknown>) => issue.code === 'TEST_CALL_CYCLE'), JSON.stringify(cycle));
  } finally { await f.dispose(); }
});

test('DMS 7 and 11 columns and flight imports preserve timing, missing commands, RAW, and Excel formula boundaries', { timeout: 40_000 }, async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.resources, 'BC100.bin'), Buffer.from([0x41, 0x42]));
    const workbook = new ExcelJS.Workbook();
    const headings = ['关键字', '测试工作程序内容及要求', '指令或参数', '判读要求', '标志', '期望执行时间', '超时时间'];
    const short = workbook.addWorksheet('Seven');
    short.addRow(headings);
    short.addRow(['PLUSE', '等待操作员', 'YKE123', '', 'T0', '', '']);
    short.addRow(['', '禁止从公式读取指令', { formula: '"TC-DEMO"', result: 'TC-DEMO' }]);
    short.addRow(['', '说明引用 BC100', 'BC999']);
    const long = workbook.addWorksheet('Eleven');
    long.addRow(['序号', ...headings.slice(0, 4), '备注', ...headings.slice(4), '人员', '日期', '结论']);
    long.addRow([{ formula: 'A1', result: 1 }, 'TEXT', '等待阶段', '', '', '忽略', '', 'T0:5.25', '', '', '', '']);
    long.addRow([{ formula: 'A2+1', result: 2 }, '', '仅序号列为公式的判读行', 'TME.Speed', '> 1.5', '', '', '', '', '', '', '']);
    const flight = workbook.addWorksheet('Flight');
    flight.addRow(['阶段', '动作', '参数代号', '参考值', '范围值']);
    flight.addRow(['阶段甲', '速率', 'TME.Speed', 9.8, 0.5]);
    flight.addRow(['阶段乙', '模式', 'TME.Mode', '0x0020000000000001', '']);
    flight.addRow(['阶段丙', '阈值', 'TME.Voltage', '> 10', '']);
    const bytesBase64 = Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
    const preview = async (sheet: string) => (await f.call('test.import.preview', {
      fileName: 'legacy.xlsx', bytesBase64, sheet,
    })).preview as Record<string, any>;

    const seven = await preview('Seven');
    assert.equal(seven.format, 'DMS_7');
    assert.equal(seven.specification.steps[0].require_manual_confirm, true);
    assert.equal(seven.specification.steps[0].establishes_anchor, 'T0');
    assert.equal(seven.specification.steps[0].step_kind, 'TEXT');
    assert.ok(seven.rows[0].diagnostics.some((issue: Record<string, unknown>) => issue.code === 'TEST_IMPORT_INJECTION_MISSING'));
    assert.ok(seven.rows[1].diagnostics.some((issue: Record<string, unknown>) => issue.code === 'TEST_IMPORT_EXCEL_FORMULA'));
    assert.equal(seven.specification.steps[1].step_kind, 'TEXT');
    assert.equal(seven.specification.steps[2].step_kind, 'TEXT');
    assert.ok(seven.rows[2].diagnostics.some((issue: Record<string, unknown>) => issue.code === 'TEST_IMPORT_COMMAND_UNMATCHED'));
    const exported = await f.call('test.import.exportConverted', { previewId: seven.preview_id, expectedRevision: seven.revision,
      saveTo: { sourceId: 'source-dir', relativePath: 'converted.xlsx' } });
    assert.equal(exported.status, 'OK');
    const converted = new ExcelJS.Workbook();
    await converted.xlsx.readFile(path.join(f.resources, 'converted.xlsx'));
    assert.equal(converted.worksheets[0].getCell('A2').value, 'PLUSE');
    assert.deepEqual(converted.worksheets[0].getRow(1).values, [, ...headings]);
    assert.equal((await f.call('test.import.apply', { previewId: seven.preview_id, expectedRevision: seven.revision })).status, 'OK');

    const eleven = await preview('Eleven');
    assert.equal(eleven.format, 'DMS_11');
    assert.deepEqual(eleven.specification.steps[0].dispatch, { mode: 'DELAY', anchor: 'ANCHOR_T0', delay_ms: 5250 });
    assert.equal(eleven.specification.steps[1].step_kind, 'VERDICT');
    assert.equal(eleven.rows[1].diagnostics.length, 0);

    const values = (await preview('Flight')).specification.steps.map((step: Record<string, any>) => step.expectation.atoms[0]);
    assert.equal(values[0].op, 'approximately_equal');
    assert.equal(values[0].absolute_tolerance, 0.5);
    assert.equal(values[1].value, '0x0020000000000001');
    assert.equal(values[1].value_source, 'RAW');
    assert.equal(values[2].op, 'greater');

    // Large draft saved via testPayloadId transfer file.
    const transferId = randomUUID();
    const transferDir = path.join(f.resources, '.vtsuite', 'testing', 'transfers');
    await mkdir(transferDir, { recursive: true });
    const bigSteps = Array.from({ length: 120 }, (_, i) => ({ ...textStep(`big-${i}`), description: 'x'.repeat(2000) }));
    await writeFile(path.join(transferDir, transferId + '.json'), JSON.stringify({
      modelId: f.scope.modelId, method: 'test.spec.saveDraft',
      payload: { specification: { specification_id: 'large-spec', name: '大细则载荷', steps: bigSteps } },
    }));
    const savedLarge = await f.call('test.spec.saveDraft', { testPayloadId: transferId });
    assert.equal(savedLarge.status, 'OK');
    assert.equal((savedLarge.specification as Record<string, any>).steps.length, 120);
  } finally { await f.dispose(); }
});

test('unassigned steps stay blocked, old bindings are not guessed and projected routes require an unchanged file', async () => {
  const f = await fixture();
  try {
    const step = { ...textStep('cmd'), step_kind:'COMMAND' };
    const payload = { command_source:'protocol_command', protocol_resource_id:f.protocolResourceId,
      command_id:'TC-DEMO', parameters:{Mode:1,Value:513}, target_type:'standard' };
    const check = async (specificationId:string) =>
      (await f.call('test.spec.preflight',{specificationId})).preflight as Record<string,any>;
    await f.save('unassigned', [{ ...step, payload:{ ...payload, interface_id:'' } }]);
    assert.equal((await check('unassigned')).errors[0].code, 'INVALID_INTERFACE');
    await f.save('old-route', [{ ...step, payload }]);
    const old = await check('old-route');
    assert.deepEqual(old.errors, []);
    const original = old.frozen_steps[0].compiled_commands[0];
    assert.equal(original.interface_snapshot.port,50321);
    const endpointId=randomUUID(), envelopeId=randomUUID(), interfaceId=randomUUID();
    const split = { schemaVersion:3, revision:'new',
      endpoints:[{id:endpointId,name:'台架',host:'127.0.0.1',port:50323,mode:'simulation',enabled:true,defaultEnvelopeId:envelopeId}],
      envelopes:[{id:envelopeId,name:'原样',wrapStandard:false}],
      pairs:[{endpointId,envelopeId,interfaceId}] };
    await f.configure(split);
    assert.ok((await check('old-route')).errors.length);
    await f.save('named', [{ ...step, payload:{ ...payload, interface_id:interfaceId } }]);
    const named = await check('named');
    assert.deepEqual(named.errors, []);
    const current = named.frozen_steps[0].compiled_commands[0];
    assert.equal(current.interface_snapshot.interfaceId,interfaceId);
    assert.equal(current.wire_hex,original.wire_hex);
    await writeFile(f.file, JSON.stringify(split,null,2));
    assert.equal((await check('named')).errors[0].code, 'INTERFACE_CHANGED');
  } finally { await f.dispose(); }
});

test('a linked BIN updates the published view and its delivery package without a second approval', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.resources, '轨控.bin');
    const id = resourceId('source-dir', '轨控.bin');
    const first = Buffer.from([1, 2, 3]), second = Buffer.from([4, 5, 6]);
    await writeFile(file, first);
    const loaded = await f.call('tc.bin.workset.openFile', { resourceId: id, assignImportCode: true });
    assert.equal(loaded.commandCode, 'BIN-001');
    const specificationId = 'registered-bin';
    const route = f.scope.interfaceConfigurations.routes.find(r => r.targetType === 'standard')!;
    const step = { ...textStep('switch'), step_kind: 'COMMAND', payload: { command_source: 'bin', bin_resource_id: id,
      interface_id: route.interfaceId, interface_name: route.interfaceName } };
    const original = await f.save(specificationId, [step, { ...step, step_id: 'repeat', step_name: '第二次引用' }]);
    assert.deepEqual(((await f.call('test.spec.preflight', { specificationId })).preflight as Record<string, any>).errors, []);
    const published = await f.publish(specificationId, original.revision);
    const ref = { specificationId, publicationRevision: published.publication_revision };
    assert.equal(published.frozen_steps[0].compiled_commands[0].dependency.bin_resource_id, id);
    assert.equal(published.bin_directory, undefined);
    await assert.rejects(readdir(path.join(f.resources, '指令')), { code: 'ENOENT' });
    await writeFile(file, second);
    const check = (await f.call('test.spec.preflight', { specificationId })).preflight as Record<string, any>;
    assert.deepEqual(check.errors, []);
    assert.equal(check.frozen_steps[0].compiled_commands[0].command_payload_hex, '040506');
    const snapshot = (await f.call('test.publish.get', ref)).publication as FrozenPublication;
    const out = await exportDelivery(snapshot, f.root, new AbortController().signal, path.dirname(f.manager.options.executable));
    const manifest = JSON.parse(await readFile(path.join(out.directory, 'manifest.json'), 'utf8'));
    assert.equal(out.count, 1);
    assert.equal(manifest.commands.length, 2);
    assert.equal(manifest.commands[1].logical_step_id, 'repeat');
    assert.equal(manifest.commands[0].file, manifest.commands[1].file);
    assert.equal(manifest.commands[0].resource_id, id);
    assert.doesNotMatch(manifest.commands[0].file, /\.bin\.bin$/i);
    assert.equal(manifest.commands[0].bin_metadata.commandCode, 'BIN-001');
    assert.deepEqual(await readFile(path.join(out.directory, manifest.commands[0].file)), second);
    const plan = JSON.parse(await readFile(path.join(out.directory, 'testplan.json'), 'utf8'));
    assert.equal(plan.steps[0].payload.bin_resource_id, manifest.commands[0].file);
    assert.equal(snapshot.frozen_steps[0].compiled_commands[0].wire_hex, '040506');
    assert.notEqual(snapshot.snapshot_sha256, published.snapshot_sha256);
    const grant = await f.call('test.execute.reviewGrant', { ...ref, selectedSteps: ['switch'] });
    assert.equal((grant.commands as any[])[0].command_payload_hex, '040506');
    await writeFile(file, first);
    await assert.rejects(f.manager.confirmOperatorAction('test.execute.start', { grantId: grant.grantId,
      bindingMessage: grant.bindingMessage, modelId: f.scope.modelId, scope: f.scope }), { code: 'PUBLICATION_CHANGED' });
    await writeFile(file, second);
    assert.deepEqual(await readFile(file), second);
    await rename(file, file + '.missing');
    await assert.rejects(f.call('test.publish.get', ref), /文件|资源|来源|路径/);
  } finally { await f.dispose(); }
});

test('copied exchange files do not break the draft list and can be imported without renaming or overwriting', async()=>{
  const f=await fixture();
  try {
    const local=await f.save('local-draft',[textStep('local')]);
    const root=path.join(f.resources,'测试细则');
    const folder=path.join(root,'外部');
    await mkdir(folder,{recursive:true});
    const file='外部/中文 文件.vtspec.json';
    const source=JSON.stringify({schema_version:'2.0',specification_id:'Test_供电 01',model_id:'other',
      name:'供电检查',steps:[textStep('ready')]});
    await writeFile(path.join(root,file),source);
    await writeFile(path.join(root,'bad.vtspec.json'),'{');
    const list=await f.call('test.spec.list');
    assert.deepEqual((list.specifications as any[]).map(x=>x.specification_id),[local.specification_id]);
    assert.deepEqual(list.importFiles,['bad.vtspec.json',file]);
    const result=await f.call('test.spec.readImport',{file});
    const {draft}=parseJsonSpecification(JSON.stringify(result.document),file,f.scope.modelId);
    assert.match(draft.specification_id,/^spec-[a-z0-9]+$/);
    const saved=await f.call('test.spec.saveDraft',{specificationId:draft.specification_id,specification:draft});
    assert.equal((saved.specification as any).name,'供电检查');
    assert.equal(((await f.call('test.spec.list')).specifications as any[]).length,2);
    assert.equal(await readFile(path.join(root,file),'utf8'),source);
    await assert.rejects(f.call('test.spec.get',{specificationId:'Test_供电 01'}),{code:'TEST_SPEC_ID_INVALID'});
    await assert.rejects(f.call('test.spec.readImport',{file:'../outside.vtspec.json'}),{code:'TEST_FOLDER_INVALID'});
  } finally {await f.dispose();}
});

test('external BIN references resolve against the local workset only after confirmation and then pass preflight',async()=>{
  const f=await fixture();
  try {
    const name='切换.bin';
    const id=resourceId('source-dir',name), old=resourceId('old-library',name);
    await writeFile(path.join(f.resources,name),Buffer.from([1,2,3]));
    await f.call('tc.bin.workset.openFile',{resourceId:id,assignImportCode:true});
    const bins=await loadBinFiles((method,args)=>f.call(method,args));
    const route=f.scope.interfaceConfigurations.routes.find(r=>r.targetType==='standard')!;
    const original={name:'外部细则',steps:['a','b'].map(step_id=>({...textStep(step_id),step_kind:'COMMAND',
      payload:{command_source:'bin',bin_resource_id:old,interface_id:route.interfaceId,interface_name:route.interfaceName}}))};
    const {draft}=parseJsonSpecification(JSON.stringify(original),'test.vtspec.json',f.scope.modelId);
    const matches=binLinkRows(draft,bins);
    assert.equal(matches.length,1);
    assert.equal(matches[0].uses.length,2);
    assert.deepEqual(matches[0].candidates.map(r=>r.id),[id]);
    const local=rebindBins(draft,new Map([[old,id]]));
    assert.equal(draft.steps[0].payload!.bin_resource_id,old);
    assert.ok(local.steps.every(s=>s.payload?.bin_resource_id===id&&s.payload.interface_id===route.interfaceId));
    await f.call('test.spec.saveDraft',{specification:local});
    const preflight=(await f.call('test.spec.preflight',{specificationId:local.specification_id})).preflight as Record<string,any>;
    assert.deepEqual(preflight.errors,[]);
    assert.equal(preflight.frozen_steps[0].compiled_commands[0].command_payload_hex,'010203');
  }finally{await f.dispose();}
});

test('phase rule with a telemetry exit freezes the end condition and rejects an unconfigured exit',async()=>{
  const f=await fixture();
  try {
    await f.manager.acquire('phase-rule-end',['tm']);
    const protocolPath=path.join(f.resources,'monitor.protocol.json');
    await writeFile(protocolPath,JSON.stringify({schemaVersion:'2.0',protocolId:'tm',protocolName:'监视',
      telemetry:[{id:'A',name:'状态',dataType:'UInt8',streamPosition:0,declaredLength:1}]}));
    f.scope.sources.push({id:'phase-tm',modelId:f.scope.modelId,absolutePath:protocolPath,type:'file',displayName:'监视',category:'protocol',resourceKind:'tm_protocol'});
    await f.call('tm.protocol.open',{resourceId:resourceId('phase-tm','')});
    const check=async(configured:boolean)=>{
      const specificationId=configured?'phase-end':'phase-empty';
      const step={...textStep('s'),phase_id:'p'};
      const item={criterion_id:'c',telemetry_id:'A',op:'equal',value:1,value_source:'ENGINEERING',target_configured:true};
      const rule={rule_id:'r',name:'阶段监视',enabled:true,severity:'WARNING',alarm_action:'ALARM',alarm_direction:'WHEN_FALSE',
        judgement_interval:{requirement:'HOLD',start:{type:'IMMEDIATE',logic:'AND',criteria:[]},
          end:{type:configured?'CONDITION':'SESSION_END',logic:'AND',criteria:configured?[{...item,criterion_id:'end',value:2}]:[]}},
        assertion:{logic:'AND',criteria:[item]}};
      const profile={document_type:'vtm.monitoring-profile',schema_version:'1.0',profile_id:'test-profile',name:'监视',version:'1.0',
        groups:[{group_id:'g',name:'测试',rules:[rule]}]};
      await f.call('test.spec.saveDraft',{specification:{specification_id:specificationId,name:'判读时机',
        phases:[{phase_id:'p',name:'准备',kind:'PHASE',enter:{mode:'AFTER_PREVIOUS'},exit:{mode:'STEPS_COMPLETED'}}],
        steps:[step],monitoring_snapshot:{profile,phaseBindings:{r:{phase_id:'p',end_mode:'CONDITION'}}}}});
      return (await f.call('test.spec.preflight',{specificationId})).preflight as Record<string,any>;
    };
    const valid=await check(true);
    assert.deepEqual(valid.errors,[]);
    assert.ok((await check(false)).errors.some((e:{code:string})=>e.code==='TEST_PHASE_RULE_INVALID'));
  }finally{await f.dispose();}
});
