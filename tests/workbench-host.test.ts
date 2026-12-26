import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import type { LibraryUiHost } from '../packages/vtsuite-library-ui/src/index.js';
import type { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import * as workbench from '../packages/vtsuite-workbench/src/index.js';

const remotePackages = ['events', 'history', 'library-ui', 'monitoring', 'telecommand-ui', 'telemetry-ui', 'testing'];
const endpoints = [
  'vtsuiteEvents/request', 'vtsuiteHistory/request', 'vtsuiteLibrary/request', 'vtsuiteMonitoring/request',
  'vtsuiteTc/request', 'vtsuiteTesting/approvePublication', 'vtsuiteTesting/confirmStep',
  'vtsuiteTesting/request', 'vtsuiteTesting/startExecution', 'vtsuiteTm/request',
];
const services = [
  'vtsuiteWorkbenchFeatures', 'vtsuiteLibrary', 'vtsuiteRuntime', 'vtsuiteEvents', 'vtsuiteTelecommand',
  'vtsuiteTelemetry', 'vtsuiteHistoryService', 'vtsuiteTesting',
];

test('one workbench owns the shared Host services, Remote contracts and tools across reloads', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vtsuite-workbench-'));
  // This suite tests plugin registration; do not spawn a device runtime for enabled modules.
  t.mock.method(TelemetryService.prototype, 'initialize', async () => {});
  t.mock.method(TelecommandService.prototype, 'initialize', async () => {});
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  const ctx = new Context();
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  // Supply only the DSH shell dependencies. Registration, dispatch and teardown use the SDK.
  ctx.provide('systemPrompt', { tools: () => () => {} });
  ctx.provide('sessionController', {});
  ctx.provide('workspaceRegistry', { list: () => [] });
  const bundle = path.join(root, 'bundle');
  ctx.provide('pluginPackages', {
    resolution: { profileDir: root },
    packageOf: (name: string) => name === '@vtsuite/all' ? { dir: bundle, manifest: { name } } : undefined,
  });
  const tools = new ToolRuntime(ctx);
  const typert = new TypertRegistry(ctx);
  const catalogPath = path.join(root, 'selected', 'catalog.json');
  const limits = { maxEntries: 1234, maxDepth: 6, timeoutMs: 2345 };
  const signal = new AbortController().signal;
  let lastRuntime: RuntimeManager | undefined;
  let lastToolNames: string[] | undefined;
  assert.equal(workbench.name, 'vtsuite-workbench');
  for (let pass = 0; pass < 2; pass++) {
    const fork = await ctx.plugin(workbench, { catalogPath, ...limits });
    for (const key of services) assert.ok(ctx.get(key), key);
    const runtime = ctx.vtsuiteRuntime;
    assert.notEqual(runtime, lastRuntime);
    if (lastRuntime) assert.equal(runtime.options.profileId, lastRuntime.options.profileId);
    assert.equal(runtime.options.executable, path.join(bundle, 'runtime', 'vtsuite-runtime.exe'));
    assert.equal(runtime.options.tcEnabled, true);
    assert.equal(runtime.options.tmEnabled, true);
    const library = ctx.vtsuiteTelecommand.library;
    assert.equal(library, ctx.get('vtsuiteLibrary'));
    assert.equal(library.catalog.filename, catalogPath);
    assert.deepEqual(library.search.limits, limits);
    assert.equal(ctx.vtsuiteTelecommand.events, ctx.vtsuiteEvents);
    assert.equal(ctx.vtsuiteTelemetry.library, library);
    assert.equal(ctx.vtsuiteEvents.access.library, library);
    assert.equal(ctx.vtsuiteTelecommand.policy, runtime.policy);
    assert.equal(ctx.vtsuiteTelemetry.policy, runtime.policy);
    for (const service of [ctx.vtsuiteTelecommand, ctx.vtsuiteTelemetry, ctx.vtsuiteEvents,
      ctx.vtsuiteTesting, ctx.vtsuiteHistoryService]) assert.equal(service.runtime, runtime);

    await runtime.policy.load();
    assert.deepEqual(typert.listPackages({ face: 'host' }).map(p => p.package).sort(),
      remotePackages.map(name => '@vtsuite/' + name));
    const descriptors = typert.local.list();
    assert.deepEqual(descriptors.map(d => d.namespace + '/' + d.method).sort(), endpoints);
    for (const { service, method } of descriptors) assert.equal(typeof ctx.get(service)?.[method], 'function', service);
    const toolNames = tools.schemas().map(tool => tool.name).sort();
    assert.ok(toolNames.length >= 98, 'preserve the existing Host tools');
    assert.equal(tools.get('vtsuite_tc_send_confirm'), undefined);
    assert.equal(tools.get('vtsuite_test_execute_start'), undefined);
    for (const name of ['model_list', 'tc_command_search', 'tm_live_snapshot', 'history_investigate', 'test_list']) {
      assert.ok(tools.get('vtsuite_' + name), name);
    }
    if (lastToolNames) assert.deepEqual(toolNames, lastToolNames);
    lastToolNames = toolNames;

    // A model created through the Agent registry must be visible to the UI even after remounting.
    if (!pass) {
      const result = await tools.execute({ name: 'vtsuite_model_create', arguments: { name: '临时型号' },
        signal, callId: 'workbench-host' as never });
      assert.equal(result.isError, false);
    }
    const ui = ctx.get('vtsuiteLibraryUi') as LibraryUiHost;
    assert.deepEqual(await ui.request('workbench.features', {}, signal), { status: 'OK', disabled: [] });
    const list = await ui.request('snapshot', {}, signal);
    assert.deepEqual((list.models as { name: string }[]).map(model => model.name), ['临时型号']);
    assert.equal((list.runtimeIdentity as {profileId: string}).profileId, runtime.options.profileId);
    assert.equal((list.runtimeIdentity as {instanceId: string}).instanceId, '');
    assert.equal(runtime.status().state, 'STOPPED');
    assert.deepEqual(runtime.status().consumers, []);
    // RuntimeManager.launch creates this directory before attempting to spawn the native process.
    await assert.rejects(access(runtime.options.stateDirectory), { code: 'ENOENT' });
    await fork.dispose();
    for (const key of [...services, ...descriptors.map(d => d.service)]) assert.equal(ctx.get(key), undefined, key);
    assert.deepEqual(typert.listPackages(), []);
    assert.deepEqual(typert.local.list(), []);
    assert.deepEqual(tools.schemas(), []);
    await assert.rejects(runtime.acquire('stale', []), { code: 'RUNTIME_DISPOSED' });
    lastRuntime = runtime;
  }

  for (const tcEnabled of [false, true]) for (const tmEnabled of [false, true]) {
    const fork = await ctx.plugin(workbench, { catalogPath, tcEnabled, tmEnabled, runtimeDiagnostics: tcEnabled && tmEnabled });
    const ui = ctx.get('vtsuiteLibraryUi') as LibraryUiHost;
    assert.deepEqual(await ui.request('workbench.features', {}, signal), { status: 'OK', disabled: [] });
    const runtime = ctx.vtsuiteRuntime;
    assert.equal(!!runtime.options.observation, tcEnabled && tmEnabled);
    assert.equal(runtime.options.tcEnabled, tcEnabled);
    assert.equal(runtime.options.tmEnabled, tmEnabled);
    assert.equal(runtime.options.tcCoreEnabled, true);
    assert.equal(runtime.options.tmCoreEnabled, true);
    assert.equal(runtime.options.testEnabled, true);
    assert.deepEqual(tools.schemas().map(tool => tool.name).sort(), lastToolNames);
    assert.deepEqual(typert.local.list().map(d => d.namespace + '/' + d.method).sort(), endpoints);
    const scope = { modelId: 'offline', actor: { kind: 'ui' as const }, sources: [] };
    if (!tcEnabled) {
      for (const method of ['tc.send.prepare', 'tc.command.send', 'tc.bin.send', 'tc.artifact.send'])
        await assert.rejects(ctx.vtsuiteTelecommand.request(method, {}, scope, signal), { code: 'CAPABILITY_DISABLED' });
      await assert.rejects(ctx.vtsuiteTelecommand.confirmForOperator({ decision: 'approve' }, signal), { code: 'CAPABILITY_DISABLED' });
    }
    if (!tmEnabled) {
      for (const method of ['tm.source.start', 'tm.source.startAll'])
        await assert.rejects(ctx.vtsuiteTelemetry.request(method, {}, scope, signal), { code: 'CAPABILITY_DISABLED' });
    }
    assert.equal(runtime.status().state, 'STOPPED');
    await fork.dispose();
  }

  // A disabled UI must still expose the feature handshake without exposing its business operations.
  const libraryOnly = await ctx.plugin(workbench, {
    catalogPath, disabled: ['vtsuite-runtime-host', 'vtsuite-library-ui'],
  });
  assert.equal(ctx.get('vtsuiteRuntime'), undefined);
  assert.ok(tools.get('vtsuite_model_list'));
  assert.equal(tools.get('vtsuite_tc_command_search'), undefined);
  const ui = ctx.get('vtsuiteLibraryUi') as LibraryUiHost;
  const features = await ui.request('workbench.features', {}, signal);
  assert.equal(features.status, 'OK');
  assert.ok(Array.isArray(features.disabled) && features.disabled.includes('vtsuite-library-ui'));
  assert.equal((await ui.request('model_list', {}, signal)).status, 'CAPABILITY_DISABLED');
  await libraryOnly.dispose();
  assert.deepEqual(typert.local.list(), []);
  assert.deepEqual(tools.schemas(), []);
});
