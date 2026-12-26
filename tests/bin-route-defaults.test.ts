import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ModelCommunicationSettingsService } from '../packages/vtsuite-library/src/catalog/communication-settings.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';

const signal = new AbortController().signal;
const standard = { targetType: 'standard', mode: 'simulation', enabled: true, host: '127.0.0.1', port: 50006,
  standardPrefix: 'EB65EB65', standardPrefixEncoding: 'hex', wrapStandard: false };
const dynamics = { targetType: 'dynamics', mode: 'simulation', enabled: true, host: '127.0.0.1', port: 50007, wrapStandard: false };
const control = { ...standard, interfaceName: '自定义', interfaceId: randomUUID(), controlNode: 'VXWORK', wrapStandard: true, standardEnvelope: 'sunwise_control' };
const complete = { ...standard, interfaceName: '完整报文', interfaceId: randomUUID(), completeDatagramOnly: true };
const rule = { targetType: 'standard', payloadSemantics: 'command_payload', node: 'VXWORKBB', interfaceId: control.interfaceId };
const ordinary = { ...rule, node: '', interfaceId: 'standard' };
const full = { ...ordinary, payloadSemantics: 'full_datagram', interfaceId: complete.interfaceId };
const dynamic = { ...ordinary, targetType: 'dynamics', interfaceId: 'dynamics' };

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'vt-route-preferences-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { catalog, project } = createServices({ catalogPath: path.join(root, 'catalog.json') });
  project.runtime = { createWorkspace: async () => ({ workspaceId: randomUUID() }), sessionWorkspace: async () => undefined };
  const service = new ModelCommunicationSettingsService(catalog, () => { throw Error('No runtime needed'); });
  return async (name = '当前型号') => {
    const rootPath = path.join(root, name);
    const model = await project.initialize({ rootPath, name }, signal);
    const id = String(model.modelId);
    const dir = path.join(rootPath, '.vtsuite');
    const file = path.join(dir, 'communications.json'), preferences = path.join(dir, 'bin-route-preferences.json');
    await mkdir(dir, { recursive: true });
    const settings = { schemaVersion: 1, standard, dynamics, routes: [control, complete], revision: randomUUID() };
    const config = JSON.stringify(settings);
    await writeFile(file, config);
    const get = () => service.getRouteDefaults(id, signal);
    const save = (rules: unknown, expected = '', revision: string = settings.revision) =>
      service.saveRouteDefaults(id, expected, revision, rules, signal);
    return { root, file, preferences, settings, config, get, save };
  };
}

test('bin route preferences are scoped to the current model, separate from communications and offline', async t => {
  const model = await fixture(t), a = await model('甲'), b = await model('乙');
  const empty = { status: 'OK', rules: [], revision: '' };
  assert.deepEqual(await a.get(), empty);
  await assert.rejects(readFile(a.preferences), { code: 'ENOENT' });
  const rules = [rule, ordinary, full, dynamic];
  const first = await a.save(rules);
  assert.ok(first.revision);
  assert.deepEqual(await a.get(), { ...first, rules });
  assert.deepEqual(await b.get(), empty);
  assert.equal(await readFile(a.file, 'utf8'), a.config);
  const cleared = await a.save([], first.revision);
  assert.notEqual(cleared.revision, first.revision);
  assert.deepEqual((await a.get()).rules, []);
});

test('stale revisions and competing writers cannot overwrite preferences', async t => {
  const f = await (await fixture(t))();
  await assert.rejects(f.save([rule], '', 'outdated'), { status: 'VERSION_CONFLICT' });
  const writes = await Promise.allSettled([f.save([rule]), f.save([ordinary])]);
  assert.equal(writes.filter(result => result.status === 'fulfilled').length, 1);
  const refused = writes.find(result => result.status === 'rejected');
  assert.equal(refused?.reason.status, 'VERSION_CONFLICT');
  const first = await f.get();
  await assert.rejects(f.save([]), { status: 'VERSION_CONFLICT' });
  assert.deepEqual(await f.get(), first);
});

test('unknown groups, duplicates, incompatible layouts and missing interfaces are rejected', async t => {
  const f = await (await fixture(t))();
  for (const rules of [null, [rule, rule], [{ ...rule, node: 'other' }], [{ ...dynamic, node: 'VXWORK', payloadSemantics: 'full_datagram' }],
    [{ ...ordinary, payloadSemantics: 'unknown' }], [{ ...rule, interfaceId: '../bad' }]])
    await assert.rejects(f.save(rules), { status: 'INVALID_ARGUMENT' });
  for (const invalid of [{ ...full, interfaceId: control.interfaceId }, { ...ordinary, interfaceId: control.interfaceId },
    { ...ordinary, interfaceId: complete.interfaceId }, { ...dynamic, interfaceId: control.interfaceId }])
    await assert.rejects(f.save([invalid]), { status: 'INVALID_ENVELOPE' });
  for (const invalid of [{ ...rule, interfaceId: randomUUID() }, { ...dynamic, interfaceId: randomUUID() }])
    await assert.rejects(f.save([invalid]), { status: 'INVALID_INTERFACE' });
  assert.deepEqual((await f.get()).rules, []);
  const controlDefaults = { function_id: 0, interface_id: 0, unit_id: 0, split_994: false };
  await writeFile(f.file, JSON.stringify({ ...f.settings, routes: [{ ...control, controlDefaults }] }));
  const plain = { ...ordinary, interfaceId: control.interfaceId };
  // Legacy targetType describes the BIN source. The selected envelope,
  // node and command fields determine compatibility with the destination.
  const legacy = { ...dynamic, node: 'VXWORK', interfaceId: control.interfaceId };
  assert.deepEqual((await f.save([plain, legacy])).rules, [plain, legacy]);
});

test('disabled and removed preferences persist until explicitly replaced', async t => {
  const f = await (await fixture(t))();
  const prior = await f.save([rule, ordinary, full]);
  const revision = randomUUID();
  await writeFile(f.file, JSON.stringify({ ...f.settings, revision,
    standard: { ...standard, enabled: false, deleted: true }, routes: [{ ...control, enabled: false }] }));
  assert.deepEqual(await f.get(), prior);
  await assert.rejects(f.save([rule, ordinary, full, { ...rule, node: 'VXWORK' }], prior.revision, revision), { status: 'INVALID_INTERFACE' });
  const next = await f.save([dynamic, ...prior.rules], prior.revision, revision);
  assert.deepEqual((await f.get()).rules, [dynamic, rule, ordinary, full]);
  const now = await f.save([dynamic], next.revision, revision);
  for (const invalid of prior.rules) await assert.rejects(f.save([invalid], now.revision, revision), { status: 'INVALID_INTERFACE' });
});

test('malformed files, directory targets and links cannot be used as preference files', async t => {
  const f = await (await fixture(t))();
  await writeFile(f.preferences, '{');
  await assert.rejects(f.save([]), { status: 'CONFIGURATION_INVALID' });
  assert.equal(await readFile(f.preferences, 'utf8'), '{');
  await rm(f.preferences);
  await mkdir(f.preferences);
  await assert.rejects(f.get(), { status: 'CONFIGURATION_PATH_INVALID' });
  await rm(f.preferences, { recursive: true });
  const target = path.join(f.root, 'other');
  await mkdir(target);
  try { await symlink(target, f.preferences, 'junction'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.diagnostic('No permission to create a junction in this environment. Invalid JSON and directory rejection verified.');
    return;
  }
  await assert.rejects(f.save([rule]), { status: 'CONFIGURATION_PATH_INVALID' });
});

test('commands with their own control fields form a separate group without needing a node or interface fallback', async t => {
  const f = await (await fixture(t))();
  const own = { ...ordinary, hasControl:true, interfaceId:control.interfaceId };
  for (const invalid of [{...rule, hasControl:true}, {...full,hasControl:true}, {...dynamic,hasControl:true,node:'VXWORK'}, {...own,hasControl:1}])
    await assert.rejects(f.save([invalid]), { status: 'INVALID_ARGUMENT' });
  const legacy = { ...own, targetType: 'dynamics' };
  const saved = await f.save([ordinary, own, legacy]);
  assert.deepEqual(saved.rules, [ordinary, own, legacy]);
  assert.deepEqual((await f.get()).rules, [ordinary, own, legacy]);
});
