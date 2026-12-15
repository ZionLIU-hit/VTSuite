import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { NativeModelScope } from '../packages/vtsuite-runtime-host/src/access.js';
import type { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { appendProtocol, combineProtocols } from '../packages/vtsuite-telemetry-ui/src/batch-exchange.js';
import { exportPacketWorkbooks, importProtocolBatch, importWorkbookFolder } from '../packages/vtsuite-telemetry-ui/src/batch-host.js';

const row = (id: string, streamPosition = 0) => ({ id, name: id, dataType: 'UInt8', streamPosition, declaredLength: 1 });
const input = (name: string, id: string) => ({
  sourceName: name + '.xlsx', protocol: { telemetry: [row(id)] },
});
const section = (name: string, id: string) => ({
  sourceName: name + '.xml', protocol: {
    telemetryModel: { templates: [{ id: 'header', name }], packets: [{ id: 'p', name, templateId: 'header', match: [] }] },
    telemetry: [{ ...row(id), packetBindings: [{ packetId: 'p' }] }],
  },
});

test('batch merges XLSX and XML and appends only new packets with inherited offset', () => {
  const sources = [input('甲', 'a'), section('乙', 'b'), section('丙', 'c')];
  const base = { protocolName: '原协议', edsByteOffset: 6, telemetry: [row('orig', 6)] };
  const originals = structuredClone([sources, base]);
  const combined = combineProtocols(sources);
  const merged = appendProtocol(base, combined, '合并协议');
  assert.deepEqual([sources, base], originals);
  assert.equal(merged.protocolName, '原协议');
  assert.deepEqual(merged.packetOrder, ['甲', '乙', '丙']);
  assert.deepEqual(merged.telemetry.map((r: any) => [r.id, r.streamPosition]), [['orig', 6], ['a', 6], ['b', 6], ['c', 6]]);
  assert.deepEqual(merged.telemetry.slice(1).map((r: any) => r.packetBindings[0].packetId),
    merged.telemetryModel.packets.map((p: any) => p.id));
  assert.equal(new Set(merged.telemetryModel.packets.map((p: any) => p.id)).size, 3);
  assert.equal(new Set(merged.telemetryModel.templates.map((t: any) => t.id)).size, 2);
  assert.throws(() => appendProtocol(base, { ...combined, edsByteOffset: 2 }, '协议'), /偏置/);
  assert.throws(() => appendProtocol(base, input('甲', 'orig').protocol, '甲.xlsx'), /甲.xlsx.*orig/);
  assert.throws(() => combineProtocols([input('甲','t'),input('甲','c')]), /重复/);
  assert.throws(() => combineProtocols([input('甲','tm01'),input('乙','tm01')]), /乙.xlsx.*tm01/);
});

test('a shared field in split workbooks keeps both bindings, conflicting values block merge', () => {
  const sources = [section('甲','shared'), section('乙','shared')];
  const merged = combineProtocols(sources);
  assert.equal(merged.telemetry.length, 1);
  assert.equal(merged.telemetry[0].packetBindings.length, 2);
  sources[1].protocol.telemetry[0].streamPosition = 2;
  assert.throws(() => combineProtocols(sources), /乙.xml.*shared/);
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'tm-batch-test-'));
  const scope: NativeModelScope = { modelId: 'm', actor: { kind: 'ui' }, sources: [
    { type: 'directory', modelId: 'm', id: 'dir', absolutePath: directory, displayName: '协议', category: '协议', resourceKind: 'tm_protocol' },
  ] };
  const signal = new AbortController().signal;
  return { directory, scope, signal, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

test('folder import uses immediate XLSX files in natural order, skipping temp files and subfolders', async () => {
  const { directory, scope, signal, cleanup } = await fixture();
  const files: string[] = [];
  const service = {
    async importPickedProtocol(_: unknown, file: string) {
      files.push(path.basename(file));
      return { status: 'OK', draftId: 'd', definitions: [row('tm' + files.length)], total: 1 };
    },
    async request(method: string, args: any) {
      assert.equal(method, 'tm.protocol.importValidate');
      assert.equal(args.protocol.protocolName, path.basename(directory));
      assert.deepEqual(args.protocol.packetOrder, files.map(file => file.split('.')[0]));
      return { status: 'OK', draftId: args.draftId };
    },
  } as unknown as TelemetryService;
  try {
    await mkdir(path.join(directory, '子目录.xlsx'));
    for (const file of ['子目录.xlsx/忽略.xlsx', '~$包.xlsx', '其他.xml', '旧版.xls'])
      await writeFile(path.join(directory, file), '');
    const run = () => importWorkbookFolder(service, scope, directory, signal);
    await assert.rejects(run(), /没有可导入的 XLSX/);
    await writeFile(path.join(directory, '包10.XLSX'), '');
    const single = await run();
    assert.equal(single.sourceName, path.basename(directory));
    assert.deepEqual(single.sourceNames, ['包10.XLSX']);
    files.length = 0;
    for (const file of ['包2.xlsx', '包1.xlsx', '包02.xlsx']) await writeFile(path.join(directory, file), '');
    const batch = await run();
    assert.deepEqual(batch.sourceNames, ['包1.xlsx', '包02.xlsx', '包2.xlsx', '包10.XLSX']);
    assert.deepEqual(files, batch.sourceNames);
    await assert.rejects(importWorkbookFolder(service, scope, directory, AbortSignal.abort()), { status: 'CANCELLED' });
  } finally { await cleanup(); }
});

test('folder import reports a failed workbook by name and never validates a partial draft', async () => {
  const { directory, scope, signal, cleanup } = await fixture();
  try {
    for (const file of ['甲.xlsx', '乙.xlsx']) await writeFile(path.join(directory, file), '');
    for (const failure of [
      { status: 'PARSE_ERROR', message: '格式错误' },
      { errorTotal: 1, issues: [{ severity: 'error', message: '列缺失' }] },
      { definitions: [], total: 0 },
      { total: 2 },
    ]) {
      let validated = false;
      const service = {
        async importPickedProtocol(_: unknown, file: string) {
          return { draftId: 'd', definitions: [row('a')], ...(file.endsWith('乙.xlsx') ? failure : {}) };
        },
        async request(method: string) {
          if (method === 'tm.protocol.importValidate') validated = true;
          return { status: 'FAILED', message: '分页读取失败' };
        },
      } as unknown as TelemetryService;
      await assert.rejects(importWorkbookFolder(service, scope, directory, signal), /乙\.xlsx.*(格式错误|列缺失|没有可导入|分页读取失败)/);
      assert.equal(validated, false);
    }
  } finally { await cleanup(); }
});

test('picker drains each page before the next source replaces the draft and validates once', async () => {
  const { directory, scope, signal, cleanup } = await fixture();
  try {
    const files = ['甲.xlsx', '乙.xml'].map(name => path.join(directory, name));
    for (const file of files) await writeFile(file, '');
    const calls: string[] = [];
    const service = {
      async importPickedProtocol(_: unknown, file: string) {
        const draftId = path.basename(file);
        calls.push(draftId);
        return { draftId, protocol: {}, definitions: [row('a' + draftId)], total: 2 };
      },
      async request(method: string, args: any) {
        calls.push(method + ' ' + args.draftId);
        if (method.endsWith('Page')) return { definitions: [row('b' + args.draftId, 1)] };
        assert.equal(args.protocol.telemetry.length, 4);
        return { status: 'OK', draftId: args.draftId, tableCount: 1 };
      },
    } as unknown as TelemetryService;
    const result = await importProtocolBatch(service, scope, files, signal);
    assert.deepEqual(result.sourceNames, ['甲.xlsx', '乙.xml']);
    assert.equal(result.tableCount, 0);
    assert.deepEqual(calls, ['甲.xlsx', 'tm.protocol.importPage 甲.xlsx', '乙.xml', 'tm.protocol.importPage 乙.xml', 'tm.protocol.importValidate 乙.xml']);
    await assert.rejects(importProtocolBatch(service, scope, [...files, 'bad.json'], signal), /仅支持/);
  } finally { await cleanup(); }
});

test('batch export pins the source, publishes one dated folder atomically and keeps repeat exports separate', async () => {
  const { directory, scope, signal, cleanup } = await fixture();
  const args = { sourceId: 'dir', resourceId: 'protocol', version: 'v1', protocolSourceId: 's', exportEdsByteOffset: -10 };
  let fail = true;
  const service = {
    async request(method: string, request: any) {
      assert.equal(request.saved, true);
      assert.equal(request.protocolSourceId, 's');
      if (method.endsWith('describe')) return { version: 'v1', protocol: { telemetryModel: { packets: [
        { id: '1', name: 'A/B' }, { id: '2', name: 'A:B' }, { id: '3', name: 'NUL' },
      ] } } };
      assert.equal(method, 'tm.protocol.export');
      assert.equal(request.version, 'v1');
      assert.equal(request.overwrite, false);
      assert.equal(request.exportEdsByteOffset, -10);
      if (fail && request.packetId === '2') throw Error('依赖其他包');
      await writeFile(path.join(directory, request.saveTo.relativePath), request.packetId);
      return { status: 'OK' };
    },
  } as unknown as TelemetryService;
  const run = (changes = {}) => exportPacketWorkbooks(service, scope, { ...args, ...changes }, signal);
  try {
    await assert.rejects(run({ version: 'v0' }), /改变/);
    await assert.rejects(run({ relativeDirectory: '..' }), /子目录/);
    await assert.rejects(run(), /依赖/);
    assert.deepEqual(await readdir(directory), []);
    fail = false;
    const result = await run();
    assert.match(result.relativeDirectory, /^\d{8}-\d{6}_[0-9A-F]{8}$/);
    assert.deepEqual(result.files, ['A_B.xlsx', 'A_B-2.xlsx', '_NUL.xlsx'].map(f => result.relativeDirectory + '/' + f));
    assert.equal(await readFile(path.join(directory, result.files[1]), 'utf8'), '2');
    const again = await run({ overwrite: true });
    assert.notEqual(result.relativeDirectory, again.relativeDirectory);
    assert.deepEqual((await readdir(directory)).sort(), [result.relativeDirectory, again.relativeDirectory].sort());
    assert.equal(await readFile(path.join(directory, result.files[1]), 'utf8'), '2');
  } finally { await cleanup(); }
});

test('dialog reuses its saved packet selection without another full read, checks versions and cleans failed exports', async () => {
  const { directory, scope, signal, cleanup } = await fixture();
  const version = 'abcdef89'.repeat(8);
  const packetSelection = [{id:'a', name:'供电'}, {id:'b', name:'热控'}];
  const calls: string[] = [];
  let incomplete = false;
  const service = {
    async request(method: string, request: any) {
      assert.equal(method, 'tm.protocol.export');
      calls.push(request.packetId);
      assert.equal(request.exportByteDelta, 10);
      if (request.version !== version) throw Error('VERSION_CONFLICT');
      if (!incomplete) await writeFile(path.join(directory, request.saveTo.relativePath), request.packetId);
      return {status:'OK'};
    },
  } as unknown as TelemetryService;
  const run = (changes = {}) => exportPacketWorkbooks(service, scope, {
    sourceId:'dir', resourceId:'protocol', version, packetSelection, relativeDirectory:'子目录',
    exportByteDelta:10, ...changes,
  }, signal);
  try {
    const parent = path.join(directory, '子目录');
    await mkdir(parent);
    await assert.rejects(run({version:''}), /版本/);
    await assert.rejects(run({packetSelection:[packetSelection[0],packetSelection[0]]}), /重复/);
    await assert.rejects(run({version:'stale'}), /VERSION_CONFLICT/);
    incomplete = true;
    await assert.rejects(run(), /不完整/);
    assert.deepEqual(await readdir(parent), []);
    incomplete = false;
    calls.length = 0;
    const [one, two] = await Promise.all([run(), run()]);
    assert.deepEqual(calls.sort(), ['a','a','b','b']);
    assert.notEqual(one.relativeDirectory, two.relativeDirectory);
    for (const batch of [one, two]) {
      assert.match(batch.relativeDirectory, /^子目录\/\d{8}-\d{6}_ABCDEF89(?:-2)?$/);
      assert.deepEqual(batch.files, ['供电','热控'].map(name => batch.relativeDirectory + '/' + name + '.xlsx'));
      assert.equal(await readFile(path.join(directory, batch.files[1]), 'utf8'), 'b');
    }
  } finally { await cleanup(); }
});

test('native offline XLSX + XML import, JSON save, per-packet XLSX export and re-import',
  { skip: !process.env.VTSUITE_TEST_RUNTIME }, async () => {
  const { createServices } = await import('../packages/vtsuite-library/src/tools/index.js');
  const { RuntimeManager } = await import('../packages/vtsuite-runtime-host/src/manager.js');
  const { TelemetryService } = await import('../packages/vtsuite-telemetry/src/service.js');
  const { directory, signal, cleanup } = await fixture();
  const library = createServices({ catalogPath: path.join(directory, 'catalog.json') });
  const manager = new RuntimeManager({ executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME!),
    stateDirectory: path.join(directory, 'runtime') });
  const service = new TelemetryService(manager, library);
  try {
    const model = await library.catalog.create({ name: '离线验证' }, signal);
    await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = directory; });
    const source = await library.catalog.register({ modelId: model.id, path: directory, resourceKind: 'tm_protocol' }, signal);
    await service.initialize();
    const scope = await service.access.forModel(model.id, signal);
    const call = (method: string, args: Record<string, unknown>) => service.request('tm.protocol.' + method, args, scope, signal);
    const dest = (relativePath: string) => ({ sourceId: source.id, relativePath });
    const files = ['input-a.xlsx', 'input-b.xml'];
    for (const [i, name] of files.entries()) {
      const protocol = { schemaVersion: '2.0', protocolId: 'id' + i, protocolName: 'source-' + i,
        telemetry: [{ ...row('t' + i, 12), subsystem: '包' + i }] };
      const original = await call('create', { protocol, saveTo: dest('source-' + i + '.json') });
      await call('export', { resourceId: original.resourceId, saveTo: dest(name) });
    }
    const merge = (files: string[]) => importProtocolBatch(service, scope, files.map(n => path.join(directory, n)), signal);
    const draft: Record<string, any> = await merge(files);
    assert.equal(draft.valid, true, JSON.stringify(draft.issues));
    assert.equal(draft.total, 2);
    assert.equal(draft.protocol.telemetryModel.packets.length, 2);
    const saved = await call('importConfirm', { draftId: draft.draftId, confirmWarnings: true, saveTo: dest('combined.json') });
    const exported = await exportPacketWorkbooks(service, scope, { resourceId: saved.resourceId, sourceId: source.id, exportByteDelta: -10 }, signal);
    assert.equal(exported.files.length, 2);
    assert.match(exported.relativeDirectory, /^\d{8}-\d{6}_[0-9A-F]{8}$/);
    assert.equal(exported.relativeDirectory.slice(-8), saved.version.slice(0, 8).toUpperCase());
    const imported: Record<string, any> = await importWorkbookFolder(service, scope, path.join(directory, exported.relativeDirectory), signal);
    assert.equal(imported.sourceName, exported.relativeDirectory);
    assert.equal(imported.protocol.protocolName, exported.relativeDirectory);
    assert.equal(imported.valid, true, JSON.stringify(imported.issues));
    assert.deepEqual(imported.definitions.map((r: any) => r.id), ['t0', 't1']);
    assert.equal(imported.protocol.edsByteOffset, -10);
    assert.deepEqual(imported.definitions.map((r: any) => r.streamPosition), [2, 2]);
    assert.deepEqual(imported.protocol.telemetryModel.packets.map((p: any) => [p.id, p.name]),
      draft.protocol.telemetryModel.packets.map((p: any) => [p.id, p.name]));
  } finally {
    await service.dispose();
    await manager.stop();
    await cleanup();
  }
});
