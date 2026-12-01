import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { mkdir, readFile, writeFile, rename, readdir } from 'node:fs/promises';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';
import { applyEditorOperation } from '../packages/vtsuite-telemetry/src/editor-operations.js';

async function fixture() {
  const root = path.resolve('.local/tests/tm-host-native', randomUUID()); await mkdir(root, { recursive: true });
  const signal = new AbortController().signal, library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '协议集受控操作' }, signal), other = await library.catalog.create({ name: '外部型号' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  await library.catalog.bindSession(model.id, 'tm-set-session', signal);
  const source = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol' }, signal);
  const manager = new RuntimeManager({ executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'), stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library); await service.initialize();
  let approve = true;
  const tools = createTelemetryTools(service, async () => approve);
  const run = (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === 'vtsuite_tm_' + name)!.execute(args, { signal, agent: { id: 'tm-set-session' } } as never) as Promise<Record<string, any>>;
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel('tm.' + method, { ...args, modelId: model.id }, signal);
  return { root, signal, library, model, other, source, manager, service, run, call, deny() { approve = false; }, async dispose() { await service.dispose(); await manager.stop(); } };
}
const protocol = { schemaVersion: '2.0', protocolId: 'source', protocolName: '来源协议', telemetry: [{ id: 'A', name: '来源遥测', dataType: 'UInt8', streamPosition: 0, declaredLength: 1 }] };

test('Agent-created telemetry protocols and sets record their file identities in the model Catalog', async () => {
  const f = await fixture();
  try {
    const directoryPath = path.join(f.root, '协议');
    await mkdir(directoryPath);
    const directory = await f.library.catalog.register({
      modelId: f.model.id, path: directoryPath, resourceKind: 'tm_protocol', category: '协议与配置',
    }, f.signal);
    const args = { protocol, saveTo: { sourceId: directory.id, relativePath: 'TM.json' } };
    const saved = await f.run('protocol_create', args);
    const set = await f.run('protocol_set', { operation: 'create', name: '遥测协议集', saveTo: { sourceId: directory.id, relativePath: 'TM-set.json' } });
    for (const result of [saved, set]) {
      assert.equal(result.status, 'OK', JSON.stringify(result));
      const registered = (await f.library.catalog.load(f.signal)).sources.find(source => source.id === result.sourceId);
      assert.equal(registered?.modelId, f.model.id);
      assert.equal(registered?.resourceKind, 'tm_protocol');
      assert.equal(registered?.category, directory.category);
      assert.equal(registered?.type, 'file');
      assert.equal(path.dirname(registered!.absolutePath), directoryPath);
      assert.equal(registered?.displayName, path.basename(result.file.path));
      assert.equal(result.catalogResourceId, resourceId(registered!.id, ''));
      assert.equal((await f.call('protocol.snapshot', { resourceId: result.catalogResourceId, saved: true })).status, 'OK');
    }
    const before = await readFile(path.join(directoryPath, 'TM.json'));
    assert.notEqual((await f.run('protocol_create', args)).status, 'OK');
    assert.deepEqual(await readFile(path.join(directoryPath, 'TM.json')), before);
    const catalog = await f.library.catalog.load(f.signal);
    assert.equal(catalog.sources.filter(source => source.type === 'file').length, 2);
    assert.ok(catalog.sources.filter(source => source.type === 'file').every(source => source.modelId === f.model.id));
  } finally { await f.dispose(); }
});

test('telemetry Save As uses the standard protocol folder and registers a full set without switching reception', async () => {
  const f = await fixture();
  try {
    const directoryPath = path.join(f.root, '协议 另存验收');
    await mkdir(directoryPath);
    const directory = await f.library.catalog.register({ modelId: f.model.id, path: directoryPath, category: '协议与配置' }, f.signal);
    const saveTo = (relativePath: string) => ({ sourceId: directory.id, relativePath });
    const single = await f.call('protocol.create', { protocol, saveTo: saveTo('单份协议.json'), activate: true, limit: 1 });
    const original = await readFile(path.join(directoryPath, '单份协议.json'));
    const field = { ...protocol.telemetry[0], name: '只修改另存副本' };
    const saved = await f.call('protocol.patch', {
      resourceId: single.catalogResourceId, version: single.version, changes: [{ index: 0, definition: field }],
      saveTo: saveTo('单份协议 副本.json'), limit: 1,
    });
    assert.equal(saved.definitions[0].name, field.name);
    assert.deepEqual(await readFile(path.join(directoryPath, '单份协议.json')), original);
    assert.equal((await f.call('runtime.status')).activeVersion, single.version);
    const target = await f.library.resolver.resolve(saved.catalogResourceId, f.signal);
    assert.equal(target.filename, '单份协议 副本.json');
    await assert.rejects(f.call('protocol.patch', {
      resourceId: single.catalogResourceId, version: single.version,
      saveTo: saveTo('单份协议.json'), overwrite: true,
    }), { code: 'SAME_PROTOCOL_DESTINATION' });

    const set = await f.call('protocolSet.create', {
      protocol: { documentType: 'vtm.protocol-set', schemaVersion: '1.0', protocolSetId: 'set-a', protocolSetName: '组合协议',
        sources: ['a', 'b'].map(sourceId => ({ sourceId, groupName: sourceId, originalFilename: sourceId + '.json',
          protocol: { ...protocol, protocolId: sourceId, telemetry: [{ ...protocol.telemetry[0], id: 'TM-' + sourceId }] } })) },
      saveTo: saveTo('组合协议.protocol-set.json'), limit: 1,
    });
    const savedSet = await f.call('protocol.patch', {
      resourceId: set.catalogResourceId, version: set.version, saveTo: saveTo('组合协议 副本.protocol-set.json'), limit: 1,
    });
    await f.manager.restart();
    const reopened = await f.call('protocol.snapshot', { resourceId: savedSet.catalogResourceId, saved: true, limit: 1 });
    assert.equal(reopened.total, 2);
    assert.deepEqual(reopened.protocol.sources.map((source: { sourceId: string }) => source.sourceId), ['a', 'b']);
  } finally { await f.dispose(); }
});

test('a short Float32 preserves the following byte, Float64, formula and Float32 array on the Runtime API', async () => {
  const f = await fixture();
  try {
    const created = await f.call('protocol.create', {
      protocol: { ...protocol, telemetry: [
        { id: 'F3', name: '短浮点', dataType: 'Float32', streamPosition: 0, streamBit: 7, declaredLength: 1,
          bitWidth: 3, rawFloatPaddingMode: 'zero_extend_high_bits' },
        { id: 'NEXT', name: '紧邻字节', dataType: 'UInt8', streamPosition: 1, declaredLength: 1 },
        { id: 'F64', name: '双精度', dataType: 'Float64', streamPosition: 2, declaredLength: 8,
          conversion: { formula: { type: 'ArithmeticExpression', expression: 'raw * 2', dependencies: ['raw'] } } },
        { id: 'ARR', name: '浮点数组', dataType: 'Float32Array', streamPosition: 10, declaredLength: 8,
          bitWidth: 32, elementCount: 2, elementLength: 4 },
      ] },
      saveTo: { sourceId: f.source.id, relativePath: 'short-float-array.json' }, limit: 1,
    });
    const decoded = await f.call('decode', { resourceId: created.catalogResourceId, hex: 'A0073FF80000000000003F80000040000000' });
    assert.equal(decoded.status, 'OK', JSON.stringify(decoded));
    assert.equal(Number(decoded.items[0].rawValue), Math.fround(5 * 2 ** -149));
    assert.equal(decoded.items[1].rawValue, '7');
    assert.equal(decoded.items[2].rawValue, 1.5);
    assert.equal(Number(decoded.items[2].engineeringValue), 3);
    assert.deepEqual(decoded.items[3].rawValue, [1, 2]);
  } finally { await f.dispose(); }
});

test('editing exact bit positions rejects a stale physical layout before writing the protocol', async () => {
  const f = await fixture();
  try {
    const field = { id: 'F3', name: '离散三位', dataType: 'Float32', streamPosition: 0, streamBit: 2, bitWidth: 3,
      declaredLength: 4, elementLength: 4, endianness: 'BigEndian', bitNumbering: 'LSB0',
      rawFloatPaddingMode: 'zero_extend_high_bits', positions: [
        { byteOffset: 0, bit: 2 }, { byteOffset: 2, bit: 6 }, { byteOffset: 3, bit: 4 },
      ] };
    const file = 'precise-positions.json';
    const created = await f.call('protocol.create', { protocol: { ...protocol, telemetry: [field] },
      saveTo: { sourceId: f.source.id, relativePath: file }, limit: 1 });
    const originalBytes = await readFile(path.join(f.root, file));
    const patch = (definition: Record<string, unknown>) => f.call('protocol.patch', {
      resourceId: created.catalogResourceId, version: created.version,
      changes: [{ index: 0, definition }], limit: 1,
    });
    for (const stale of [{ streamPosition: 1 }, { streamBit: 1 }, { bitWidth: 4 }, { declaredLength: 5 }]) {
      await assert.rejects(patch({ ...field, ...stale }), { code: 'EXPLICIT_POSITIONS_MISMATCH' });
    }
    assert.deepEqual(await readFile(path.join(f.root, file)), originalBytes);
    const positions = field.positions.map(position => ({ ...position, byteOffset: position.byteOffset + 1 }));
    const moved = await patch({ ...field, streamPosition: 1, positions });
    assert.deepEqual(moved.definitions[0].positions, positions);
    assert.equal(moved.definitions[0].streamPosition, 1);
    const decoded = await f.call('decode', { resourceId: created.catalogResourceId, hex: '0004000010' });
    assert.equal(Number(decoded.items[0].rawValue), 5 * 2 ** -149);
  } finally { await f.dispose(); }
});

test('manual creation, XML import and editor saves agree for short Float32 in both byte orders and sparse positions', async () => {
  const f = await fixture();
  try {
    const fields: Record<string, any>[] = [];
    const frameBytes: Buffer[] = [];
    const patterns = [5, 0x53, 0x1234, 0x56789a, 0x3f800000, 0x40400000];
    const widths = [3, 7, 16, 24, 31, 32];
    let streamPosition = 0;
    for (const endianness of ['BigEndian', 'LittleEndian']) {
      for (const [index, bitWidth] of widths.entries()) {
        const declaredLength = Math.ceil(bitWidth / 8);
        const id = endianness[0] + bitWidth;
        const rawFloatPaddingMode = bitWidth === 16 ? 'zero_extend_high_16' : bitWidth === 24 ? 'zero_extend_high_8'
          : bitWidth < 32 ? 'zero_extend_high_bits' : undefined;
        fields.push({ id, name: id, description: id, subsystem: '短浮点验收', dataType: 'Float32',
          streamPosition, streamBit: 7, bitWidth, declaredLength, elementLength: declaredLength,
          endianness, bitNumbering: 'LSB0', ...(rawFloatPaddingMode ? { rawFloatPaddingMode } : {}) });
        const shifted = Number(BigInt(patterns[index]) << BigInt(declaredLength * 8 - bitWidth));
        const bytes = Buffer.alloc(declaredLength);
        if (endianness === 'BigEndian') bytes.writeUIntBE(shifted, 0, declaredLength);
        else bytes.writeUIntLE(shifted, 0, declaredLength);
        frameBytes.push(bytes);
        streamPosition += declaredLength;
      }
    }
    const sparse = { id: 'SPARSE', name: '非连续', description: '三位跨四字节', subsystem: '短浮点验收',
      dataType: 'Float32', streamPosition, streamBit: 2, bitWidth: 3, declaredLength: 4,
      elementLength: 4, endianness: 'BigEndian', bitNumbering: 'LSB0', rawFloatPaddingMode: 'zero_extend_high_bits',
      positions: [{ byteOffset: streamPosition, bit: 2 },
        { byteOffset: streamPosition + 2, bit: 6 }, { byteOffset: streamPosition + 3, bit: 4 }] };
    fields.push(sparse);
    frameBytes.push(Buffer.from('04000010', 'hex'));
    const hex = Buffer.concat(frameBytes).toString('hex');
    const destination = (relativePath: string) => ({ sourceId: f.source.id, relativePath });
    const create = (relativePath: string, telemetry = fields) => f.call('protocol.create', {
      protocol: { ...protocol, telemetry }, saveTo: destination(relativePath), limit: 1,
    });
    const manual = await create('manual-floats.json');
    const xml = await f.call('protocol.export', { resourceId: manual.catalogResourceId,
      saveTo: destination('float-wire.xml') });
    const draft = await f.call('protocol.import', { resourceId: xml.resourceId, limit: 16 });
    const imported = await f.call('protocol.importConfirm', { draftId: draft.draftId,
      saveTo: destination('import-floats.json'), limit: 16 });
    assert.equal(imported.status, 'OK', JSON.stringify(imported.issues));

    const displaced = fields.map(row => ({ ...row, streamPosition: row.streamPosition + 1,
      ...(row.positions ? { positions: row.positions.map((item: { byteOffset: number; bit: number }) =>
        ({ ...item, byteOffset: item.byteOffset + 1 })) } : {}) }));
    const editable = await create('editor-floats.json', displaced);
    let edited: Record<string, any>[] = displaced;
    for (const [index, row] of fields.entries()) {
      edited = applyEditorOperation(edited, { kind: 'replace', index,
        definition: { ...edited[index], streamPosition: row.streamPosition } }, false).definitions;
    }
    await f.call('protocol.patch', { version: editable.version, resourceId: editable.catalogResourceId,
      changes: edited.map((definition, index) => ({ index, definition })), limit: 1 });

    const physicalLayout = (telemetry: Record<string, any>[]) => telemetry.map(row => ({
      id: row.id, dataType: row.dataType, streamPosition: row.streamPosition, streamBit: row.streamBit ?? 7,
      bitWidth: row.bitWidth ?? 0, declaredLength: row.declaredLength,
      elementLength: row.elementLength > 0 ? row.elementLength : row.declaredLength,
      endianness: row.endianness ?? 'BigEndian', bitNumbering: row.bitNumbering ?? 'Unspecified',
      rawFloatPaddingMode: row.rawFloatPaddingMode ?? '', positions: row.positions ?? [],
    })).sort((a, b) => a.id.localeCompare(b.id));
    const verify = async (relativePath: string, rid: string) => {
      const formal = JSON.parse(await readFile(path.join(f.root, relativePath), 'utf8'));
      assert.deepEqual(physicalLayout(formal.telemetry), physicalLayout(fields), relativePath);
      const decoded = await f.call('decode', { resourceId: rid, hex, limit: 16 });
      const byId = new Map(decoded.items.map((item: any) => [item.telemetryId, item]));
      const raw32 = Buffer.alloc(4);
      for (const [index, row] of fields.entries()) {
        const expected = index < 12 ? patterns[index % patterns.length] : 5;
        raw32.writeUInt32BE(expected);
        const item = byId.get(row.id) as any;
        assert.equal(Number(item?.rawValue), raw32.readFloatBE(), relativePath + ' ' + row.id);
        assert.equal(parseInt(item?.rawHex, 16), expected, relativePath + ' ' + row.id);
        assert.equal(item?.quality, 'VALID');
      }
    };
    await verify('manual-floats.json', manual.catalogResourceId);
    await verify('import-floats.json', imported.catalogResourceId);
    await verify('editor-floats.json', editable.catalogResourceId);
  } finally { await f.dispose(); }
});

test('Protocol Set Tool results are lossless JSON with omitted options and generated source identity stays fixed through apply', async () => {
  const f = await fixture();
  const lossless = (value: Record<string, any>) => assert.deepEqual(JSON.parse(JSON.stringify(value)), value, 'Tool返回值必须已是无损JSON，不能依赖出口stringify删除undefined');
  try {
    const incoming = await f.call('protocol.create', { protocol, saveTo: { sourceId: f.source.id, relativePath: 'lossless-source.json' } });
    const set = await f.run('protocol_set', { operation: 'create', name: '省略可选参数', saveTo: { sourceId: f.source.id, relativePath: 'lossless-set.json' } });
    lossless(set);
    const add = await f.run('protocol_set', { operation: 'add', protocolResourceId: set.resourceId, version: set.version, sourceResourceId: incoming.resourceId });
    assert.equal(add.status, 'PROPOSED', JSON.stringify(add)); lossless(add);
    const generatedSourceId = add.operationArguments.protocolSourceId;
    assert.match(generatedSourceId, /^[0-9a-f-]{36}$/i);
    assert.equal(add.validation.protocol.sources[0].sourceId, generatedSourceId);
    const persisted = JSON.parse(await readFile(path.join(f.root, '.vtsuite/tm-drafts', add.draftId + '.json'), 'utf8'));
    assert.equal(persisted.operationArguments.protocolSourceId, generatedSourceId);
    const reviewed = await f.run('protocol_edit_review', { draftId: add.draftId }); lossless(reviewed);
    const added = await f.run('protocol_edit_apply', { draftId: add.draftId, expectedVersion: set.version });
    assert.equal(added.status, 'OK', JSON.stringify(added)); lossless(added);
    assert.equal(JSON.parse(await readFile(path.join(f.root, 'lossless-set.json'), 'utf8')).sources[0].sourceId, generatedSourceId);
    const renamed = await f.run('protocol_set', { operation: 'rename', protocolResourceId: set.resourceId, version: added.version, protocolSourceId: generatedSourceId, name: '重命名后' });
    assert.equal(renamed.status, 'PROPOSED', JSON.stringify(renamed)); lossless(renamed);
    const renameApplied = await f.run('protocol_edit_apply', { draftId: renamed.draftId, expectedVersion: added.version }); lossless(renameApplied);
    const page = await f.run('page_create', { name: '协议集页面', references: [{ sourceId: generatedSourceId, packetId: '', telemetryId: 'A' }], protocolResourceId: set.resourceId }); lossless(page);
    const pageDraft = await f.run('page_save_to_protocol_set', { pageId: page.page.id, expectedRevision: page.page.revision, protocolResourceId: set.resourceId, expectedVersion: renameApplied.version });
    assert.equal(pageDraft.status, 'PROPOSED', JSON.stringify(pageDraft)); lossless(pageDraft);
    const pageApplied = await f.run('protocol_edit_apply', { draftId: pageDraft.draftId, expectedVersion: renameApplied.version }); lossless(pageApplied);
    assert.equal(pageApplied.status, 'OK', JSON.stringify(pageApplied));
  } finally { await f.dispose(); }
});

test('Agent Protocol Set mutation is a persistent dry-run draft, approval applies it, restart requires no source file', async () => {
  const f = await fixture();
  try {
    const incoming = await f.call('protocol.create', { protocol, saveTo: { sourceId: f.source.id, relativePath: 'source.json' } });
    const set = await f.run('protocol_set', { operation: 'create', name: '合成协议集', saveTo: { sourceId: f.source.id, relativePath: 'set.json' } });
    assert.equal(set.status, 'OK', JSON.stringify(set));
    const before = await readFile(path.join(f.root, 'set.json'), 'utf8');
    const proposal = await f.run('protocol_set', { operation: 'add', protocolResourceId: set.resourceId, version: set.version, protocolSourceId: 'primary', sourceResourceId: incoming.resourceId, name: '主通道', channel: 'onboard' });
    assert.equal(proposal.status, 'PROPOSED', JSON.stringify(proposal)); assert.equal(proposal.validation.valid, true);
    assert.equal(await readFile(path.join(f.root, 'set.json'), 'utf8'), before, 'dry-run不得修改当前协议集');
    const draftOnDisk = JSON.parse(await readFile(path.join(f.root, '.vtsuite/tm-drafts', proposal.draftId + '.json'), 'utf8'));
    assert.equal(draftOnDisk.operation, 'tm.protocolSet.add');
    const applied = await f.run('protocol_edit_apply', { draftId: proposal.draftId, expectedVersion: set.version });
    assert.equal(applied.status, 'OK', JSON.stringify(applied)); assert.equal(applied.total, 1);
    await rename(path.join(f.root, 'source.json'), path.join(f.root, 'source.removed'));
    await f.manager.restart();
    const reopened = await f.call('protocol.open', { resourceId: set.resourceId, protocolSourceId: 'primary' });
    assert.equal(reopened.total, 1); assert.equal(reopened.definitions[0].id, 'A');
    const decoded = await f.run('decode', { protocolResourceId: set.resourceId, channel: 'telemetry', hex: '3D' });
    assert.equal(decoded.status, 'OK', JSON.stringify(decoded)); assert.equal(decoded.items[0].rawValue, '61');
    assert.equal(decoded.items[0].identity.sourceId, 'primary');
    const renameDraft = await f.run('protocol_set', { operation: 'rename', protocolResourceId: set.resourceId, version: reopened.version, protocolSourceId: 'primary', name: '未批准名称' });
    assert.equal(renameDraft.status, 'PROPOSED', JSON.stringify(renameDraft)); f.deny();
    const denied = await f.run('protocol_edit_apply', { draftId: renameDraft.draftId, expectedVersion: reopened.version });
    assert.equal(denied.status, 'HUMAN_APPROVAL_REQUIRED');
    assert.equal(JSON.parse(await readFile(path.join(f.root, 'set.json'), 'utf8')).sources[0].groupName, '主通道');
  } finally { await f.dispose(); }
});
test('Protocol Set proposal rejects unregistered and cross-model source resource IDs before Native mutation', async () => {
  const f = await fixture();
  try {
    const set = await f.call('protocolSet.create', { name: '范围测试', saveTo: { sourceId: f.source.id, relativePath: 'scope-set.json' } });
    const foreignPath = path.join(f.root, 'foreign.json'); await writeFile(foreignPath, JSON.stringify(protocol));
    const foreign = await f.library.catalog.register({ modelId: f.other.id, path: foreignPath, resourceKind: 'tm_protocol' }, f.signal);
    for (const rid of [resourceId(foreign.id, ''), resourceId('never-registered', '')]) {
      const result = await f.run('protocol_set', { operation: 'add', protocolResourceId: set.resourceId, version: set.version, sourceResourceId: rid, protocolSourceId: 'bad' });
      assert.equal(result.status, 'MODEL_SCOPE_DENIED');
    }
    assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'scope-set.json'), 'utf8')).sources, []);
  } finally { await f.dispose(); }
});
test('Protocol Set page save uses reviewed views and scoped packet-resource decode uses the same Native core', async () => {
  const f = await fixture();
  try {
    const set = await f.call('protocolSet.create', { name: '页面协议集', protocol: { documentType: 'vtm.protocol-set', schemaVersion: '1.0', protocolSetId: 'views-test', protocolSetName: '页面协议集', sources: [{ sourceId: 'primary', groupName: '主遥测', originalFilename: 'embedded.json', channel: 'onboard', protocol }] }, saveTo: { sourceId: f.source.id, relativePath: 'views-set.json' } });
    const page = await f.run('page_create', { name: '嵌入页', references: [{ sourceId: 'primary', packetId: '', telemetryId: 'A' }], protocolResourceId: set.resourceId });
    const proposal = await f.run('page_save_to_protocol_set', { pageId: page.page.id, expectedRevision: page.page.revision, protocolResourceId: set.resourceId, expectedVersion: set.version });
    assert.equal(proposal.status, 'PROPOSED', JSON.stringify(proposal));
    assert.equal(JSON.parse(await readFile(path.join(f.root, 'views-set.json'), 'utf8')).displayViews, undefined);
    const applied = await f.run('protocol_edit_apply', { draftId: proposal.draftId, expectedVersion: set.version });
    assert.equal(applied.status, 'OK', JSON.stringify(applied));
    const saved = JSON.parse(await readFile(path.join(f.root, 'views-set.json'), 'utf8'));
    assert.ok(JSON.stringify(saved.displayViews).includes('嵌入页')); assert.ok(JSON.stringify(saved.displayViews).includes('primary'));
    assert.equal(saved.sources[0].protocol.telemetry[0].id, 'A');
    await f.call('page.remove', { pageId: page.page.id, expectedRevision: applied.page.revision });
    await f.call('protocol.open', { resourceId: set.resourceId });
    assert.equal((await f.call('page.list')).pages.find((p: any) => p.id === page.page.id).name, '嵌入页', '重新打开协议集应恢复内嵌显示页面');
    const packetFile = path.join(f.root, 'packet.bin'); await writeFile(packetFile, Buffer.from([81]));
    const packet = await f.library.catalog.register({ modelId: f.model.id, path: packetFile }, f.signal);
    const decoded = await f.run('decode', { protocolResourceId: set.resourceId, packetResourceId: resourceId(packet.id, ''), channel: 'telemetry' });
    assert.equal(decoded.status, 'OK', JSON.stringify(decoded)); assert.equal(decoded.items[0].rawValue, '81');
    const foreignPacket = await f.library.catalog.register({ modelId: f.other.id, path: packetFile }, f.signal);
    assert.equal((await f.run('decode', { protocolResourceId: set.resourceId, packetResourceId: resourceId(foreignPacket.id, ''), channel: 'telemetry' })).status, 'MODEL_SCOPE_DENIED');
  } finally { await f.dispose(); }
});
test('Protocol Set source-file changes after dry run invalidate application and preserve the set', async () => {
  const f = await fixture();
  try {
    const incoming = await f.call('protocol.create', { protocol, saveTo: { sourceId: f.source.id, relativePath: 'changing-source.json' } });
    const set = await f.call('protocolSet.create', { name: '版本测试', saveTo: { sourceId: f.source.id, relativePath: 'changing-set.json' } });
    const proposal = await f.run('protocol_set', { operation: 'add', protocolResourceId: set.resourceId, version: set.version, protocolSourceId: 'primary', sourceResourceId: incoming.resourceId });
    assert.equal(proposal.status, 'PROPOSED', JSON.stringify(proposal));
    assert.ok(proposal.operationArguments.expectedSourceVersion);
    await writeFile(path.join(f.root, 'changing-source.json'), JSON.stringify({ ...protocol, protocolName: '审核后的外部更改' }));
    const applied = await f.run('protocol_edit_apply', { draftId: proposal.draftId, expectedVersion: set.version });
    assert.equal(applied.status, 'VERSION_CONFLICT', JSON.stringify(applied));
    assert.deepEqual(JSON.parse(await readFile(path.join(f.root, 'changing-set.json'), 'utf8')).sources, []);
  } finally { await f.dispose(); }
});
test('5000-field linked-editor-sized patches retain every field through bounded IPC and clean temporary payloads', async () => {
  const f = await fixture();
  try {
    const telemetry = Array.from({ length: 6000 }, (_, i) => ({ id: 'T' + String(i).padStart(4, '0'), name: '大量联动遥测' + i, dataType: 'UInt8', streamPosition: i, declaredLength: 1, description: '保留未显示的定义属性与工程配置', notes: '该字段参与批量插入后的报文位置顺延，原始备注需在保存和再次打开后完整保留。' }));
    const created = await f.call('protocol.create', { protocol: { ...protocol, telemetry }, saveTo: { sourceId: f.source.id, relativePath: 'large-linked.json' }, limit: 1 }).catch(error => { error.message = 'large create: ' + error.message; throw error; });
    assert.equal(created.total, 6000);
    const changes = telemetry.slice(1000).map((definition, i) => ({ index: i + 1000, definition: { ...definition, name: '联动后' + definition.id, streamPosition: definition.streamPosition + 1 } }));
    assert.ok(Buffer.byteLength(JSON.stringify(changes)) > 1024 * 1024, '该场景必须实际跨越IPC帧上限');
    const checked = await f.call('protocol.validate', { resourceId: created.resourceId, version: created.version, changes, limit: 1 }).catch(error => { error.message = 'large validate: ' + error.message; throw error; }); assert.equal(checked.valid, true);
    const updated = await f.call('protocol.patch', { resourceId: created.resourceId, version: created.version, changes, limit: 1 }).catch(error => { error.message = 'large patch: ' + error.message; throw error; });
    assert.equal(updated.total, 6000);
    const saved = JSON.parse(await readFile(path.join(f.root, 'large-linked.json'), 'utf8'));
    assert.equal(saved.telemetry[0].streamPosition, 0); assert.equal(saved.telemetry[999].streamPosition, 999);
    assert.equal(saved.telemetry[1000].streamPosition, 1001); assert.equal(saved.telemetry[5999].streamPosition, 6000);
    assert.equal(saved.telemetry[5999].description, '保留未显示的定义属性与工程配置');
    assert.equal((await readdir(path.join(f.root, '.vtsuite/tm-drafts'))).filter(name => name.endsWith('.payload.json')).length, 0);
    await f.call('preferences.update', { preferences: { autoUpdateFollowing: true } });
    const resources = await f.call('protocol.list');
    assert.ok(resources.items.every((item: any) => !String(item.path).includes('.vtsuite')), '内部型号配置和草稿不得混入遥测协议库');
  } finally { await f.dispose(); }
});
test('Unloading a telemetry protocol preserves Catalog registration and disk contents', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, 'entry-a.json');
    const created = await f.call('protocol.create', { protocol, saveTo: { sourceId: f.source.id, relativePath: 'entry-a.json' }, activate: true });
    await f.library.catalog.updateSource({ sourceId: created.sourceId, displayName: '协议甲', category: '接收协议' }, f.signal);
    const id = created.catalogResourceId;
    assert.equal((await f.call('protocol.list')).items.find((item: any) => item.resourceId === id).displayName, '协议甲');
    await f.call('protocol.open', { resourceId: id });
    const catalog = await f.library.catalog.load(f.signal), bytes = await readFile(file);
    await f.call('protocol.close', { resourceId: id });
    assert.equal((await f.call('source.status')).activeResourceId, '');
    assert.deepEqual(await f.library.catalog.load(f.signal), catalog);
    assert.deepEqual(await readFile(file), bytes);
    assert.ok((await f.call('protocol.list')).items.some((item: any) => item.resourceId === id));
    await f.call('protocol.open', { resourceId: id });
    assert.equal((await f.call('protocol.snapshot', { resourceId: id })).version, created.version);
  } finally { await f.dispose(); }
});
test('Protocol listing paginates the complete filtered Catalog without duplicates', async () => {
  const f = await fixture();
  try {
    const baseline = (await f.call('protocol.list')).total;
    const directory = path.join(f.root, '分类协议');
    await mkdir(directory);
    const source = await f.library.catalog.register({ modelId: f.model.id, path: directory, resourceKind: 'tm_protocol' }, f.signal);
    await f.library.catalog.change(f.signal, data => { data.sources.find(item => item.id === source.id)!.category = '接收协议'; });
    await Promise.all(Array.from({ length: 231 }, (_, index) => writeFile(path.join(directory, `protocol-${index}.json`), JSON.stringify(protocol))));
    await writeFile(path.join(f.root, 'uncategorized.json'), JSON.stringify(protocol));
    const first = await f.call('protocol.list', { category: '接收协议' });
    assert.equal(first.total, 231);
    assert.equal(first.offset, 0);
    assert.equal(first.limit, 200);
    assert.equal(first.items.length, 200);
    assert.equal(first.nextOffset, 200);
    const last = await f.call('protocol.list', { category: '接收协议', offset: first.nextOffset });
    assert.equal(last.total, 231);
    assert.equal(last.offset, 200);
    assert.equal(last.items.length, 31);
    assert.equal(last.nextOffset, null);
    const all = [...first.items, ...last.items];
    assert.equal(new Set(all.map(item => item.resourceId)).size, 231);
    assert.ok(all.every(item => item.sourceId === source.id && item.category === '接收协议'));
    const unfiltered = await f.call('protocol.list', { offset: 200 });
    assert.equal(unfiltered.total, baseline + 232);
    assert.equal(unfiltered.items.length, baseline + 32);
  } finally { await f.dispose(); }
});
test('Busy runtime status Tool result is lossless JSON during actual XML import', async () => {
  const f = await fixture(), sender = createSocket('udp4');
  let importing: Promise<Record<string, any>> | undefined;
  try {
    const telemetry = Array.from({ length: 6000 }, (_, i) => ({ id: 'BUSY' + i, name: '忙状态检验' + i, dataType: 'UInt8', streamPosition: i, declaredLength: 1 }));
    const created = await f.call('protocol.create', { protocol: { ...protocol, telemetry }, saveTo: { sourceId: f.source.id, relativePath: 'busy-source.json' }, limit: 1 });
    const exported = await f.call('protocol.export', { resourceId: created.resourceId, saveTo: { sourceId: f.source.id, relativePath: 'busy-source.xml' } });
    const live = await f.call('protocol.create', { protocol, activate: true, saveTo: { sourceId: f.source.id, relativePath: 'busy-live.json' } });
    const reserved = createSocket('udp4'); await new Promise<void>(resolve => reserved.bind(0, '127.0.0.1', resolve));
    const port = reserved.address().port; await new Promise<void>(resolve => reserved.close(resolve));
    const settings = await f.call('source.list');
    await f.call('source.configure', { expectedRevision: settings.revision, configuration: { id: 'busy-live', channel: 'telemetry', bindAddress: '127.0.0.1', port } });
    await f.call('recording.start', { saveTo: { sourceId: f.source.id, relativePath: 'busy-recording.sqlite' } });
    await f.call('source.start', { configurationId: 'busy-live', protocolResourceId: live.resourceId });
    const send = (value: number) => new Promise<void>((resolve, reject) => sender.send(Buffer.from([value]), port, '127.0.0.1', error => error ? reject(error) : resolve()));
    await send(42); await new Promise(resolve => setTimeout(resolve, 100));
    const before = await f.call('source.status'); assert.equal(before.running, true); assert.ok(before.receivedDatagrams >= 1);
    importing = f.run('protocol_import', { resourceId: exported.resourceId, limit: 1 });
    let observedRunning = false;
    for (let attempt = 0; attempt < 30; ++attempt) {
      await new Promise(resolve => setTimeout(resolve, 10));
      const observed = await f.call('operation.status');
      if (observed.operation?.method === 'tm.protocol.import' && observed.operation.state === 'RUNNING') { observedRunning = true; break; }
    }
    assert.equal(observedRunning, true);
    const started = performance.now(), busy = await f.run('runtime_status');
    assert.equal(busy.status, 'OK'); assert.equal(busy.operation.state, 'RUNNING');
    assert.equal(busy.state, 'RUNNING'); assert.equal(busy.running, true, '长导入期间必须保留真实接收运行状态');
    assert.equal(busy.port, port); assert.equal(busy.activeResourceId, live.resourceId);
    assert.ok(busy.receivedDatagrams >= before.receivedDatagrams); assert.equal(busy.recording.active, true);
    assert.ok(busy.receivers.some((receiver: any) => receiver.configurationId === 'busy-live' && receiver.running && receiver.port === port));
    assert.deepEqual(JSON.parse(JSON.stringify(busy)), busy, '实际忙状态Tool结果不含undefined或其他非JSON值');
    assert.ok(performance.now() - started < 2500, '忙状态查询不能等待导入工作队列');
    await send(43); await new Promise(resolve => setTimeout(resolve, 100));
    const updated = await f.run('runtime_status');
    assert.equal(updated.state, 'RUNNING'); assert.equal(updated.running, true);
    assert.ok(updated.receivedDatagrams > busy.receivedDatagrams, '导入期间状态计数应随真实UDP报文增长');
    assert.ok(updated.decodedPackets > busy.decodedPackets); assert.equal(updated.recording.active, true);
    assert.deepEqual(JSON.parse(JSON.stringify(updated)), updated);
    const imported = await importing; assert.equal(imported.status, 'OK', JSON.stringify(imported)); assert.equal(imported.total, 6000);
    await f.call('source.stop', { configurationId: 'busy-live' }); await f.call('recording.stop');
  } finally { await importing?.catch(() => {}); try { sender.close(); } catch {} await f.dispose(); }
});
test('6000-field XML imports remain complete through Host and Agent paging, source-aware validation and confirmation', async () => {
  const f = await fixture();
  try {
    const telemetry = Array.from({ length: 6000 }, (_, i) => ({ id: 'IM' + String(i).padStart(4, '0'), name: '分页导入遥测' + i, dataType: 'UInt8', streamPosition: i, declaredLength: 1, description: '大协议导入必须保留该遥测定义的字段及来源映射。' }));
    const created = await f.call('protocol.create', { protocol: { ...protocol, telemetry }, saveTo: { sourceId: f.source.id, relativePath: 'import-source.json' }, limit: 1 });
    const exported = await f.call('protocol.export', { resourceId: created.resourceId, saveTo: { sourceId: f.source.id, relativePath: 'import-source.xml' } });
    const sourceBefore = await readFile(path.join(f.root, 'import-source.xml'), 'utf8');
    const importing = f.run('protocol_import', { resourceId: exported.resourceId, limit: 200 });
    let running: Record<string, any> | undefined;
    for (let attempt = 0; attempt < 30; ++attempt) {
      await new Promise(resolve => setTimeout(resolve, 10));
      const observed = await f.call('operation.status');
      if (observed.operation?.method === 'tm.protocol.import' && observed.operation.state === 'RUNNING') { running = observed.operation; break; }
    }
    assert.ok(running, '应能读取实际大导入的进行中状态');
    const statusStarted = performance.now(), busy = await f.run('runtime_status');
    assert.equal(busy.status, 'OK'); assert.equal(busy.operation.state, 'RUNNING');
    assert.deepEqual(JSON.parse(JSON.stringify(busy)), busy, '忙状态Tool返回也必须是无损JSON');
    assert.ok(performance.now() - statusStarted < 2500, 'runtime_status不能等待大导入队列完成');
    const imported = await importing;
    assert.equal(imported.status, 'OK', JSON.stringify(imported)); assert.equal(imported.total, 6000); assert.equal(imported.definitions.length, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(imported)) < 1024 * 1024); assert.equal(imported.draft.tables, undefined);
    const definitions = [...imported.definitions]; let nextOffset = imported.nextOffset;
    while (nextOffset !== null) {
      const page = await f.run('import_page', { draftId: imported.draftId, offset: nextOffset, limit: 200 });
      assert.equal(page.status, 'OK', JSON.stringify(page)); assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1024 * 1024);
      assert.ok(page.definitions.length > 0); definitions.push(...page.definitions); nextOffset = page.nextOffset;
    }
    assert.equal(definitions.length, 6000); assert.equal(definitions[5999].id, 'IM5999');
    const validateStarted = performance.now();
    const checked = await f.run('import_edit', { operation: 'validate', draftId: imported.draftId, changes: [{ index: 5999, definition: { ...definitions[5999], name: '末尾局部修正' } }], limit: 1 });
    const validateMs = performance.now() - validateStarted;
    assert.equal(checked.status, 'OK', JSON.stringify(checked)); assert.equal(checked.valid, true);
    const confirmStarted = performance.now();
    const saved = await f.run('import_edit', { operation: 'confirm', draftId: imported.draftId, saveTo: { sourceId: f.source.id, relativePath: 'normalized-import.json' }, limit: 1 });
    const confirmMs = performance.now() - confirmStarted;
    assert.equal(saved.status, 'OK', JSON.stringify(saved)); assert.equal(saved.total, 6000);
    const disk = JSON.parse(await readFile(path.join(f.root, 'normalized-import.json'), 'utf8'));
    await writeFile(path.join(f.root, 'large-import-timings.json'), JSON.stringify({ telemetryCount: 6000, validateMs, confirmMs }, null, 2));
    assert.equal(disk.telemetry.length, 6000); assert.equal(disk.telemetry[0].id, 'IM0000'); assert.equal(disk.telemetry[5999].name, '末尾局部修正');
    assert.equal(await readFile(path.join(f.root, 'import-source.xml'), 'utf8'), sourceBefore);
    const replaced = await f.run('protocol_import', { resourceId: exported.resourceId }); assert.equal(replaced.status, 'OK');
    assert.equal((await f.run('import_page', { draftId: imported.draftId })).status, 'IMPORT_DRAFT_REPLACED');
    assert.equal((await f.run('import_edit', { operation: 'confirm', draftId: replaced.draftId, saveTo: { sourceId: f.source.id, relativePath: 'normalized-import.json' } })).status, 'FILE_EXISTS');
    const operation = await f.run('runtime_status'); assert.equal(operation.status, 'OK'); assert.ok(operation.operation);
  } finally { await f.dispose(); }
});
test('Word import tables and field remapping use the same retained Native draft before confirmation', async () => {
  const f = await fixture();
  try {
    const created = await f.call('protocol.create', { protocol, saveTo: { sourceId: f.source.id, relativePath: 'table-source.json' } });
    const exported = await f.call('protocol.export', { resourceId: created.resourceId, saveTo: { sourceId: f.source.id, relativePath: 'table-source.docx' } });
    const imported = await f.run('protocol_import', { resourceId: exported.resourceId });
    assert.equal(imported.status, 'OK', JSON.stringify(imported)); assert.ok(imported.tableCount > 0);
    const table = await f.run('import_page', { operation: 'table', draftId: imported.draftId, tableIndex: 0, rowOffset: 0, rowLimit: 1 });
    assert.equal(table.status, 'OK', JSON.stringify(table)); assert.equal(table.rows.length, 1); assert.ok(table.rowTotal > 0);
    const fieldToColumn = { source_order: 0, id: 1, name: 2, source_symbol: 3, stream_position: 4, declared_length: 5, data_type: 6, scale: 7 };
    const remapped = await f.run('import_edit', { operation: 'remap', draftId: imported.draftId, tableIndex: 0, fieldToColumn });
    assert.equal(remapped.status, 'OK', JSON.stringify(remapped));
    const invalid = await f.run('import_edit', { operation: 'remap', draftId: imported.draftId, tableIndex: 0, fieldToColumn: { ...fieldToColumn, id: 99 } });
    assert.equal(invalid.status, 'IMPORT_MAPPING_INVALID');
    const validated = await f.run('import_edit', { operation: 'validate', draftId: imported.draftId });
    assert.equal(validated.status, 'OK', JSON.stringify(validated)); assert.equal(validated.valid, true);
    const confirmed = await f.run('import_edit', { operation: 'confirm', draftId: imported.draftId, saveTo: { sourceId: f.source.id, relativePath: 'table-normalized.json' } });
    assert.equal(confirmed.status, 'OK', JSON.stringify(confirmed));
    const disk = JSON.parse(await readFile(path.join(f.root, 'table-normalized.json'), 'utf8'));
    assert.equal(disk.telemetry.length, 1); assert.equal(disk.telemetry[0].id, 'A'); assert.equal(disk.telemetry[0].name, '来源遥测');
  } finally { await f.dispose(); }
});
test('UI import confirmation saves a pending version without replacing the recording snapshot', async () => {
  const f = await fixture();
  try {
    const created = await f.call('protocol.create', { protocol, activate: true, saveTo: { sourceId: f.source.id, relativePath: 'active-import-target.json' } });
    const imported = await f.call('protocol.import', { resourceId: created.resourceId });
    const candidate = { ...protocol, telemetry: [{ ...protocol.telemetry[0], name: '确认后的新定义' }] };
    const before = await readFile(path.join(f.root, 'active-import-target.json'), 'utf8');
    await f.call('recording.start', { saveTo: { sourceId: f.source.id, relativePath: 'active-import-recording.sqlite' } });
    const saved = await f.call('protocol.importConfirm', { draftId: imported.draftId, protocol: candidate, overwrite: true, saveTo: { sourceId: f.source.id, relativePath: 'active-import-target.json' } });
    assert.equal(saved.status, 'OK');
    assert.equal(saved.pendingApply, true);
    assert.equal(saved.activeVersion, created.version);
    assert.notEqual(await readFile(path.join(f.root, 'active-import-target.json'), 'utf8'), before);
    assert.equal((await f.call('protocol.snapshot', { resourceId: created.resourceId })).definitions[0].name, '来源遥测');
    await f.call('recording.stop');
    const reopened = await f.call('protocol.open', { resourceId: saved.resourceId });
    assert.equal(reopened.version, saved.savedVersion);
    assert.equal(reopened.definitions[0].name, '确认后的新定义');
  } finally { await f.dispose(); }
});

test('picked unregistered XML creates only the saved JSON catalog entry', async () => {
  const f = await fixture();
  try {
    const original = await f.call('protocol.create', { protocol, saveTo: { sourceId: f.source.id, relativePath: 'xml-oracle.json' } });
    await f.call('protocol.export', { resourceId: original.resourceId, saveTo: { sourceId: f.source.id, relativePath: 'outside-source.xml' } });
    const filename = path.join(f.root, 'outside-source.xml');
    const bytes = await readFile(filename);
    const scope = await f.service.access.forModel(f.model.id, f.signal);
    const before = await f.library.catalog.load(f.signal);
    const draft = await f.service.importPickedProtocol(scope, filename, f.signal);
    assert.equal(draft.total, 1);
    assert.deepEqual(await f.library.catalog.load(f.signal), before);
    const page = await f.call('protocol.importPage', { draftId: draft.draftId });
    assert.equal(page.definitions[0].id, 'A');
    const saved = await f.call('protocol.importConfirm', { draftId: draft.draftId, saveTo: { sourceId: f.source.id, relativePath: 'saved-import.json' } });
    assert.equal(saved.status, 'OK');
    assert.ok(saved.catalogResourceId);
    assert.deepEqual(await readFile(filename), bytes);
    const after = await f.library.catalog.load(f.signal);
    assert.equal(after.sources.length, before.sources.length + 1);
    assert.ok(after.sources.some(source => source.absolutePath.endsWith('saved-import.json')));
    assert.ok(!after.sources.some(source => source.absolutePath === filename));
    await f.call('protocol.open', { resourceId: saved.catalogResourceId });
  } finally { await f.dispose(); }
});
