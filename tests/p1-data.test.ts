import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resolveSharedCatalogSelection } from '../packages/vtsuite-library/src/catalog/catalog.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';

const signal = new AbortController().signal;
async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'p1-offline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogPath = path.join(root, 'catalog.json');
  const library = createServices({ catalogPath });
  const { id: modelId } = await library.catalog.create({ name: 'fixture' }, signal);
  await library.catalog.change(signal, c => { c.models[0].rootPath = root; });
  return { root, modelId, catalogPath, library };
}

test('simultaneous telemetry Hosts keep channel and page, detect same-page conflict and retain the draft', async t => {
  const { catalogPath, modelId, root, library } = await fixture(t);
  const host = () => {
    const tm = new TelemetryService({ status: () => ({ state: 'OFFLINE' }) } as never, createServices({ catalogPath }));
    return (method: string, args = {}) => tm.forModel('tm.' + method, { ...args, modelId }, signal);
  };
  const a = host(), b = host();
  const { revision } = await a('source.list');
  const { page } = await b('page.create', { name: 'initial' });
  const configuration = { name: 'Synthetic', listenAddress: '127.0.0.1', port: 45678, enabled: false };
  await a('source.configure', { expectedRevision: revision, configuration });
  const saved = await b('page.save', { pageId: page.id, expectedRevision: page.revision });
  const c = host();
  assert.equal((await c('source.list')).configurations[0].port, configuration.port);
  assert.equal((await c('page.list')).pages[0].name, 'initial');
  const edit = { pageId: page.id, expectedRevision: saved.page.revision };
  const one = await b('page.update', { ...edit, name: 'one' });
  const two = await c('page.update', { ...edit, name: 'two' });
  await b('page.save', { ...edit, expectedRevision: one.page.revision });
  await assert.rejects(c('page.save', { ...edit, expectedRevision: two.page.revision }), { code: 'VERSION_CONFLICT' });
  const draft = (await c('page.list')).pages[0];
  assert.equal(draft.name, 'two');
  assert.equal(draft.dirty, true);
  await c('preferences.update', { preferences: { autoUpdateFollowing: true } });
  assert.equal((await host()('page.list')).pages[0].name, 'one');
  const restored = await c('page.discard', { pageId: page.id, expectedRevision: draft.revision });
  assert.equal(restored.page.name, 'one');
  assert.equal(restored.page.dirty, false);
  const moved = path.join(root, 'other');
  await mkdir(moved);
  await library.catalog.change(signal, value => { value.models[0].rootPath = moved; });
  assert.deepEqual((await c('page.list')).pages, []);
  assert.deepEqual((await c('source.list')).configurations, []);
});

test('two processes saving a single communication revision have one winner, with immutable offline reads', async t => {
  const { catalogPath, modelId, library } = await fixture(t);
  const standard = { targetType: 'standard', host: '127.0.0.1', port: 50006, mode: 'simulation', enabled: true,
    wrapStandard: false, standardPrefixEncoding: 'hex', standardPrefix: 'AA77' };
  const settings = library.communications;
  const detach = settings.attachRuntime(() => ({
    async invoke() { return { status: 'OK', interfaces: [{ targetType: 'standard', configuration: standard }] }; },
    async confirm() { throw new Error('unexpected confirmation'); },
  }));
  const initial = (await settings.get(modelId, signal)).settings!;
  detach();
  const source = `
    import { createServices } from './packages/vtsuite-library/src/tools/index.ts';
    const [catalogPath, modelId, revision, port] = process.argv.slice(1);
    const settings = createServices({catalogPath}).communications;
    const signal = new AbortController().signal;
    settings.attachRuntime(() => ({
      async invoke(method) {
        if (method === 'tc.interface.review') return {status:'REVIEW_REQUIRED'};
        if (method === 'tc.interface.update') return {status:'OK'};
        throw new Error('unexpected Runtime call');
      },
    }));
    const previous = await settings.snapshot(modelId, signal);
    try {
      const result = await settings.update(modelId, 'standard', {...previous.standard, port:Number(port)}, revision, undefined, signal);
      console.log(result.status);
    } catch (error) { if (error.status !== 'VERSION_CONFLICT') throw error; console.log(error.status); }
  `;
  const outputs = await Promise.all(['51001', '51002'].map(port => promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', source, catalogPath, modelId, initial.revision, port])));
  assert.deepEqual(outputs.map(r => r.stdout.trim()).sort(), ['OK', 'VERSION_CONFLICT']);
  const current = (await settings.snapshot(modelId, signal))!;
  assert.ok(Object.isFrozen(current.standard));
  assert.ok([51001, 51002].includes(current.standard.port));
  assert.notEqual(current.revision, initial.revision);
  assert.equal((await settings.get(modelId, signal)).runtimeAvailable, false);
});

test('recovering a failed 101-BIN registration resumes the second batch and never regenerates or reopens completed rows', async t => {
  const { root, modelId, library } = await fixture(t);
  const operationId = 'a'.repeat(64);
  const files = Array.from({length:101}, (_, i) => ({ path: path.join(root, String(i) + '.bin') }));
  await Promise.all(files.map(file => writeFile(file.path, 'fixture')));
  let count = 0, fail = true;
  const offsets: number[] = [];
  const runtime = {
    status: () => ({state: 'READY'}),
    async call(method: string, input: any) {
      if (method === 'tc.operation.result') {
        const offset = input.offset, end = Math.min(offset + 75, files.length);
        return {status: 'OK', operationId, listKey: 'files', files: files.slice(offset, end), total: files.length,
          registeredCount: count, nextOffset: end < files.length ? end : null };
      }
      assert.equal(method, 'tc.bin.workset.openBatch');
      assert.equal(input.registrationId, operationId);
      offsets.push(input.registrationOffset);
      assert.equal(input.registrationOffset, count);
      if (count === 100 && fail) { fail = false; return { status: 'STATE_STORE_ERROR' }; }
      count += input.rows.length;
      return { status: 'OK', count: input.rows.length };
    },
  } as never;
  const resume = async () => {
    const tc = new TelecommandService(runtime, library, new EventsService(runtime, library));
    assert.equal(tc.communications, library.communications);
    try { return await tc.forModel('tc.operation.result', { modelId, operationId }, signal); }
    finally { await tc.dispose(); }
  };
  await assert.rejects(resume(), { code: 'ARTIFACT_REGISTRATION_PENDING' });
  assert.equal((await resume()).registeredCount, 101);
  assert.equal((await resume()).registeredCount, 101);
  assert.deepEqual(offsets, [0, 100, 100]);
  const sources = (await library.catalog.load(signal)).sources;
  assert.equal(sources.length, 101);
  assert.equal(new Set(sources.map(source => source.id)).size, 101);
});

test('default catalog order is canonical, Desktop, Web, with explicit offline paths preserved and no duplicates', async t => {
  const { root } = await fixture(t);
  const options = { localAppData: root, dshHome: path.join(root, 'dsh') };
  const select = () => resolveSharedCatalogSelection(options);
  const canonical = path.join(root, 'VTSuite', 'library', 'catalog.json');
  const desktop = path.join(root, 'desktop.json'), web = path.join(root, 'web.json');
  async function patch(profile: string, file: string) {
    const dir = path.join(options.dshHome, 'profiles', profile);
    await mkdir(dir, { recursive:true });
    await writeFile(path.join(dir, 'cordis.patch.yml'), '- id: vtsuite-library\n  config:\n    catalogPath: ' + JSON.stringify(file) + '\n');
  }
  await patch('desktop', desktop);
  await patch('web', web);
  await writeFile(web, '{}');
  assert.equal(select().path, web);
  await writeFile(desktop, '{}');
  assert.equal(select().path, desktop);
  await mkdir(path.dirname(canonical), {recursive:true});
  await writeFile(canonical, '{}');
  assert.equal(select().path, canonical);
  assert.deepEqual(select().candidates.map(c => c.path), [desktop, web]);
  await patch('desktop', web);
  assert.deepEqual(select().candidates.map(c => c.path), [web]);
  const explicitPath = path.join(root, 'offline.json');
  assert.equal(resolveSharedCatalogSelection({...options, explicitPath}).path, explicitPath);
});

test('legacy Profile merges per-key overrides in order and never evaluates !!js switches', async t => {
  const { root } = await fixture(t);
  const { parseCatalogPathFromPatch } = await import('../packages/vtsuite-library/src/catalog/catalog.js');
  const { resolveOptions } = await import('../packages/vtsuite-workbench/src/config.js');
  const file = path.join(root, 'cordis.patch.yml');
  const first = '- id: vtsuite-library\n  config:\n    maxDepth: 3\n';
  const override = (value: string) => "- id: vtsuite-library\n  name: '@vtsuite/library'\n  config:\n    catalogPath: " + value + '\n';
  const second = override('!!js "process.env.LOCALAPPDATA + \'/second.json\'"');
  const third = override('!!js "path.join(process.env.LOCALAPPDATA, \'later\', \'third.json\')"');
  const content = first + second + third + first;
  assert.equal(parseCatalogPathFromPatch(first + second, root), path.join(root, 'second.json'));
  assert.equal(parseCatalogPathFromPatch(content, root), path.join(root, 'later', 'third.json'));
  const current = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  t.after(() => { if (current === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = current; });
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (message: string) => warnings.push(message));
  await writeFile(file, content);
  assert.equal(resolveOptions(root, {}).library.catalogPath, path.join(root, 'later', 'third.json'));
  assert.equal(warnings.length, 0);
  const unsupported = override('!!js "process.env.SECRET_PATH"');
  assert.equal(parseCatalogPathFromPatch(content + unsupported, root), undefined);
  await writeFile(file, content + unsupported + '- id: vtsuite-runtime-host\n  config:\n    tcEnabled: !!js "true"\n    tmEnabled: "true"\n');
  const explicit = path.join(root, 'override.json');
  const options = resolveOptions(root, { catalogPath: explicit });
  assert.equal(options.library.catalogPath, explicit);
  assert.equal(options.runtime.tcEnabled, false);
  assert.equal(options.runtime.tmEnabled, false);
  for (const key of ['catalogPath', 'tcEnabled', 'tmEnabled']) assert.ok(warnings.some(w => w.includes(key)));
  assert.ok(warnings.every(w => !w.includes('SECRET_PATH')));
});
