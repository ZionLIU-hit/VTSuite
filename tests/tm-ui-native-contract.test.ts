import { telemetryInsertionStart } from '../packages/vtsuite-telemetry/src/editor-operations.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { newTelemetryProtocol } from '../packages/vtsuite-telemetry/src/protocol-defaults.js';
import { createProtocolFile } from '../packages/vtsuite-library-ui/src/create-protocol-file.js';
import { TelemetryFileKinds } from '../packages/vtsuite-library-ui/src/telemetry-file-kind.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

test('UI editor drafts remain separate from the live protocol, and saved bytes decode', async () => {
  const root = path.resolve('.local/tests/tm-ui-native', randomUUID()); await mkdir(root, { recursive: true });
  const pickedDirectory = path.join(path.dirname(root), path.basename(root) + '-picked');
  const signal = new AbortController().signal, library = createServices({ catalogPath: path.join(root, 'catalog.json') }), model = await library.catalog.create({ name: 'UI原生契约' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  const source = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol' }, signal);
  const runtime = new RuntimeManager({ executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'), stateDirectory: path.join(root, 'runtime') }), service = new TelemetryService(runtime, library);
  await service.initialize();
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel(method, { ...args, modelId: model.id }, signal);
  const uiLibrary = { getSnapshot: () => ({ selectedId: model.id, sources: [], models: [model] }), subscribe: () => () => {}, refresh: async () => {} } as unknown as LibraryController;
  const controller = new TelemetryController(uiLibrary, async (operation, args): Promise<any> => {
    if (operation === 'api') return call(String(args.method), args);
    if (operation === 'synchronize') return service.synchronize(args, signal);
    return service.status();
  });
  try {
    assert.equal(controller.getSnapshot().twoColumns, true);
    const created = await createProtocolFile(library, { tm: service }, { modelId: model.id, resourceKind: 'tm_protocol' }, signal,
      async () => ({ path: path.join(root, 'ui-created.json'), kind: 'tm_protocol' }));
    assert.equal(created.status, 'OK');
    assert.ok(created.resourceId);
    await controller.editRegisteredProtocol(created.resourceId);
    assert.equal(controller.getSnapshot().protocol, undefined);
    controller.operate({ kind: 'insert', index: 0, definition: { id: 'TM001', name: '电压', dataType: 'UInt8', streamPosition: 0, streamBit: 7, declaredLength: 1, bitWidth: 8 } });
    controller.operate({ kind: 'insert', index: 1, definition: { id: 'TM002', name: '状态', dataType: 'UInt8', streamPosition: 1, streamBit: 7, declaredLength: 1, bitWidth: 8, enumMapping: { '5': '正常' } } });
    assert.equal(controller.getSnapshot().definitions.length, 0);
    await controller.save();
    assert.equal(controller.getSnapshot().error, '');
    assert.equal(controller.getSnapshot().editor, undefined);
    assert.equal((await call('tm.source.status')).activeResourceId, '');
    const disk = JSON.parse(await readFile(path.join(root, 'ui-created.json'), 'utf8')); assert.equal(disk.telemetry.length, 2); assert.ok(disk.telemetry.every((d: any) => !('identity' in d) && !('index' in d)), 'UI辅助字段不进入正式协议');
    await controller.openNow(created.resourceId); assert.equal(controller.getSnapshot().definitions.length, 2);
    const decoded = await call('tm.decode', { resourceId: created.resourceId, hex: '2A05' }); assert.equal(decoded.status, 'OK', JSON.stringify(decoded)); assert.equal(decoded.items[0].rawValue, '42'); assert.equal(decoded.items[1].displayValue, '正常');
    const xmlPath = path.join(root, 'ui-source.xml');
    const exported = await call('tm.protocol.export', { resourceId: created.resourceId, saveTo: { sourceId: source.id, relativePath: 'ui-source.xml' } });
    const sourceBefore = await readFile(xmlPath, 'utf8');
    await controller.openFile(xmlPath, exported);
    assert.equal(controller.getSnapshot().editor?.sourceName, 'ui-source.xml');
    assert.ok(controller.getSnapshot().editor?.importDraft);
    assert.equal(controller.getSnapshot().modal, null);
    const validDraft = controller.editorState().definitions[0];
    controller.operate({ kind: 'replace', index: 0, definition: { ...validDraft, name: '' } });
    await controller.confirmImport();
    assert.equal(controller.getSnapshot().modal, null);
    assert.equal(controller.getSnapshot().editor?.importDraft?.valid, false);
    assert.ok(controller.getSnapshot().editor?.importDraft?.errorTotal > 0);
    controller.operate({ kind: 'replace', index: 0, definition: { ...validDraft, name: '导入后编辑' } });
    assert.equal(controller.getSnapshot().definitions[0].name, '电压');
    await controller.confirmImport();
    const warningDraft = controller.getSnapshot().editor?.importDraft;
    assert.equal(warningDraft?.valid, true);
    assert.ok(warningDraft?.warningTotal > 0);
    assert.equal(controller.getSnapshot().modal, null, '导入警告需要用户查看并确认');
    controller.patchEditor({ importDraft: { ...warningDraft, warningReviewAccepted: true } });
    await controller.confirmImport();
    assert.equal(controller.getSnapshot().modal?.kind, 'save-as');
    await controller.save({ sourceId: source.id, relativePath: 'ui-imported.json' });
    assert.equal(controller.getSnapshot().editor, undefined);
    assert.equal((await call('tm.source.status')).activeResourceId, created.resourceId);
    assert.equal(await readFile(xmlPath, 'utf8'), sourceBefore);
    assert.equal(JSON.parse(await readFile(path.join(root, 'ui-imported.json'), 'utf8')).telemetry[0].name, '导入后编辑');
    const importedSource = (await library.catalog.load(signal)).sources.find(item => item.absolutePath === path.join(root, 'ui-imported.json'));
    assert.equal(importedSource?.resourceKind, 'tm_protocol', '导入已登记的源仍应自动登记新的目标文件');
    const setFile = path.join(root, 'ui-set.json');
    const set = await createProtocolFile(library, { tm: service }, { modelId: model.id, resourceKind: 'tm_protocol_set' }, signal,
      async (_directory, kind) => {
        assert.equal(kind, 'tm_protocol_set');
        return { path: setFile, kind: 'tm_protocol_set' };
      });
    const nestedProtocolDirectory = path.join(root, '子目录');
    await mkdir(nestedProtocolDirectory);
    const deepSetPath = path.join(nestedProtocolDirectory, 'deep-set.json');
    await writeFile(deepSetPath, JSON.stringify({
      documentType: 'vtm.protocol-set', schemaVersion: '1.0', protocolSetId: 'deep-set',
      protocolSetName: '深层未单独登记协议集',
      sources: [{ sourceId: 'deep-source', groupName: '深层来源', originalFilename: 'ui-created.json',
        channel: 'unbound', protocol: JSON.parse(await readFile(path.join(root, 'ui-created.json'), 'utf8')) }],
    }));
    const receiveList = await call('tm.source.list');
    const deepSetResourceId = resourceId(source.id, '子目录/deep-set.json');
    assert.ok(receiveList.protocolSets.some((item: any) => item.resourceId === deepSetResourceId),
      '接收通道选择器应通过已登记根目录发现深层协议集，无需单独登记文件');
    assert.ok(!receiveList.protocolSets.some((item: any) => item.resourceId === set.resourceId),
      '空协议集可管理，但不能作为接收通道候选');
    const kinds = new TelemetryFileKinds();
    assert.equal(await kinds.read(setFile), 'set');
    const singlePath = path.join(root, 'ui-created.json');
    assert.equal(await kinds.read(singlePath), 'protocol');
    const sourceBytes = await readFile(singlePath);
    const original = await service.importPickedProtocol(await service.access.forModel(model.id, signal), singlePath, signal);
    assert.equal(original.total, 2);
    const registeredSourceId = await controller.addProtocolToSet(set.resourceId!, created.resourceId!);
    assert.equal(controller.getSnapshot().error, '');
    assert.ok(registeredSourceId);
    const setWithSource = JSON.parse(await readFile(setFile, 'utf8'));
    assert.equal(setWithSource.sources.length, 1);
    assert.equal(setWithSource.sources[0].sourceId, registeredSourceId);
    assert.equal(setWithSource.sources[0].originalFilename, 'ui-created.json');
    assert.equal(setWithSource.sources[0].channel, 'unbound');
    assert.equal(setWithSource.sources[0].groupName, JSON.parse(sourceBytes.toString('utf8')).protocolName);
    assert.deepEqual(await readFile(singlePath), sourceBytes);
    assert.equal((await call('tm.source.status')).activeResourceId, created.resourceId, 'adding from the library does not activate an inactive set');
    const blankNameProtocol = JSON.parse(sourceBytes.toString('utf8'));
    blankNameProtocol.protocolName = '   ';
    await mkdir(pickedDirectory, { recursive: true });
    const blankNamePath = path.join(pickedDirectory, 'C.json');
    await writeFile(blankNamePath, JSON.stringify(blankNameProtocol));
    assert.equal(await kinds.read(blankNamePath), 'protocol', '空白 protocolName 不应阻止普通协议类型识别');
    const catalogSourcesBeforePick = (await library.catalog.load(signal)).sources.length;
    const pickedSource = await service.authorizePickedProtocolSource(
      await service.access.forModel(model.id, signal), blankNamePath, signal);
    const pickedSourceId = await controller.addProtocolToSet(set.resourceId!, undefined, pickedSource.sourceFileToken);
    assert.equal(controller.getSnapshot().error, '');
    assert.ok(pickedSourceId);
    const setWithBlankNameSource = JSON.parse(await readFile(setFile, 'utf8'));
    assert.equal(setWithBlankNameSource.sources.length, 2);
    assert.equal(setWithBlankNameSource.sources[1].sourceId, pickedSourceId);
    assert.equal(setWithBlankNameSource.sources[1].sourceId === setWithBlankNameSource.sources[0].sourceId, false);
    assert.equal(setWithBlankNameSource.sources[1].groupName, 'C.json');
    assert.equal(setWithBlankNameSource.sources[1].protocol.protocolName, 'C.json');
    assert.equal(JSON.parse(await readFile(blankNamePath, 'utf8')).protocolName, '   ', '添加来源不能改写原文件');
    assert.equal((await library.catalog.load(signal)).sources.length, catalogSourcesBeforePick,
      '从文件选择器授权添加普通协议不得登记其文件或文件夹');
    const sets = await call('tm.protocol.list', { protocolSetsOnly: true });
    assert.deepEqual(sets, JSON.parse(JSON.stringify(sets)), 'DSH protocol list must contain only JSON values');
    assert.ok(sets.items.some((entry: any) => entry.resourceId === set.resourceId!));
    assert.ok(!sets.items.some((entry: any) => entry.resourceId === created.resourceId));
    await controller.loadProtocolSet(created.resourceId);
    assert.match(controller.getSnapshot().error, /PROTOCOL_SET_REQUIRED|单份协议/);
    assert.equal((await call('tm.source.status')).activeResourceId, created.resourceId);
    await controller.loadProtocolSet(set.resourceId!);
    assert.equal(controller.getSnapshot().protocol?.resourceId, set.resourceId!);
    assert.equal(controller.getSnapshot().metadata?.documentType, 'vtm.protocol-set');
    const secondarySourceId = setWithBlankNameSource.sources[1].sourceId;
    await controller.request('tm.page.create', { name: 'C 来源引用', protocolResourceId: set.resourceId!,
      references: [{ sourceId: secondarySourceId, packetId: '', telemetryId: 'TM002' }] });
    await controller.refresh();
    const replacementProtocol = JSON.parse(sourceBytes.toString('utf8'));
    replacementProtocol.protocolName = 'C-replacement';
    replacementProtocol.telemetry = replacementProtocol.telemetry.filter((field: any) => field.id === 'TM001')
      .map((field: any) => ({ ...field, name: 'C 侧温度' }));
    const replacementPath = path.join(pickedDirectory, 'replacement.json');
    await writeFile(replacementPath, JSON.stringify(replacementProtocol));
    const replacementAuthorization = await service.authorizePickedProtocolSource(
      await service.access.forModel(model.id, signal), replacementPath, signal);
    const replacementPreview = await controller.previewSourceReplacement(set.resourceId!, secondarySourceId,
      undefined, replacementAuthorization.sourceFileToken);
    assert.deepEqual(replacementPreview.deleted.map((item: any) => item.id), ['TM002']);
    assert.ok(replacementPreview.modified.some((item: any) => item.id === 'TM001'));
    assert.ok(replacementPreview.affectedReferences.some((item: any) => item.telemetryId === 'TM002'));
    const unchangedSet = await readFile(setFile, 'utf8');
    await assert.rejects(controller.request('tm.protocolSet.replace', { resourceId: set.resourceId!,
      version: replacementPreview.targetVersion, protocolSourceId: secondarySourceId,
      sourceFileToken: replacementAuthorization.sourceFileToken }), /SOURCE_REFERENCES_AFFECTED|替换来源会影响/);
    assert.equal(await readFile(setFile, 'utf8'), unchangedSet, '未确认受影响引用时不得替换来源');
    const replacement = await controller.request('tm.protocolSet.replace', { resourceId: set.resourceId!,
      version: replacementPreview.targetVersion, protocolSourceId: secondarySourceId,
      sourceFileToken: replacementAuthorization.sourceFileToken, acknowledgeSourceImpact: true });
    assert.equal(replacement.status, 'OK');
    const replacedSet = JSON.parse(await readFile(setFile, 'utf8'));
    assert.equal(replacedSet.sources[1].sourceId, pickedSourceId, '替换来源要保留协议集内部 sourceId');
    await controller.refreshActiveProtocolSet(set.resourceId!);
    assert.equal((await call('tm.source.status')).activeResourceId, set.resourceId);
    await controller.editSource(setWithSource.sources[0].sourceId); await controller.preference(true);
    controller.operate({ kind: 'insert', index: 1, definition: { id: 'NEW', name: '插入来源字段', dataType: 'UInt8', streamPosition: 1, streamBit: 7, bitWidth: 8, declaredLength: 1 } });
    assert.equal(controller.editorState().definitions[2].id, 'TM003'); assert.equal(controller.editorState().definitions[2].streamPosition, 2);
    await controller.save(); assert.equal(controller.getSnapshot().error, '');
    assert.equal(controller.getSnapshot().editor, undefined);
    assert.equal(controller.getSnapshot().notice, '协议已保存。');
    const refresh = controller.refresh();
    assert.equal(controller.getSnapshot().busy, '');
    assert.equal(controller.getSnapshot().notice, '协议已保存。');
    await refresh;
    assert.equal(controller.getSnapshot().notice, '协议已保存。');
    const savedSet = JSON.parse(await readFile(path.join(root, 'ui-set.json'), 'utf8')); assert.equal(savedSet.sources[0].protocol.telemetry.length, 3); assert.equal(savedSet.sources[0].protocol.telemetry[2].id, 'TM003');
    controller.closeEditor();
    const array = { id:'TM001', name:'16位数组', dataType:'UInt16Array', streamPosition:0, streamBit:7, declaredLength:4, bitWidth:16, elementCount:2, elementLength:2 };
    const arrayCreated = await call('tm.protocol.create',{protocol:{...newTelemetryProtocol({protocolId:'array',protocolName:'数组占用验证'}),telemetry:[array,{id:'TM002',name:'数组后字段',dataType:'UInt8',streamPosition:4,declaredLength:1}]},saveTo:{sourceId:source.id,relativePath:'array.json'},activate:true});
    assert.equal(arrayCreated.status,'OK',JSON.stringify(arrayCreated));
    await controller.openNow(arrayCreated.resourceId);await controller.openEditor();await controller.preference(true);
    controller.operate({kind:'replace',index:0,definition:{...controller.editorState().definitions[0],elementCount:3}});
    assert.equal(controller.editorState().definitions[0].declaredLength,6,'数组元素数量变化应更新总占用长度');
    assert.equal(controller.editorState().definitions[1].streamPosition,6,'后续字段应按数组总占用宽度顺延');
    await controller.save();assert.equal(controller.getSnapshot().error,'');
    assert.equal(controller.getSnapshot().editor, undefined);
    await controller.openNow(arrayCreated.resourceId);const arrayDecoded=await call('tm.decode',{resourceId:arrayCreated.resourceId,hex:'00010002000307'});
    assert.equal(arrayDecoded.status,'OK',JSON.stringify(arrayDecoded));assert.deepEqual(arrayDecoded.items[0].rawValue,['1','2','3']);assert.equal(arrayDecoded.items[1].rawValue,'7');
    await controller.openEditor();
    const beforeInvalidSave = controller.getSnapshot().editor!;
    controller.patchEditor({ definitions: [{ ...beforeInvalidSave.definitions[0], streamPosition: -1 }, ...beforeInvalidSave.definitions.slice(1)], dirty: true });
    await controller.save();
    assert.ok(controller.getSnapshot().editor?.dirty);
    assert.ok(controller.getSnapshot().error || controller.getSnapshot().modal?.kind === 'issues');
    assert.equal(controller.getSnapshot().notice, '');
    controller.patchEditor(beforeInvalidSave);
    controller.operate({kind:'insert',index:1,definition:{...array,id:'INSERTED_ARRAY',streamPosition:6}});
    assert.equal(controller.editorState().definitions[2].streamPosition,10,'插入两元素数组应顺移完整4字节，而不是bitWidth对应2字节');
    await controller.save();assert.equal(controller.getSnapshot().error,'');
    await controller.openNow(arrayCreated.resourceId);const insertedArrayDecoded=await call('tm.decode',{resourceId:arrayCreated.resourceId,hex:'0001000200030004000507'});
    assert.equal(insertedArrayDecoded.status,'OK',JSON.stringify(insertedArrayDecoded));assert.deepEqual(insertedArrayDecoded.items[1].rawValue,['4','5']);assert.equal(insertedArrayDecoded.items[2].rawValue,'7');
    const gapFile = path.join(root, 'gap.json');
    const gap = await call('tm.protocol.create', { protocol: {
      ...newTelemetryProtocol({ protocolName: '历史空洞回归' }),
      telemetry: [
        { id: 'TM001', name: 'A', dataType: 'UInt16', streamPosition: 10, streamBit: 7, declaredLength: 2, bitWidth: 16 },
        { id: 'TM002', name: 'B', dataType: 'UInt16', streamPosition: 12, streamBit: 7, declaredLength: 2, bitWidth: 16 },
        { id: 'TM003', name: 'C', dataType: 'UInt8', streamPosition: 14, streamBit: 7, declaredLength: 1, bitWidth: 8 },
      ],
    }, saveTo: { sourceId: source.id, relativePath: 'gap.json' } });
    await controller.openNow(gap.resourceId);
    await controller.openEditor();
    await controller.preference(false);
    controller.operate({ kind: 'delete', index: 1 });
    assert.equal(controller.editorState().definitions[1].streamPosition, 14);
    await controller.preference(true);
    assert.equal(controller.editorState().definitions[1].streamPosition, 14);
    const position = telemetryInsertionStart(controller.editorState().definitions, 1, {}, false);
    controller.operate({ kind: 'insert', index: 1, definition: {
      id: 'TM004', name: 'D', dataType: 'UInt8', streamPosition: position / 8, streamBit: 7, declaredLength: 1, bitWidth: 8,
    } });
    await controller.save();
    assert.equal(controller.getSnapshot().error, '');
    const gapDisk = JSON.parse(await readFile(gapFile, 'utf8'));
    assert.deepEqual(gapDisk.telemetry.map((field: any) => [field.id, field.name, field.streamPosition, field.streamBit, field.declaredLength, field.bitWidth]), [
      ['TM001', 'A', 10, 7, 2, 16], ['TM003', 'D', 12, 7, 1, 8], ['TM004', 'C', 15, 7, 1, 8],
    ]);
    await controller.openNow(gap.resourceId);
    assert.equal(controller.getSnapshot().definitions[1].streamPosition, 12);
  } finally { controller.dispose(); await service.dispose(); await runtime.stop(); await rm(pickedDirectory,{recursive:true,force:true}); }
});
