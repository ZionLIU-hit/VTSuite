import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createProtocolFile } from '../packages/vtsuite-library-ui/src/create-protocol-file.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { tcFixture } from './tc-fixtures.js';

test('create from the model library registers one file, and its ID and saved command survive restart', async () => {
  const fixture = await tcFixture();
  const signal = new AbortController().signal;
  const catalogPath = path.join(fixture.root, 'model-library', 'catalog.json');
  const library = createServices({ catalogPath });
  const model = await library.catalog.create({ name: '协议验收' }, signal);
  const otherModel = await library.catalog.create({ name: '其他型号' }, signal);
  const dir = path.join(fixture.root, '选择的外部目录');
  await mkdir(dir);
  const target = path.join(await realpath(dir), '新遥控协议.json');
  const tc = new TelecommandService(fixture.manager, library, new EventsService(fixture.manager, library));
  const tm = new TelemetryService(fixture.manager, library);
  await tc.initialize();
  const args = { modelId: model.id, category: '协议与配置' };
  const call = (method: string, input: Record<string, unknown> = {}) => tc.forModel(method, { ...args, ...input }, signal);
  try {
    assert.deepEqual(await createProtocolFile(library, { tc, tm }, args, signal, async () => null), { status: 'OK', cancelled: true });
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual((await library.catalog.load(signal)).sources, []);
    let explicitKindLocked = false, genericKindSelectable = true;
    await createProtocolFile(library, { tc, tm }, { ...args, resourceKind: 'tc_protocol' }, signal,
      async (_directory, _kind, _signal, fixedKind) => { explicitKindLocked = fixedKind === true; return null; });
    await createProtocolFile(library, { tc, tm }, { ...args, resourceKind: 'unspecified' }, signal,
      async (_directory, _kind, _signal, fixedKind) => { genericKindSelectable = fixedKind !== true; return null; });
    assert.equal(explicitKindLocked, true, 'model-library protocol actions lock the selected protocol type');
    assert.equal(genericKindSelectable, true, 'generic file creation still allows choosing the protocol type');
    await assert.rejects(createProtocolFile(library, { tc }, args, signal,
      async () => ({ path: path.join(dir, '错误.xml'), kind: 'tc_protocol' })), { code: 'INVALID_FORMAT' });

    const selectTc = async () => ({ path: target, kind: 'tc_protocol' as const });
    const created = await createProtocolFile(library, { tc, tm }, args, signal, selectTc);
    assert.ok(created.resourceId);
    const [source] = (await library.catalog.load(signal)).sources;
    assert.equal(created.resourceId, resourceId(source.id, ''));
    assert.equal(source.absolutePath, target);
    assert.equal(source.resourceKind, 'tc_protocol');
    assert.equal(source.modelId, model.id);
    assert.equal((await library.catalog.load(signal)).sources.length, 1, 'only the file is registered');
    assert.equal((await call('tc.protocol.list')).total, 1);
    const reference = { protocolResourceId: created.resourceId };
    const opened = await call('tc.protocol.open', reference);
    assert.equal(opened.commandCount, 0);
    const definition = (await call('tc.protocol.template')).definition as Record<string, unknown>;
    const updated = await call('tc.protocol.update', { ...reference, expectedVersion: opened.version,
      commandChanges: [{ commandId: 'TC-QA', definition: { ...definition, command_id: 'TC-QA', name: '新增测试指令' } }] });
    assert.equal(updated.commandCount, 1);
    const saved = await readFile(target, 'utf8');
    const unregisteredDir = path.join(fixture.root, '未登记遥控协议');
    await mkdir(unregisteredDir);
    const unregisteredFile = path.join(unregisteredDir, '输入协议.json');
    await writeFile(unregisteredFile, saved, 'utf8');
    const protocolDirectory = await library.catalog.register({ modelId: model.id, path: dir,
      displayName: '协议目录', category: '协议与配置', resourceKind: 'tc_protocol' }, signal);
    const scope = await tc.access.forModel(model.id, signal);
    const preview = await tc.preparePickedProtocolImport(unregisteredFile, String(created.resourceId), scope, signal);
    assert.equal(preview.status, 'OK');
    assert.equal(preview.commandCount, 1);
    assert.equal(preview.suggestedFilename, '输入协议 - 导入.json');
    assert.equal(await readFile(unregisteredFile, 'utf8'), saved, 'preview reads without changing the selected source');
    await assert.rejects(readFile(path.join(await realpath(dir), '导入副本.json')), { code: 'ENOENT' },
      'preview does not create the target file');
    const importToken = String(preview.token);
    const imported = await tc.commitPickedProtocolImport(importToken, protocolDirectory.id, '导入副本.json', scope, signal);
    assert.equal(imported.status, 'OK');
    assert.notEqual(imported.resourceId, created.resourceId);
    assert.equal(await readFile(unregisteredFile, 'utf8'), saved, 'the selected source is never modified');
    const afterImport = await library.catalog.load(signal);
    assert.equal(afterImport.sources.some(source => source.absolutePath === unregisteredFile), false,
      'the picked source is held only in the request scope');
    const copiedPath = await library.resolver.resolve(String(imported.resourceId), signal);
    assert.equal(copiedPath.absolutePath, path.join(await realpath(dir), '导入副本.json'));
    assert.deepEqual(JSON.parse(await readFile(copiedPath.absolutePath, 'utf8')).commands.map((command: { command_id: string }) => command.command_id), ['TC-QA']);
    const retryPreview = await tc.preparePickedProtocolImport(unregisteredFile, String(created.resourceId), scope, signal);
    const retryToken = String(retryPreview.token);
    await assert.rejects(tc.commitPickedProtocolImport(retryToken, protocolDirectory.id, '导入副本.json', scope, signal), { code: 'RESOURCE_EXISTS' });
    const retried = await tc.commitPickedProtocolImport(retryToken, protocolDirectory.id, '导入副本-2.json', scope, signal);
    assert.equal(retried.status, 'OK', 'a target-name conflict leaves the parsed import available for a corrected name');
    const cancelled = await tc.preparePickedProtocolImport(unregisteredFile, String(created.resourceId), scope, signal);
    assert.deepEqual(tc.cancelPickedProtocolImport(String(cancelled.token), model.id), { status: 'OK', cancelled: true });
    await assert.rejects(tc.commitPickedProtocolImport(String(cancelled.token), protocolDirectory.id, '取消导入.json', scope, signal), { code: 'IMPORT_TOKEN_EXPIRED' });
    const stale = await tc.preparePickedProtocolImport(unregisteredFile, String(created.resourceId), scope, signal);
    await writeFile(unregisteredFile, JSON.stringify({ ...JSON.parse(saved), libraryNote: '预览后改变' }), 'utf8');
    await assert.rejects(tc.commitPickedProtocolImport(String(stale.token), protocolDirectory.id, '过期预览.json', scope, signal), { code: 'PROTOCOL_CHANGED' });
    await assert.rejects(readFile(path.join(await realpath(dir), '过期预览.json')), { code: 'ENOENT' }, 'a stale preview cannot create a file');
    await writeFile(unregisteredFile, saved, 'utf8');
    assert.equal(await readFile(unregisteredFile, 'utf8'), saved, 'a same-name conflict does not touch the source');
    await assert.rejects(createProtocolFile(library, { tc, tm }, args, signal, selectTc), { code: 'RESOURCE_EXISTS' });
    assert.equal(await readFile(target, 'utf8'), saved);
    await assert.rejects(call('tc.protocol.open', { ...reference, modelId: otherModel.id }), { code: 'MODEL_SCOPE_DENIED' });

    await fixture.manager.restart();
    const restartedLibrary = createServices({ catalogPath });
    const restartedTc = new TelecommandService(fixture.manager, restartedLibrary, new EventsService(fixture.manager, restartedLibrary));
    try {
      await restartedTc.initialize();
      const reopened = await restartedTc.forModel('tc.protocol.open', { ...args, ...reference }, signal);
      assert.equal(reopened.resourceId, created.resourceId);
      assert.equal(reopened.commandCount, 1);
      assert.equal(reopened.version, updated.version);
      const resource = await restartedLibrary.resolver.resolve(String(created.resourceId), signal);
      assert.equal(resource.absolutePath, target);
      assert.equal((await restartedLibrary.catalog.load(signal)).sources.length, 4,
        'the imported result and its registered directory persist, but the picked source does not');
    } finally { await restartedTc.dispose(); }

    const setFile = path.join(dir, '遥测协议集.json');
    const set = await createProtocolFile(library, { tc, tm }, args, signal,
      async () => ({ path: setFile, kind: 'tm_protocol_set' }));
    assert.ok(set.resourceId && set.resourceId !== created.resourceId);
    const setSource = (await library.catalog.load(signal)).sources.find(item => item.id === set.sourceId);
    assert.equal(setSource?.resourceKind, 'tm_protocol');
    assert.equal(JSON.parse(await readFile(setFile, 'utf8')).documentType, 'vtm.protocol-set');
    assert.equal((await call('tc.protocol.list')).total, 3, 'telemetry does not enter the telecommand picker');
  } finally {
    await tm.dispose();
    await tc.dispose();
    await fixture.dispose();
  }
});
