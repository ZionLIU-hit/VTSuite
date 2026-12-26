import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { resourceId, type createServices } from '../packages/vtsuite-library/src/index.js';
import { resolveOptions } from '../packages/vtsuite-workbench/src/config.js';
import { docx } from './fixtures.js';

const bundle = path.resolve('packages/vtsuite-all');
const core = path.resolve('packages/vtsuite-workbench');
const overlay = (file: string) => loadOverlayPatches('dsh', path.resolve(file));
const manifest = async (dir: string) => JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));

test('DSH composes a single workbench, keeps the catalog override and restores its sidebar when disabled', async () => {
  const all = await manifest(bundle);
  const plugin = await manifest(core);
  const layers = [
    [{ insert: [{ id: 'ui-sidebar', name: '@deepseek-ai/dsh-client-ui-sidebar' }] }],
    overlay(path.join(bundle, all.dsh.bundle.patch)),
    [{ id: 'vtsuite-library', config: { catalogPath: 'D:/VTSuite/catalog.json' } }],
  ];
  const warnings: string[] = [];
  const entries = composeEntries(layers, message => warnings.push(message));
  assert.deepEqual(entries.filter(e => !e.disabled).map(e => e.name), ['@vtsuite/workbench']);
  assert.deepEqual(entries[1].config, { catalogPath: 'D:/VTSuite/catalog.json' });
  assert.equal(plugin.name, entries[1].name);
  assert.equal(plugin.version, all.version);
  assert.deepEqual(all.bundledDependencies, [plugin.name]);
  assert.deepEqual(Object.keys(all.dependencies), [plugin.name]);
  assert.ok(plugin.dsh.client.inject.every((dep: string) => !dep.startsWith('@vtsuite/')));
  const off = composeEntries([...layers, overlay('patches/vtsuite-disabled.yml')], message => warnings.push(message));
  assert.deepEqual(off.filter(e => !e.disabled).map(e => e.id), ['ui-sidebar']);
  assert.deepEqual(warnings, []);
});

test('built Host honors legacy Profile restrictions and reads DOCX with its adjacent worker', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'vt-workbench-'));
  const ctx = new Context();
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = profile;
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally {
      if (old === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = old;
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const catalogPath = path.join(profile, 'shared', 'catalog.json');
  const file = path.join(profile, 'cordis.patch.yml');
  const original = `- id: unrelated
  config:
    data: !!js "process.env.TEST"
- id: vtsuite-library
  name: '@vtsuite/library'
  config:
    catalogPath: !!js "process.env.LOCALAPPDATA + '/shared/catalog.json'"
    maxDepth: 5
- id: vtsuite-runtime-host
  config: {tcEnabled: false}
- id: vtsuite-runtime-host
  config: {tmEnabled: false}
- id: vtsuite-telecommand-ui
  disabled: true
- id: vtsuite-testing-ui
  disabled: true
`;
  await writeFile(file, original);
  ctx.provide('pluginPackages', { resolution: { profileDir: profile },
    packageOf: () => ({ dir: bundle, manifest: { name: '@vtsuite/all' } }) });
  ctx.provide('systemPrompt', { tools: () => () => {} });
  ctx.provide('sessionController', {});
  ctx.provide('workspaceRegistry', { list: () => [] });
  const tools = new ToolRuntime(ctx);
  const registry = new TypertRegistry(ctx);
  const entry = await import(pathToFileURL(path.join(core, (await manifest(core)).main)).href);
  const host = await ctx.plugin(entry, { timeoutMs: 2000 });
  const services = ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
  assert.equal(services.catalog.filename, catalogPath);
  assert.deepEqual(services.search.limits, { maxDepth: 5, maxEntries: 50000, timeoutMs: 2000 });
  assert.equal(ctx.vtsuiteRuntime.options.tcEnabled, false);
  assert.equal(ctx.vtsuiteRuntime.options.tmEnabled, false);
  assert.equal(ctx.vtsuiteRuntime.options.tcCoreEnabled, true);
  assert.equal(ctx.vtsuiteRuntime.options.tmCoreEnabled, true);
  const features = ctx.get('vtsuiteWorkbenchFeatures') as { disabled: string[] };
  assert.deepEqual(features.disabled.sort(), ['vtsuite-telecommand-ui', 'vtsuite-testing-ui']);
  assert.ok(tools.get('vtsuite_tc_command_search'));
  assert.ok(tools.get('vtsuite_test_list'));
  assert.ok(!registry.local.list().some(d => d.namespace === 'vtsuiteTc'));
  assert.ok(registry.local.list().some(d => d.namespace === 'vtsuiteTesting'));
  const { signal } = new AbortController();
  const model = await services.catalog.create({ name: '读取验证' }, signal);
  const word = path.join(profile, 'test.docx');
  await docx(word, '统一工作台文档读取');
  const source = await services.catalog.register({ modelId: model.id, path: word }, signal);
  const result = await services.reader.read(resourceId(source.id, ''), 0, 100, signal);
  assert.match(result.text, /统一工作台文档读取/);
  await host.dispose();
  assert.equal(await readFile(file, 'utf8'), original);
  assert.deepEqual(registry.local.list(), []);
  assert.deepEqual(tools.schemas(), []);
});

test('disabled service dependencies remain closed and malformed controls do not enable capabilities', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-options-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => resolveOptions(root, { disabled: ['typo'] }), /未知/);
  assert.throws(() => resolveOptions(root, { tcEnabled: 'false' as never }), /布尔/);
  const options = resolveOptions(root, { disabled: ['vtsuite-telemetry'] });
  assert.deepEqual(options.runtime, { tcEnabled: true, tmEnabled: false });
  assert.ok(options.disabled.has('vtsuite-telemetry-ui') && options.disabled.has('vtsuite-monitoring'));
  assert.ok(options.disabled.has('vtsuite-history') && options.disabled.has('vtsuite-testing-ui'));
  await writeFile(path.join(root, 'cordis.patch.yml'), '- id: vtsuite-runtime-host\n  config: {tcEnabled: !!js "true"}\n');
  const legacy = resolveOptions(root, { tcEnabled: true });
  assert.equal(legacy.runtime.tcEnabled, false);
  assert.equal(legacy.disabled.size, 0);
});
