import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { pendingBin, pendingInput, pendingStep, validatePending } from '../packages/vtsuite-telecommand-ui/src/pending.js';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { boundRoutes, nativeCommunicationSettings, ModelCommunicationSettingsService } from '../packages/vtsuite-library/src/catalog/communication-settings.js';

const signal = () => new AbortController().signal;
const standard = { targetType: 'standard', host: '127.0.0.1', port: 50006, mode: 'simulation', enabled: true, wrapStandard: false, standardPrefixEncoding: 'hex', standardPrefix: 'AA77' };

async function fixture(t: { after(fn: () => Promise<void>): void }, legacyDefaults = true) {
  const parent = await mkdtemp(path.join(tmpdir(), 'vtsuite-migration-communication-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const library = createServices({ catalogPath: path.join(parent, 'catalog.json') }); let sequence = 0;
  library.project.runtime = { createWorkspace: async () => ({ workspaceId: `migration-workspace-${++sequence}` }), sessionWorkspace: async () => undefined };
  async function model(name: string) {
    const root = path.join(parent, name);
    const created = await library.project.initialize({ name, rootPath: root }, signal());
    return { id: created.modelId as string, root };
  }
  const legacy = new Map<string, { interfaces: any[]; realSendingAllowed?: boolean }>();
  const calls: any[] = [];
  const runtime = (modelId: string) => ({
    async invoke(method: string, args: Record<string, unknown>) {
      calls.push({ modelId, method, args });
      const prior = legacy.get(modelId) ?? { persisted: legacyDefaults, interfaces: legacyDefaults ? [
        { targetType:'standard', configuration:{...standard,wrapStandard:true,standardPrefix:'EB65EB65',standardEnvelope:'zlq_eb90'} },
        { targetType:'dynamics', configuration:{targetType:'dynamics',host:'127.0.0.1',mode:'simulation',port:50007,enabled:true,wrapStandard:false} },
      ] : [] };
      if (method === 'tc.interface.list') return { status: 'OK', ...prior };
      if (method === 'tc.interface.review') {
        assert.equal(args.externalStorage, true);
        return { status: 'REVIEW_REQUIRED', bindingMessage: JSON.stringify({ modelId, targetType: args.targetType, configuration: args.configuration, expectedRevision: args.expectedRevision }) };
      }
      if (method === 'tc.interface.update') {
        assert.equal(args.externalStorage, true);
        const rows = prior.interfaces.filter(row => row.targetType !== args.targetType);
        rows.push({ targetType: args.targetType, configuration: args.configuration }); legacy.set(modelId, { ...prior, interfaces: rows });
        return { status: 'OK', configuration: args.configuration };
      }
      assert.fail(`unexpected Native method ${method}`);
    },
    async confirm(method: string, args: Record<string, unknown>) {
      calls.push({ modelId, method, args }); assert.equal(method, 'tc.interface.update');
      return { status: 'OK', configuration: args.configuration };
    },
  });
  const service = new ModelCommunicationSettingsService(library.catalog, modelId => runtime(modelId));
  return { parent, library, legacy, calls, service, model };
}

test('new and rootless models have no implicit destinations, including after a reload', async t => {
  const f=await fixture(t,false), m=await f.model('空白');
  const fresh=await f.service.get(m.id,signal());
  assert.ok(!fresh.migratedFromRuntime);
  const bytes=await readFile(path.join(m.root,'.vtsuite','communications.json'));
  assert.deepEqual(JSON.parse(bytes.toString()),{schemaVersion:3,revision:fresh.settings!.revision,endpoints:[],envelopes:[],pairs:[]});
  const rootless=await f.library.catalog.create({name:'临时'},signal());
  for(const model of [m,rootless]) {
    const settings=(await f.service.get(model.id,signal())).settings!;
    const native=nativeCommunicationSettings(settings);
    assert.deepEqual(native.routes,[]);
    assert.ok(native.standard.deleted && native.dynamics.deleted);
  }
});

test('one VX rule can serve previously mixed BIN metadata', async t => {
  const f=await fixture(t,false), m=await f.model('共用');
  const {importSplitFile}=await import('../packages/vtsuite-library/src/catalog/split-settings.js');
  const current=(await f.service.get(m.id,signal())).settings!;
  const file=await readFile(new URL('../examples/telecommand/closed-loop-interfaces-v3.json',import.meta.url),'utf8');
  const input=importSplitFile(file,current.split!).catalog;
  const settings=(await f.service.changeSplit(m.id,input,current.revision,true,[],signal())).settings!;
  const route=settings.routes!.find(r=>r.interfaceName.startsWith('前置站 VX · ') && !r.controlPrefixHex)!;
  const rules=['standard','dynamics'].flatMap(targetType=>[{node:'VXWORK'},{node:'',hasControl:true}].map(group=>
    ({targetType,payloadSemantics:'command_payload',interfaceId:route.interfaceId,...group})));
  await f.service.saveRouteDefaults(m.id,'',settings.revision,rules,signal());
  assert.deepEqual((await f.service.getRouteDefaults(m.id,signal())).rules,rules);
});

test('v2 old address and named raw route keep IDs through explicit upgrade and accept an additional envelope', async t => {
  const f=await fixture(t,false), m=await f.model('旧绑定');
  const dir=path.join(m.root,'.vtsuite'), file=path.join(dir,'communications.json');
  const oldId=randomUUID(), endpointId=randomUUID(), rawId=randomUUID(), wrappedId=randomUUID();
  const endpoint={host:'127.0.0.1',port:51515,mode:'simulation',enabled:true,targetType:'dynamics',defaultEnvelopeId:rawId};
  const v2={schemaVersion:2,revision:'old',endpoints:[
    {...endpoint,id:'dynamics',name:'旧地址'}, {...endpoint,id:endpointId,name:'备份',port:51516}],
    envelopes:[{id:rawId,name:'直发',wrapStandard:false},{id:wrappedId,name:'注入',wrapStandard:true,standardEnvelope:'zlq_eb90'}],
    pairs:[{endpointId:'dynamics',envelopeId:rawId,interfaceId:'dynamics'},{endpointId,envelopeId:rawId,interfaceId:oldId}]};
  await mkdir(dir,{recursive:true});
  const input=JSON.stringify(v2);
  await writeFile(file,input);
  const before=(await f.service.get(m.id,signal())).settings!;
  assert.equal(before.storageVersion,2);
  assert.equal(await readFile(file,'utf8'),input);
  const ids=boundRoutes(before).routes.map(r=>r.interfaceId);
  assert.ok(ids.includes(oldId) && ids.length===2);
  const after=(await f.service.changeSplit(m.id,before.split!,before.revision,true,[],signal())).settings!;
  const bytes=await readFile(file);
  assert.equal(after.storageVersion,3);
  assert.ok(!bytes.includes('targetType'));
  const native=nativeCommunicationSettings(after);
  assert.equal(native.fileSha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(native.dynamics.port,51515);
  assert.equal(native.routes.length,4);
  for(const id of ids) assert.equal(native.routes.find(r=>r.interfaceId===id)?.wrapStandard,false);
  assert.equal(native.routes.find(r=>r.interfaceId===oldId)?.port,51516);
});

test('legacy interface state migrates once into each model root and drops retired byte caps', async t => {
  const f = await fixture(t), a = await f.model('型号甲'), b = await f.model('型号乙');
  f.legacy.set(a.id, { realSendingAllowed: false, interfaces: [
    { targetType: 'standard', configuration: { ...standard, host: '127.0.0.2', maxDatagramBytes: 1280 } },
    { targetType: 'dynamics', configuration: { ...standard, targetType: 'dynamics', port: 53007, maxDatagramBytes: 1400 } },
  ] });
  f.legacy.set(b.id, { interfaces: [{ targetType: 'standard', configuration: { ...standard, port: 50099 } }] });
  const migratedA = await f.service.get(a.id, signal()), migratedB = await f.service.get(b.id, signal());
  assert.equal(migratedA.status, 'OK'); assert.equal(migratedA.migratedFromRuntime, true); assert.equal('realSendingAllowed' in migratedA, false);
  assert.equal(migratedB.status, 'OK'); assert.equal(migratedB.migratedFromRuntime, true); assert.equal('realSendingAllowed' in migratedB, false);
  assert.equal(migratedA.settings!.standard.host, '127.0.0.2'); assert.equal(migratedA.settings!.standard.port, 50006); assert.equal(migratedA.settings!.dynamics.port, 53007); assert.equal(migratedB.settings!.standard.port, 50099);
  const fileA = path.join(a.root, '.vtsuite', 'communications.json'), fileB = path.join(b.root, '.vtsuite', 'communications.json');
  const storedA = JSON.parse(await readFile(fileA, 'utf8'));
  assert.equal(storedA.modelId, undefined); assert.equal(storedA.allowReal, undefined); assert.equal(storedA.standard.maxDatagramBytes, undefined); assert.equal(storedA.dynamics.maxDatagramBytes, undefined);
  assert.notEqual(JSON.parse(await readFile(fileB, 'utf8')).standard.port, storedA.standard.port);
  assert.equal((await f.service.get(a.id, signal())).migratedFromRuntime, undefined);
});

test('existing model file wins over stale Runtime state; old maxDatagramBytes is ignored and removed at next save', async t => {
  const f = await fixture(t), model = await f.model('已有型号'), dir = path.join(model.root, '.vtsuite'), file = path.join(dir, 'communications.json');
  const existing = { schemaVersion: 1, revision: 'existing-r1', allowReal: true, standard: { ...standard, host: '127.0.0.9', maxDatagramBytes: 1024 }, dynamics: { ...standard, targetType: 'dynamics', port: 50008, maxDatagramBytes: 2048 } };
  await mkdir(dir, { recursive: true }); await writeFile(file, JSON.stringify(existing));
  f.legacy.set(model.id, { interfaces: [{ targetType: 'standard', configuration: { ...standard, host: '127.0.0.7' } }] });
  const loaded = await f.service.get(model.id, signal());
  assert.equal(loaded.settings!.standard.host, '127.0.0.9'); assert.equal('realSendingAllowed' in loaded, false); assert.equal(loaded.migratedFromRuntime, undefined);
  assert.equal(f.calls.filter(call => call.method === 'tc.interface.list').length, 1, 'a model file is read without migrating or overwriting it');
  const saved = await f.service.update(model.id, 'standard', { ...loaded.settings!.standard, host: '127.0.0.8' }, loaded.settings!.revision, undefined, signal());
  assert.equal(saved.status, 'OK');
  const bytes = await readFile(file, 'utf8'); assert.equal(bytes.includes('maxDatagramBytes'), false); assert.equal(bytes.includes('allowReal'), false); assert.equal(JSON.parse(bytes).standard.host, '127.0.0.8');
});

test('revision compare-and-swap permits only one concurrent save and the stale Native binding cannot overwrite', async t => {
  const f = await fixture(t), model = await f.model('CAS型号');
  f.legacy.set(model.id, { interfaces: [{ targetType: 'standard', configuration: standard }] });
  const current = await f.service.get(model.id, signal()), revision = current.settings!.revision;
  const [first, second] = await Promise.all([
    f.service.update(model.id, 'standard', { ...current.settings!.standard, port: 51001 }, revision, undefined, signal()),
    f.service.update(model.id, 'standard', { ...current.settings!.standard, port: 51002 }, revision, undefined, signal()),
  ]);
  assert.deepEqual([first.status, second.status].sort(), ['OK', 'VERSION_CONFLICT']);
  const after = await f.service.get(model.id, signal()); assert.notEqual(after.settings!.standard.port, 50006); assert.notEqual(after.settings!.revision, revision);
  const review = await f.service.review(model.id, 'standard', { ...after.settings!.standard, port: 52000 }, after.settings!.revision, signal());
  assert.equal(review.status, 'REVIEW_REQUIRED'); assert.equal(typeof review.bindingMessage, 'string');
  const realConfig = { ...after.settings!.standard, mode: 'real' as const };
  const denial = await f.service.update(model.id, 'standard', realConfig, after.settings!.revision, 'forged-binding', signal());
  assert.equal(denial.status, 'HUMAN_APPROVAL_REQUIRED'); assert.equal((await f.service.get(model.id, signal())).settings!.standard.port, after.settings!.standard.port);
  const realReview = await f.service.review(model.id, 'standard', realConfig, after.settings!.revision, signal()); assert.equal(realReview.status, 'REVIEW_REQUIRED');
  assert.equal((await f.service.update(model.id, 'standard', realConfig, after.settings!.revision, realReview.bindingMessage, signal())).status, 'OK');
  assert.equal((await f.service.get(model.id, signal())).settings!.standard.mode, 'real');
});

test('copying the model root carries its interface file, while rootless models receive no active defaults', async t => {
  const f = await fixture(t), original = await f.model('源型号');
  f.legacy.set(original.id, { interfaces: [{ targetType: 'standard', configuration: { ...standard, port: 52001 } }] });
  await f.service.get(original.id, signal());
  const copyPath = path.join(f.parent, '复制型号'); await cp(original.root, copyPath, { recursive: true });
  const copied = await f.model('副本型号');
  // Point the newly registered model at the copied root, as the model copy workflow does.
  await f.library.catalog.change(signal(), data => { data.models.find(row => row.id === copied.id)!.rootPath = copyPath; });
  f.legacy.set(copied.id, { interfaces: [{ targetType: 'standard', configuration: { ...standard, port: 52002 } }] });
  const loaded = await f.service.get(copied.id, signal());
  assert.equal(loaded.settings!.standard.port, 52001); assert.equal('realSendingAllowed' in loaded, false);
  const rootless = await f.library.catalog.create({ name: '无根型号' }, signal());
  const defaults = await f.service.get(rootless.id, signal());
  assert.equal(defaults.status, 'OK'); assert.equal(defaults.persisted, false); assert.equal('realSendingAllowed' in defaults, false);
  assert.equal(f.legacy.has(rootless.id), false); assert.equal((await stat(path.join(copyPath, '.vtsuite', 'communications.json'))).isFile(), true);
});

test('failed legacy reads and invalid JSON never initialize or overwrite communication settings', async t => {
  const f = await fixture(t), model = await f.model('失败保留型号');
  const dir = path.join(model.root, '.vtsuite'), file = path.join(dir, 'communications.json');
  const missingLegacy = new ModelCommunicationSettingsService(f.library.catalog, () => undefined);
  await assert.rejects(missingLegacy.get(model.id, signal()), (error: any) => error.status === 'TC_UNAVAILABLE');
  await assert.rejects(stat(dir), { code: 'ENOENT' });
  await mkdir(dir, { recursive: true }); const malformed = '{ definitely not json'; await writeFile(file, malformed);
  await assert.rejects(f.service.get(model.id, signal())); assert.equal(await readFile(file, 'utf8'), malformed);
});

test('standard envelope selection is model-owned, preserves legacy prefixes and is bound to the exact review', async t => {
  const f = await fixture(t), model = await f.model('外层封装');
  f.legacy.set(model.id, { interfaces: [{ targetType: 'standard', configuration: standard }, {targetType:'dynamics',configuration:{...standard,targetType:'dynamics'}}] });
  const initial = (await f.service.get(model.id, signal())).settings!;
  assert.equal(initial.standard.standardEnvelope, undefined);
  const eb65 = { ...initial.standard, wrapStandard: true, standardPrefix: 'AA 77' };
  const saved = await f.service.update(model.id, 'standard', eb65, initial.revision, undefined, signal());
  assert.equal(saved.status, 'OK');
  const revision = saved.settings!.revision;
  await assert.rejects(f.service.check(model.id, 'standard', { ...eb65, standardPrefix: 'A' }, signal()), (e: any) => e.status === 'INVALID_PREFIX');
  const zlq = { ...eb65, standardEnvelope: 'zlq_eb90', mode: 'real', standardPrefix: 'A' };
  const dms = { ...zlq, standardEnvelope: 'dms_eb90' };
  const review = await f.service.review(model.id, 'standard', zlq, revision, signal());
  const mismatch = await f.service.update(model.id, 'standard', dms, revision, review.bindingMessage, signal());
  assert.equal(mismatch.status, 'HUMAN_APPROVAL_REQUIRED');
  assert.equal((await f.service.update(model.id, 'standard', zlq, revision, review.bindingMessage, signal())).status, 'OK');
  const stored = (await f.service.snapshot(model.id, signal()))!;
  assert.equal(stored.standard.standardEnvelope, 'zlq_eb90');
  assert.equal(stored.standard.standardPrefix, 'AA 77');
  assert.equal(stored.dynamics.standardEnvelope, undefined);
  const oldClient = await f.service.update(model.id, 'standard', { ...eb65, port: 50012 }, stored.revision, undefined, signal());
  assert.equal(oldClient.settings!.standard.standardEnvelope, 'zlq_eb90');
  const invalid = { ...eb65, standardEnvelope: 'eb90' };
  await assert.rejects(f.service.check(model.id, 'standard', invalid, signal()), (e: any) => e.status === 'INVALID_ENVELOPE');
  await assert.rejects(f.service.check(model.id, 'dynamics', dms, signal()), (e: any) => e.status === 'INVALID_ENVELOPE');
  const file = path.join(model.root, '.vtsuite', 'communications.json');
  await writeFile(file, JSON.stringify({ ...stored, standard: invalid }));
  await assert.rejects(f.service.snapshot(model.id, signal()), (e: any) => e.status === 'INVALID_ENVELOPE');
});

test('a previously saved standard interface uses ZLQ, dynamics stays raw and port changes preserve both', async t => {
  const f = await fixture(t), model = await f.model('新型号');
  const initial = (await f.service.get(model.id, signal())).settings!;
  assert.equal(initial.standard.wrapStandard, true);
  assert.equal(initial.standard.standardEnvelope, 'zlq_eb90');
  assert.equal(initial.standard.mode, 'simulation');
  assert.equal(initial.dynamics.wrapStandard, false);
  assert.equal(initial.dynamics.standardEnvelope, undefined);
  const changed = await f.service.update(model.id, 'standard', { port: 51234 }, initial.revision, undefined, signal());
  assert.equal(changed.status, 'OK');
  assert.deepEqual(changed.settings!.standard, { ...initial.standard, port: 51234 });
  assert.deepEqual(changed.settings!.dynamics, initial.dynamics);
});

test('existing standard targets retain their previous layout until explicitly migrated and reviewed', async t => {
  const f = await fixture(t), model = await f.model('原接口');
  const existing = { ...standard, mode: 'real', wrapStandard: true, standardPrefix: 'CAFE' };
  f.legacy.set(model.id, { interfaces: [{ targetType: 'standard', configuration: existing }] });
  const initial = (await f.service.get(model.id, signal())).settings!;
  assert.deepEqual(initial.standard, existing);
  const oldReview = await f.service.review(model.id, 'standard', existing, initial.revision, signal());
  const migration = { ...existing, standardEnvelope: 'zlq_eb90' };
  const rejected = await f.service.update(model.id, 'standard', migration, initial.revision, oldReview.bindingMessage, signal());
  assert.equal(rejected.status, 'HUMAN_APPROVAL_REQUIRED');
  assert.deepEqual((await f.service.snapshot(model.id, signal()))!.standard, existing);
  const reviewed = await f.service.review(model.id, 'standard', migration, initial.revision, signal());
  const saved = await f.service.update(model.id, 'standard', migration, initial.revision, reviewed.bindingMessage, signal());
  assert.equal(saved.status, 'OK');
  assert.deepEqual(saved.settings!.standard, migration);
});

test('named interfaces retain the two built-ins, validate the selected family and bind real approval to a specific name', async t => {
  const f = await fixture(t), model = await f.model('接口路由');
  const initial = (await f.service.get(model.id, signal())).settings!;
  const route = { ...initial.standard, interfaceId: randomUUID(), interfaceName: '主控 B', port: 51402,
    standardEnvelope: 'dms_eb90' as const };
  const create = await f.service.update(model.id, 'standard', route, initial.revision, undefined, signal());
  assert.equal(create.status, 'OK');
  const revision = create.settings!.revision;
  assert.deepEqual((await f.service.snapshot(model.id, signal()))!.routes, [route]);
  assert.deepEqual(create.settings!.standard, initial.standard);
  assert.deepEqual(create.settings!.dynamics, initial.dynamics);
  const check = (patch: object) => f.service.check(model.id, 'standard', { ...route, ...patch }, signal());
  await assert.rejects(check({ interfaceId: randomUUID() }), (error: any) => error.status === 'INVALID_INTERFACE');
  await assert.rejects(check({ host: '192.0.2.1' }), (error: any) => error.status === 'SIMULATION_TARGET_REQUIRED');
  await assert.rejects(check({ targetType: 'dynamics' }), (error: any) => error.status === 'INVALID_INTERFACE');
  await assert.rejects(check({ port: 65536 }), (error: any) => error.status === 'INVALID_INTERFACE');
  const real = { ...route, mode: 'real' };
  const review = await f.service.review(model.id, 'standard', real, revision, signal());
  const changed = await f.service.update(model.id, 'standard', { ...real, interfaceName: '主控 A' }, revision, review.bindingMessage, signal());
  assert.equal(changed.status, 'HUMAN_APPROVAL_REQUIRED');
  const extra = { ...initial.dynamics, interfaceId: randomUUID(), interfaceName: '动力学 B', port: 51403 };
  const updated = await f.service.update(model.id, 'dynamics', extra, revision, undefined, signal());
  assert.deepEqual(updated.settings!.routes, [route, extra]);
  await assert.rejects(f.service.removeRoute(model.id, route.interfaceId, revision, signal()), (err: any) => err.status === 'VERSION_CONFLICT');
  await assert.rejects(f.service.removeRoute(model.id, 'missing', updated.settings!.revision, signal()), (err: any) => err.status === 'INVALID_INTERFACE');
  const after = await f.service.removeRoute(model.id, route.interfaceId, updated.settings!.revision, signal());
  assert.deepEqual(after.settings!.routes, [extra]);
  assert.deepEqual(after.settings!.standard, initial.standard);
  assert.deepEqual(after.settings!.dynamics, initial.dynamics);
});

test('pending actions retain a named interface and refuse stale, disabled or missing targets', async () => {
  const bin = { status: 'OK', resourceId:'a', file:{name:'a',size:3}, payloadHash:'sha',
    metadata:{targetType:'standard',payloadSemantics:'command_payload'} };
  const original = pendingBin('m', 'a', bin);
  assert.deepEqual(pendingInput(original), { resourceId:'a', expectedVersion:'sha' });
  const row = { ...original, interfaceId:randomUUID(), interfaceRevision:'v1', interfaceName:'主控 B' };
  assert.deepEqual(pendingInput(row), { resourceId:'a', expectedVersion:'sha', interfaceId:row.interfaceId, interfaceRevision:'v1' });
  assert.equal(pendingStep(row).interface_id, row.interfaceId);
  assert.equal(pendingStep(row).interface_name, row.interfaceName);
  const check = (patch: object) => validatePending(row, 'm', async method =>
    method === 'tc.interface.describe' ? {status:'OK', configuration:{ interfaceId:row.interfaceId, interfaceName:row.interfaceName,
      targetType:'standard', revision:'v1', enabled:true, ...patch }} : bin);
  await check({});
  await check({targetType:'dynamics'});
  for (const patch of [{enabled:false},{interfaceId:undefined},{revision:'v2'}]) {
    await assert.rejects(check(patch), /接口已变化/);
  }
});

test('the communication form derives the legacy mode directly from the target', async () => {
  const { modeForTarget } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  for (const address of ['127.0.0.1', '127.0.1.9', '::1', '0:0:0:0:0:0:0:1'])
    assert.equal(modeForTarget(address), 'simulation');
  for (const address of ['192.0.2.1', '10.0.0.1', '2001:db8::7', '127.0.0.1.example', '127.0.0.999'])
    assert.equal(modeForTarget(address), 'real');
});

test('a deleted default stays disabled after reload until an explicit restore and cannot redirect to a named target', async t => {
  const f = await fixture(t), model = await f.model('默认接口');
  const base = (await f.service.get(model.id, signal())).settings!;
  const custom = { ...base.standard, interfaceId: randomUUID(), interfaceName: '独立线路', port: 54701 };
  const named = (await f.service.update(model.id, 'standard', custom, base.revision, undefined, signal())).settings!;
  const edited = (await f.service.update(model.id, 'standard', { ...base.standard, port: 51421, interfaceName: '旧标准' },
    named.revision, undefined, signal())).settings!;
  assert.equal((await f.service.snapshot(model.id,signal()))!.standard.interfaceName, '旧标准');
  await assert.rejects(f.service.check(model.id, 'dynamics', { ...edited.dynamics, interfaceName: '独立线路' }, signal()),
    (e: any) => e.status === 'INVALID_INTERFACE');
  const first = (await f.service.removeRoute(model.id,'standard',edited.revision,signal())).settings!;
  const both = (await f.service.removeRoute(model.id,'dynamics',first.revision,signal())).settings!;
  const read = (await f.service.get(model.id, signal())).settings!;
  assert.match(read.fileSha256!, /^[0-9a-f]{64}$/);
  assert.deepEqual(read, {...both,fileSha256:read.fileSha256});
  assert.deepEqual(read.routes, [custom]);
  for (const endpoint of [read.standard,read.dynamics]) {
    assert.equal(endpoint.deleted,true);
    assert.equal(endpoint.enabled,false);
  }
  assert.equal(JSON.stringify(read).includes('51421'), false);
  await assert.rejects(f.service.update(model.id, 'standard', base.standard, both.revision, undefined, signal()),
    (e: any) => e.status === 'INVALID_INTERFACE');
  const restored = await f.service.update(model.id,'standard',{...base.standard, restoreDefault:true},both.revision,undefined,signal());
  assert.deepEqual(restored.settings!.standard,base.standard);
  assert.equal(restored.settings!.dynamics.deleted,true);
});

test('single save preserves the endpoint state and node without a profile switch', async t => {
  const { newInterface, saveInterface } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  const f = await fixture(t), model = await f.model('自定义接口');
  let settings = (await f.service.get(model.id, signal())).settings!;
  const testNodes = ['VXWORKBB','VXWORK','VXWORKB','VXWORKC'] as const;
  for (const node of testNodes) {
    const draft = newInterface(randomUUID());
    assert.equal(draft.enabled, true);
    assert.equal(draft.port, 0);
    assert.equal(draft.host, '');
    assert.equal(draft.interfaceName, '');
    assert.equal(draft.controlNode, undefined);
    const input = { ...draft, interfaceName:'测试 '+node, host:'192.0.2.1', port:54500, enabled:node!=='VXWORKB',
      controlNode:node, standardEnvelope:'sunwise_control' as const, wrapStandard:true };
    const calls:string[] = [];
    const saved = await saveInterface(async (operation,args) => {
      calls.push(operation);
      assert.equal(args.modelId,model.id);
      assert.equal(args.expectedRevision,settings.revision);
      assert.equal(args.targetType,'standard');
      assert.deepEqual(args.configuration,{...input,mode:'real'});
      if (operation === 'communication.review') {
        const reviewed = await f.service.review(model.id,'standard',args.configuration,settings.revision,signal());
        assert.equal(reviewed.status,'REVIEW_REQUIRED');
        assert.equal(reviewed.configuration?.controlNode,node);
        const wrong = { ...input, mode:'real', controlNode:node === 'VXWORK' ? 'VXWORKC' : 'VXWORK' };
        const stale = await f.service.update(model.id,'standard',wrong,settings.revision,reviewed.bindingMessage,signal());
        assert.equal(stale.status,'HUMAN_APPROVAL_REQUIRED');
        return reviewed;
      }
      return f.service.update(model.id,'standard',args.configuration,settings.revision,args.bindingMessage,signal());
    }, model.id, input, settings.revision, false);
    assert.deepEqual(calls,['communication.review','communication.update']);
    assert.equal(saved.status,'OK');
    assert.equal('realSendingAllowed' in saved, false);
    settings = (await f.service.get(model.id,signal())).settings!;
    assert.equal(settings.routes!.at(-1)!.enabled,input.enabled);
  }
  const snapshot = await f.service.snapshot(model.id,signal());
  assert.deepEqual(snapshot!.routes!.map(r=>r.controlNode),testNodes);
  for (const update of [{controlNode:'unknown'},{wrapStandard:false},{completeDatagramOnly:true}])
    await assert.rejects(f.service.check(model.id,'standard',{...settings.routes![0],...update},signal()),
      (e:any)=>e.status==='INVALID_ENVELOPE');
});

test('legacy complete-only routes accept an explicit VX node and envelope selection', async t => {
  const f = await fixture(t), model = await f.model('旧版');
  const base = (await f.service.get(model.id,signal())).settings!;
  const old = {...standard, interfaceId:randomUUID(), interfaceName:'原前置站',completeDatagramOnly:true};
  const prev = (await f.service.update(model.id,'standard',old,base.revision,undefined,signal())).settings!;
  assert.equal(prev.routes![0].completeDatagramOnly,true);
  const {completeDatagramOnly: _, ...fields} = old;
  const changed = {...fields,standardEnvelope:'sunwise_control',wrapStandard:true};
  await assert.rejects(f.service.check(model.id,'standard',changed,signal()),(e:any)=>e.status==='INVALID_ENVELOPE');
  const next = (await f.service.update(model.id,'standard',{...changed,controlNode:'VXWORK'},prev.revision,undefined,signal())).settings!;
  assert.equal(next.routes![0].completeDatagramOnly,undefined);
  assert.equal(next.routes![0].controlNode,'VXWORK');
  assert.equal(next.routes![0].interfaceId,old.interfaceId);
});

test('manual framing keeps unindexed BIN defaults on the selected VX interface only', async t => {
  const f = await fixture(t), model = await f.model('手动封装');
  const base = (await f.service.get(model.id,signal())).settings!;
  const route = {...standard, interfaceId:randomUUID(), interfaceName:'通道 A', completeDatagramOnly:true};
  const prev = (await f.service.update(model.id,'standard',route,base.revision,undefined,signal())).settings!;
  const {completeDatagramOnly: _, ...fields} = route;
  const raw = {...fields,standardEnvelope:'eb65'};
  const direct = (await f.service.update(model.id,'standard',raw,prev.revision,undefined,signal())).settings!;
  assert.equal(direct.routes![0].completeDatagramOnly,undefined);
  const controlDefaults = { function_id:0, interface_id:65535, unit_id:255, split_994:false };
  const vx = {...fields,standardEnvelope:'sunwise_control',controlNode:'VXWORK',wrapStandard:true};
  for (const invalid of [{function_id:null},{interface_id:65536},{unit_id:-1},{unit_id:1.5},{split_994:1}])
    await assert.rejects(f.service.check(model.id,'standard',{...vx,controlDefaults:{...controlDefaults,...invalid}},signal()),
      (e:any)=>e.status==='INVALID_ENVELOPE');
  const withDefaults = (await f.service.update(model.id,'standard',{...vx,controlDefaults},direct.revision,undefined,signal())).settings!;
  assert.deepEqual((await f.service.snapshot(model.id,signal()))?.routes![0].controlDefaults,controlDefaults);
  const cleared = (await f.service.update(model.id,'standard',vx,withDefaults.revision,undefined,signal())).settings!;
  assert.equal(cleared.routes![0].controlDefaults,undefined);
  const normal = (await f.service.update(model.id,'standard',raw,cleared.revision,undefined,signal())).settings!;
  assert.equal(normal.routes![0].controlNode,undefined);
  assert.equal(normal.routes![0].wrapStandard,false);
});

test('a failed settings validation cannot submit the configuration or change the active revision', async () => {
  const { newInterface, saveInterface } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  const input = {...newInterface(randomUUID()), interfaceName:'通道', host:'192.0.2.3', port:31000};
  for (const result of [{status:'VERSION_CONFLICT'}, {status:'REVIEW_REQUIRED',bindingMessage:''}]) {
    const calls:string[] = [];
    await assert.rejects(saveInterface(async operation => {
      calls.push(operation);
      return result;
    },'m',input,'r1',false));
    assert.deepEqual(calls,['communication.review']);
  }
});

test('control endpoint import is additive, idempotent on re-selection, and publishes one revision or none', async t => {
  const { planControlImport, importControlRoutes } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  const f = await fixture(t), model = await f.model('换机导入');
  const initial = (await f.service.get(model.id, signal())).settings!;
  const nodes = ['VXWORK','VXWORKBB','VXWORKB','VXWORKC'];
  const text = '\uFEFF' + JSON.stringify({
    legacy_main_control_endpoints: Object.fromEntries(nodes.map((node, i) => [node, {
      name: '标准接口', host: '192.0.2.' + (i + 1), port: 45000, enabled: false, interfaceId: 'ignore',
    }])), realSendingAllowed: true,
  });
  for (const bad of ['{}','{','[]',text.replace('VXWORK','OTHER'),text.replace('45000','70000')])
    assert.throws(() => planControlImport(bad, initial));
  const plan = planControlImport(text, initial);
  assert.equal(plan.length, 4);
  assert.ok(plan.every(entry => entry.route.controlSplit994 === true));
  assert.equal(planControlImport(text.replace('"port":45000', '"port":45000,"split_994":false'), initial)[0].route.controlSplit994, false);
  assert.throws(() => planControlImport(text.replace('"port":45000', '"port":45000,"split_994":1'), initial));
  assert.equal(new Set(plan.map(r => r.route.interfaceName)).size, 4);
  const result = await importControlRoutes(async (operation, args) => {
    assert.equal(args.expectedRevision, initial.revision);
    if (operation === 'communication.review')
      return f.service.review(model.id,'standard',args.configuration,initial.revision,signal());
    assert.equal(operation, 'communication.importControlRoutes');
    const changed = structuredClone(args.entries) as any[];
    changed[3].configuration.port++;
    const rejected = await f.service.importControlRoutes(model.id,changed,initial.revision,signal());
    assert.equal(rejected.status, 'HUMAN_APPROVAL_REQUIRED');
    assert.deepEqual(await f.service.snapshot(model.id,signal()), initial);
    const saved = await f.service.importControlRoutes(model.id,args.entries,initial.revision,signal());
    const stale = await f.service.importControlRoutes(model.id,args.entries,initial.revision,signal());
    assert.equal(stale.status,'VERSION_CONFLICT');
    await assert.rejects(f.service.importControlRoutes(model.id,args.entries,saved.settings!.revision,signal()),
      (e: any) => e.status === 'INVALID_INTERFACE');
    return saved;
  },model.id,plan,initial.revision);
  const after = (await f.service.snapshot(model.id,signal()))!;
  assert.equal(result.status,'OK');
  assert.equal('realSendingAllowed' in result, false);
  assert.notEqual(after.revision,initial.revision);
  assert.deepEqual(after.standard,initial.standard);
  assert.deepEqual(after.dynamics,initial.dynamics);
  assert.deepEqual(after.routes?.map(r => r.controlNode), nodes);
  assert.ok(after.routes?.every(r => r.enabled && r.mode === 'real' && r.standardEnvelope === 'sunwise_control'));
  assert.ok(planControlImport(text, after).every(r => !r.selected && r.status === '已存在'));
  assert.equal(planControlImport(text.replace('45000','46000'),after)[0].status,'地址冲突');
  const draft = structuredClone(after);
  draft.routes![1].enabled = false;
  assert.equal(planControlImport(text,draft)[1].status,'已停用');
  assert.equal(after.routes![1].enabled, true);
});

test('VX splitting belongs to the route independently of the three command defaults', async t => {
  const f = await fixture(t), model = await f.model('主控分帧');
  const base = (await f.service.get(model.id,signal())).settings!;
  const vx = { ...standard, interfaceId: randomUUID(), interfaceName: 'VX',
    standardEnvelope: 'sunwise_control', controlNode: 'VXWORK', wrapStandard: true };
  const defaults = { function_id: 15, interface_id: 0, unit_id: 255 };
  const update = async (raw: unknown, revision: string) =>
    (await f.service.update(model.id,'standard',raw,revision,undefined,signal())).settings!;
  const legacy = await update(vx, base.revision);
  assert.equal(legacy.routes![0].controlSplit994, undefined);
  for (const invalid of [0, 1, null, 'true'])
    await assert.rejects(f.service.check(model.id,'standard',{ ...vx, controlSplit994: invalid },signal()),
      (e:any) => e.status === 'INVALID_ENVELOPE');
  const split = await update({ ...vx, controlSplit994: true }, legacy.revision);
  assert.equal(split.routes![0].controlSplit994, true);
  assert.equal(split.routes![0].controlDefaults, undefined);
  const single = await update({ ...vx, controlSplit994: false, controlDefaults: defaults }, split.revision);
  assert.deepEqual((await f.service.snapshot(model.id, signal()))?.routes![0].controlDefaults, defaults);
  assert.equal(single.routes![0].controlSplit994, false);
  const raw = { ...standard, interfaceId: vx.interfaceId, interfaceName: 'VX', standardEnvelope: 'eb65' };
  await assert.rejects(f.service.check(model.id,'standard',{ ...raw, controlSplit994: false },signal()),
    (e:any) => e.status === 'INVALID_ENVELOPE');
  const direct = await update(raw, single.revision);
  assert.equal(direct.routes![0].controlSplit994, undefined);
  assert.equal(direct.routes![0].controlDefaults, undefined);
});

test('generic VX closed-loop preset preserves the endpoint, normalizes payload framing, and can be cleared', async t => {
  const { controlPreset, newInterface, saveInterface } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  const f = await fixture(t), model = await f.model('主控封装');
  const base = (await f.service.get(model.id, signal())).settings!;
  const source = { ...newInterface(randomUUID()), host: '127.0.0.3', port: 51234, interfaceName: '测试通道', enabled: false };
  const preset = controlPreset(source, 'closedLoop');
  assert.deepEqual(controlPreset(preset, 'bCommand'), { ...preset, controlPrefixHex: '001101' });
  assert.deepEqual(controlPreset(preset, 'dustMotor'), { ...preset, controlPrefixHex: '000301' });
  assert.deepEqual(preset, { ...source, wrapStandard: true, standardEnvelope: 'sunwise_control',
    controlNode: 'VXWORKBB', controlSplit994: false, controlPrefixHex: '001104',
    controlDefaults: { function_id: 5459, interface_id: 32, unit_id: 0 } });
  const call = async (method: string, args: Record<string, unknown>) => {
    assert.equal(method, 'communication.update');
    return f.service.update(model.id, 'standard', args.configuration, String(args.expectedRevision), undefined, signal());
  };
  const initial = await saveInterface(call, model.id, { ...preset, controlPrefixHex: '00 11:04', controlSuffixHex: 'aa-bB' }, base.revision, false);
  assert.equal(initial.status, 'OK');
  const after = (await f.service.snapshot(model.id, signal()))!;
  const saved = after.routes![0];
  assert.equal(saved.controlPrefixHex, '001104');
  assert.equal(saved.controlSuffixHex, 'AABB');
  for (const key of ['controlPrefixHex', 'controlSuffixHex']) {
    for (const invalid of ['f', 'FF:0X', null, 1, 'AA'.repeat(257)]) {
      await assert.rejects(f.service.check(model.id, 'standard', { ...saved, [key]: invalid }, signal()),
        (e: any) => e.status === 'INVALID_ENVELOPE');
    }
    for (const standardEnvelope of ['eb65', 'dms_eb90', 'zlq_eb90']) {
      await assert.rejects(f.service.check(model.id, 'standard', { ...source, standardEnvelope, wrapStandard: true, [key]: '01' }, signal()),
        (e: any) => e.status === 'INVALID_ENVELOPE');
    }
  }
  const next = await f.service.update(model.id, 'standard', { ...saved, controlPrefixHex: 'aB '.repeat(256), controlSuffixHex: ' ' },
    after.revision, undefined, signal());
  const changed = next.settings!.routes![0];
  assert.equal(changed.controlPrefixHex, 'AB'.repeat(256));
  assert.equal('controlSuffixHex' in changed, false);
  const custom = controlPreset(changed, 'custom');
  assert.equal(custom.host, source.host);
  assert.equal(custom.port, source.port);
  await saveInterface(call, model.id, custom, next.settings!.revision, false);
  const reset = (await f.service.snapshot(model.id, signal()))!.routes![0];
  assert.equal('controlPrefixHex' in reset || 'controlSuffixHex' in reset || 'controlDefaults' in reset, false);
  assert.equal(reset.controlNode, 'VXWORKBB');
});

test('closed-loop interface file imports separate layouts per terminal and cannot replace existing profiles', async t => {
  const { planControlImport, importControlRoutes } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  const f = await fixture(t), model = await f.model('闭环注入');
  const base = (await f.service.get(model.id, signal())).settings!;
  const file = await readFile(new URL('../examples/telecommand/closed-loop-interfaces.json', import.meta.url), 'utf8');
  const plan = planControlImport(file, base);
  assert.equal(plan.length, 7);
  assert.ok(plan.every(row => row.selected && row.route.enabled && row.route.mode === 'simulation'));
  const specialized = plan.filter(row => row.route.controlPrefixHex);
  assert.deepEqual(specialized.map(r => r.route.controlPrefixHex).sort(), ['000301', '001101', '001104']);
  for (const { route } of specialized) {
    assert.equal(route.controlNode, 'VXWORKBB');
    assert.equal(route.controlSplit994, false);
    assert.deepEqual(route.controlDefaults, { function_id: 5459, interface_id: 32, unit_id: 0 });
  }
  const result = await importControlRoutes(async (method, args) => {
    assert.equal(method, 'communication.importControlRoutes');
    return f.service.importControlRoutes(model.id, args.entries, base.revision, signal());
  }, model.id, plan, base.revision);
  assert.equal(result.status, 'OK');
  const after = (await f.service.snapshot(model.id, signal()))!;
  assert.equal(after.routes!.filter(r => r.controlNode === 'VXWORKBB').length, 4);
  assert.equal(after.routes!.filter(r => r.controlSplit994 === undefined && !r.controlDefaults && !r.controlPrefixHex).length, 4);
  assert.ok(planControlImport(file, after).every(row => !row.selected && row.status === '已存在'));
  const profile = JSON.parse(file).controlRoutes.find((p: any) => p.controlPrefixHex === '001104');
  const read = (...controlRoutes: unknown[]) => planControlImport(JSON.stringify({ schemaVersion: 1, controlRoutes }), after)[0];
  assert.equal(read({ ...profile, port: 30101 }).status, '地址冲突');
  assert.equal(read({ ...profile, controlPrefixHex: 'FFFF' }).status, '名称冲突');
  assert.equal(read({ ...profile, interfaceName: '另一个名称', controlPrefixHex: '00 11 04' }).status, '已存在');
  assert.equal(read({ ...profile, interfaceName: '自定义', enabled: false, controlSuffixHex: 'ff' }).route.enabled, false);
  assert.throws(() => read(profile, { ...profile, interfaceName: '相同规则' }));
  for (const patch of [{ mode: 'real' }, { host: '192.0.2.1' }, { controlPrefixHex: 'A' }, { controlSuffixHex: 'XXXX' },
    { interfaceId: randomUUID() }, { enabled: 1 }, { controlDefaults: { ...profile.controlDefaults, unit_id: 256 } }])
    assert.throws(() => read({ ...profile, ...patch }));
});

test('real VX import keeps disabled routes disabled and binds each prefix to its own review', async t => {
  const { planControlImport, importControlRoutes } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  const f = await fixture(t), model = await f.model('停用通道');
  const base = (await f.service.get(model.id, signal())).settings!;
  const controlRoutes = ['001104', '001101'].map(controlPrefixHex => ({
    interfaceName: '测试 ' + controlPrefixHex, controlNode: 'VXWORKBB', mode: 'real', enabled: false,
    host: '192.0.2.7', port: 31000, controlPrefixHex, controlSplit994: false,
    controlDefaults: { function_id: 5459, interface_id: 32, unit_id: 0 },
  }));
  const file = JSON.stringify({ schemaVersion: 1, controlRoutes });
  const plan = planControlImport(file, base);
  const result = await importControlRoutes(async (method, args) => {
    if (method === 'communication.review') return f.service.review(model.id, 'standard', args.configuration, base.revision, signal());
    assert.equal(method, 'communication.importControlRoutes');
    const changed = structuredClone(args.entries) as any[];
    changed[0].configuration.controlPrefixHex = '000301';
    const rejected = await f.service.importControlRoutes(model.id, changed, base.revision, signal());
    assert.equal(rejected.status, 'HUMAN_APPROVAL_REQUIRED');
    assert.deepEqual(await f.service.snapshot(model.id, signal()), base);
    return f.service.importControlRoutes(model.id, args.entries, base.revision, signal());
  }, model.id, plan, base.revision);
  assert.equal(result.status, 'OK');
  const after = (await f.service.snapshot(model.id, signal()))!;
  assert.equal(after.routes!.length, 2);
  assert.ok(after.routes!.every(r => r.mode === 'real' && r.enabled === false));
  assert.ok(planControlImport(file, after).every(row => row.status === '已停用' && !row.selected));
});

test('split settings share addresses and profiles, preserve old binding IDs, and persist only normalized data', async t => {
  const { splitSettings, importSplitFile, pairLabels } = await import('../packages/vtsuite-library/src/catalog/split-settings.js');
  const { planControlImport } = await import('../packages/vtsuite-library-ui/src/communication-settings.js');
  const { batchAssignment, pairOf } = await import('../packages/vtsuite-telecommand-ui/src/route-pairs.js');
  const f = await fixture(t), model = await f.model('分离配置');
  const base = (await f.service.get(model.id, signal())).settings!;
  const oldFile = await readFile(new URL('../examples/telecommand/closed-loop-interfaces.json', import.meta.url),'utf8');
  const newFile = await readFile(new URL('../examples/telecommand/closed-loop-interfaces-v2.json', import.meta.url),'utf8');
  const entries = planControlImport(oldFile, base).map(row => ({targetType:'standard',configuration:row.route}));
  const prior = (await f.service.importControlRoutes(model.id,entries,base.revision,signal())).settings!;
  const draft = splitSettings(prior);
  assert.equal(draft.endpoints.length,6);
  assert.equal(draft.envelopes.length,6);
  assert.deepEqual(importSplitFile(newFile,draft).catalog,draft);
  const saved = await f.service.changeSplit(model.id,draft,prior.revision,true,[],signal());
  assert.equal(saved.status,'OK');
  const persisted = JSON.parse(await readFile(path.join(model.root,'.vtsuite','communications.json'),'utf8'));
  assert.equal(persisted.schemaVersion,3);
  assert.equal(persisted.routes,undefined);
  assert.ok(persisted.endpoints.every((e:any)=> !('controlNode' in e) && !('defaultEnvelopeId' in e)));
  assert.ok(persisted.endpoints.every((e:any)=> !('controlPrefixHex' in e)));
  assert.ok(persisted.envelopes.every((p:any)=> !('host' in p)));
  const after = (await f.service.snapshot(model.id,signal()))!;
  for (const old of prior.routes!) {
    const current = after.routes!.find(r=>r.interfaceId===old.interfaceId)!;
    assert.equal(current.controlNode,undefined);
    assert.equal(current.host,old.host);
    assert.equal(current.controlPrefixHex,old.controlPrefixHex);
    assert.deepEqual(current.controlDefaults,old.controlDefaults);
    assert.equal(current.controlSplit994,old.controlSplit994);
  }
  const labels = pairLabels(after.split!,after.pairs!);
  const routes = after.routes!.map(r => ({...r, ...labels.get(r.interfaceId), revision:after.revision}));
  const first = routes.find(r=>r.endpointName==='系统管理单元' && r.controlPrefixHex==='001101')!;
  const other = routes.find(r=>r.endpointName==='前置站 VX' && r.controlPrefixHex==='001104')!;
  const move = batchAssignment(routes,{ endpoint:pairOf(other).endpoint, envelope:'' })!;
  const newId = move.routeMap!.find(pair=>pair.from===first.interfaceId)!.to;
  assert.equal(labels.get(newId)!.envelopeId,first.envelopeId);
  const changed = splitSettings(after);
  changed.endpoints.find(e=>e.id===first.endpointId)!.port=55500;
  changed.envelopes.find(p=>p.id===first.envelopeId)!.controlPrefixHex='ABCD';
  const write = await f.service.changeSplit(model.id,changed,after.revision,true,[],signal());
  assert.equal(write.status,'OK');
  for (const r of write.settings!.routes!) {
    const old = routes.find(prev=>prev.interfaceId===r.interfaceId)!;
    assert.equal(r.port,old.endpointId===first.endpointId ? 55500 : old.port);
    assert.equal(r.controlPrefixHex,old.envelopeId===first.envelopeId ? 'ABCD' : old.controlPrefixHex);
  }
  await assert.rejects(f.service.changeSplit(model.id,draft,after.revision,true,[],signal()),/已变化/);
  const detached = splitSettings(write.settings!);
  detached.envelopes = detached.envelopes.filter(p=>p.id!==first.envelopeId);
  const last = await f.service.changeSplit(model.id,detached,write.settings!.revision,true,[],signal());
  assert.ok(!last.settings!.routes!.some(r=>r.interfaceId===first.interfaceId));
});

test('split save checks real approvals per changed binding, keeps disabled endpoints and rejects invalid references',async t=>{
  const {splitSettings,importSplitFile}=await import('../packages/vtsuite-library/src/catalog/split-settings.js');
  const f=await fixture(t,false), model=await f.model('真实模式停用');
  const current=(await f.service.get(model.id,signal())).settings!;
  const json=JSON.parse(await readFile(new URL('../examples/telecommand/closed-loop-interfaces-v3.json',import.meta.url),'utf8'));
  for (const [i,e] of json.endpoints.entries()) Object.assign(e,{host:'192.0.2.'+(i+1),mode:'real',enabled:false});
  const next=importSplitFile(JSON.stringify(json),splitSettings(current)).catalog;
  const request=(save:boolean, approvals:unknown)=>f.service.changeSplit(model.id,next,current.revision,save,approvals,signal());
  const review=await request(false,[]);
  assert.equal((review.approvals as string[]).length,16);
  assert.equal(next.endpoints.length,4);
  assert.equal(next.envelopes.length,4);
  assert.ok(next.endpoints.every(e => !('targetType' in e)));
  const e=next.endpoints[0];
  const port=e.port;
  e.port=12345;
  await assert.rejects(request(true,review.approvals),/真实接口配置已变化/);
  e.port=port;
  const id=e.defaultEnvelopeId;
  e.defaultEnvelopeId='missing';
  await assert.rejects(request(true,review.approvals),/默认封装/);
  e.defaultEnvelopeId=id;
  assert.equal((await f.service.snapshot(model.id,signal()))!.revision,current.revision);
  const final=await request(true,review.approvals);
  assert.equal(final.status,'OK');
  assert.ok(final.settings!.routes!.every(r=>!r.enabled && !r.controlNode));
  assert.deepEqual(importSplitFile(JSON.stringify(json),final.settings!.split!).catalog,final.settings!.split);
});

test('legacy VX and ZLQ share one address while preserving both command IDs', async () => {
  const { parseSaved } = await import('../packages/vtsuite-library/src/catalog/communication-settings.js');
  const { splitSettings } = await import('../packages/vtsuite-library/src/catalog/split-settings.js');
  const { splitFile } = await import('../packages/vtsuite-library/src/catalog/split-runtime.js');
  const { routeChoices, resolvePair, envelopeLabel } = await import('../packages/vtsuite-telecommand-ui/src/route-pairs.js');
  const zlq = { ...standard, wrapStandard: true, interfaceId: randomUUID(), interfaceName: '前置站 VX', standardEnvelope: 'zlq_eb90' };
  const main = { ...zlq, interfaceId: randomUUID(), interfaceName: '前置站 VX 2', standardEnvelope: 'sunwise_control', controlNode: 'VXWORK' };
  const load = (routes: object[]) => parseSaved(Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'v1',
    standard: {targetType:'standard',enabled:false,deleted:true}, dynamics: {targetType:'dynamics',enabled:false,deleted:true}, routes })));
  for (const order of [[zlq, main], [main, zlq]]) {
    const old = load(order);
    const original = structuredClone(old);
    const catalog = splitSettings(old);
    assert.deepEqual(catalog.endpoints.map(e => e.name), [zlq.interfaceName]);
    const saved = parseSaved(Buffer.from(JSON.stringify(splitFile(catalog, old))));
    for (const settings of [old, saved]) {
      const { routes, labels } = boundRoutes(settings);
      const options = routes.map(r => ({ ...r, ...labels.get(r.interfaceId), revision: settings.revision }));
      assert.equal(routeChoices(options, 'endpoint').length, 1);
      assert.equal(routeChoices(options, 'envelope').length, 2);
      for (const input of order) {
        const endpoint = catalog.endpoints[0].id;
        assert.equal(labels.get(input.interfaceId)?.endpointName, zlq.interfaceName);
        const envelope = labels.get(input.interfaceId)!.envelopeId;
        const actual = resolvePair(options, { endpoint, envelope })!;
        assert.equal(actual.interfaceId, input.interfaceId);
        assert.equal(actual.standardEnvelope, input.standardEnvelope);
        assert.equal(actual.controlNode, settings === old && input === main ? 'VXWORK' : undefined);
        assert.ok(!('isEndpointDefault' in actual));
        assert.equal(envelopeLabel(actual), input === main ? '主控封装（不补前后缀）' : '闭环注入（旧 ZLQ，补 00 11 04）');
      }
    }
    assert.deepEqual(old, original);
  }
  for (const different of [{port: 50007}, {host:'127.0.0.2'}, {mode:'real'}, {enabled:false}]) {
    assert.equal(splitSettings(load([zlq, { ...main, ...different }])).endpoints.length, 2);
  }
  const other = { ...main, interfaceName: '前置站 VX 3', interfaceId: randomUUID() };
  assert.equal(splitSettings(load([zlq, main, other])).endpoints.length, 1);
});

test('v3 combines old transport copies without dropping duplicate IDs or reintroducing defaults on re-save', async () => {
  const { parseSaved } = await import('../packages/vtsuite-library/src/catalog/communication-settings.js');
  const { splitSettings, importSplitFile } = await import('../packages/vtsuite-library/src/catalog/split-settings.js');
  const { splitFile } = await import('../packages/vtsuite-library/src/catalog/split-runtime.js');
  const { pickerBindings } = await import('../packages/vtsuite-telecommand-ui/src/route-pairs.js');
  const raw = {id:randomUUID(), name:'直接', wrapStandard:false};
  const main = {id:randomUUID(), name:'主控', wrapStandard:true, standardEnvelope:'sunwise_control'};
  const a = {id:randomUUID(), name:'工位', host:'192.0.2.1', port:50001, mode:'real', enabled:true, defaultEnvelopeId:raw.id};
  const b = {...a,id:randomUUID(), name:'工位 2', controlNode:'VXWORK', defaultEnvelopeId:main.id};
  const c = {...a,id:randomUUID(), name:'工位 B', port:50002};
  const original = {schemaVersion:3, revision:'r1', endpoints:[a,b,c],
    envelopes:[raw,{...main,endpointIds:[b.id]}],
    pairs:[a,b,c].map(e=>({endpointId:e.id,envelopeId:raw.id,interfaceId:randomUUID()}))
      .concat({endpointId:b.id,envelopeId:main.id,interfaceId:randomUUID()})};
  const parse = (obj:unknown) => parseSaved(Buffer.from(JSON.stringify(obj)));
  const prior = parse(original);
  const catalog = splitSettings(prior);
  assert.equal(catalog.endpoints.length,2);
  assert.deepEqual(catalog.envelopes,[raw,main]);
  const file = splitFile(catalog,prior);
  assert.equal(file.pairs.length,4);
  assert.deepEqual(file.pairs[0].aliasIds,[original.pairs[1].interfaceId]);
  assert.equal(file.pairs[1].interfaceId,original.pairs[3].interfaceId);
  assert.doesNotMatch(JSON.stringify(file), /controlNode|endpointIds|defaultEnvelopeId|工位 2/);
  const after = parse(file);
  assert.deepEqual(splitFile(splitSettings(after),after),file);
  assert.deepEqual(importSplitFile(JSON.stringify(original),catalog).catalog,catalog);
  const {routes,labels} = boundRoutes(after);
  const visible = routes.map(r=>({...r,...labels.get(r.interfaceId),revision:after.revision}));
  assert.equal(pickerBindings(visible).length,4);
  for(const row of prior.routes!) {
    const current = visible.find(r=>r.interfaceId===row.interfaceId)!;
    assert.equal(current.host,row.host);
    assert.equal(current.port,row.port);
    assert.equal(current.standardEnvelope,row.standardEnvelope);
    assert.equal(current.wrapStandard,row.wrapStandard);
    assert.ok(pickerBindings(visible,current).some(r=>r.interfaceId===row.interfaceId));
  }
  const bad = structuredClone(file);
  bad.pairs[0].aliasIds = [bad.pairs[1].interfaceId];
  assert.throws(()=>parse(bad),/重复/);
  const noRaw = parse(splitFile({...catalog,envelopes:[catalog.envelopes[1]]},after));
  assert.ok(!noRaw.routes!.some(r=>r.interfaceId===original.pairs[1].interfaceId));
});

test('standalone addresses validate without any envelope, standalone profiles need no destination',async t=>{
  const f=await fixture(t,false), model=await f.model('独立保存');
  const settings=(await f.service.get(model.id,signal())).settings!;
  const e = {id:randomUUID(),host:'127.0.0.1',port:50000,mode:'simulation',enabled:true,name:'回环'};
  const save=(endpoints:object[],envelopes:object[],revision=settings.revision)=>
    f.service.changeSplit(model.id,{endpoints,envelopes},revision,true,[],signal());
  await assert.rejects(save([{...e,host:'invalid'}],[]),/IP/);
  await assert.rejects(save([{...e,host:'192.0.2.9'}],[]),/回环/);
  await assert.rejects(save([e,{...e,name:'重复',id:randomUUID()}],[]),/重复/);
  const first=(await save([e],[])).settings!;
  assert.deepEqual(first.split,{endpoints:[e],envelopes:[]});
  assert.deepEqual(first.pairs,[]);
  const profile={id:randomUUID(),name:'直发',wrapStandard:false};
  const second=(await save([], [profile],first.revision)).settings!;
  assert.deepEqual(second.split,{endpoints:[],envelopes:[profile]});
  assert.deepEqual(second.pairs,[]);
});
