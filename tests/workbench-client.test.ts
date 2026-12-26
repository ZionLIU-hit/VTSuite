import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as gateway from '@deepseek-ai/dsh-api-gateway/client';
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';

const load = createRequire(import.meta.url);
const built = 'packages/vtsuite-workbench/dist/client.js';
assert.ok(existsSync(built), 'Run pnpm build before testing the workbench client.');
const entry = readFileSync(built, 'utf8');

// Load the SDK's real browser slot registry. No React root, DSH profile or native runtime is needed.
function createSlots(ctx: Context) {
  const js = readFileSync(load.resolve('@deepseek-ai/dsh-client-ui-renderer/client'), 'utf8');
  type Renderer = typeof import('@deepseek-ai/dsh-client-ui-renderer/client');
  let slots!: SlotRegistry;
  new Function('window', js)({ __ModuleLoader__: { load({ factory }: { factory: (require: NodeJS.Require) => Renderer }) {
    slots = new (factory(load).SlotRegistry)(ctx);
  } } });
  const children = {
    main: { kind: 'keyed', scope: 'root' }, sidebar: { kind: 'single', scope: 'root' },
    'shell.overlay': { kind: 'list', scope: 'root' },
    'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
    'conversation.hero.options': { kind: 'list', scope: 'session' },
    'conversation.input.left': { kind: 'list', scope: 'session' },
  } as const;
  slots.register({ name: 'root', children }, (_props: PropsRenderSlots<keyof typeof children>) => null);
  return slots;
}

const allRemotes = ['vtsuiteEvents', 'vtsuiteHistory', 'vtsuiteLibrary', 'vtsuiteMonitoring', 'vtsuiteTc', 'vtsuiteTesting', 'vtsuiteTm'];
const baseRoutes = ['vtsuite-dsh', 'vtsuite-library'];
const testingRoutes = ['vtsuite-testing', 'vtsuite-testing-run'];
const controls = ['vtsuite-telecommand', 'vtsuite-telemetry', 'vtsuite-monitoring'];
const noop = () => {};

async function fixture(t: TestContext, pluginId?: string) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const typert = new TypertRegistry(ctx);
  const slots = createSlots(ctx);
  const history: string[] = [];
  const status = 'OK', queryId = 'query', modelId = 'A', fromNs = '10000000000', toNs = '11000000001';
  // Run the SDK gateway over a synthetic recording. No native runtime or hardware is used.
  let connected = false, disabled: string[] = [], lookups = 0;
  const listeners = new Set<() => void>();
  async function connect(available: boolean) {
    connected = available;
    for (const notify of listeners) notify();
    await setImmediate();
  }
  const generation = {
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => connected ? { host: { home: 'fixture' } } : undefined,
  };
  ctx.provide('connection', { interactions: 'none', generation, rpc: {
    open: noop,
    async call(_path: string, endpoint: string, { args }: { args: { operation: string; args: Record<string, unknown> } }) {
      if (endpoint === 'vtsuiteLibrary/request' && args.operation === 'workbench.features') {
        lookups++;
        return { ok: true, value: { status, disabled } };
      }
      if (endpoint !== 'vtsuiteHistory/request') return { ok: true, value: { status, models: [], sources: [] } };
      history.push(args.operation);
      assert.equal(args.args.modelId, modelId);
      const record = { status, queryId, modelId, fromNs, toNs };
      switch (args.operation) {
        case 'variables.list': return { ok: true, value: { status, variables: [{ id: 'v', telemetryId: 'v', recordingId: 'sample' }] } };
        case 'query.open': case 'query.close': return { ok: true, value: { status, queryId } };
        case 'query.describe': return { ok: true, value: { ...record, sourceIds: ['sample'], hasSamples: true,
          frozenBounds: [{ recordingId: 'sample', fromNs, lastSampleNs: toNs }] } };
        case 'query.plot': return { ok: true, value: { ...record,
          series: [{ variableId: 'v', points: [{ receiveNs: fromNs, engineering: 4 }] }] } };
        default: throw Error(args.operation);
      }
    },
  } });
  await ctx.plugin(gateway);
  for (const service of ['sessions', 'uiWorkspace', 'conversation', 'uiConversation']) ctx.provide(service, {});
  ctx.provide('layout', { panelInfo: { getSnapshot: () => ({ activePanelId: pluginId ?? null }), subscribe: () => noop },
    closeRightbar: noop, selectPanel: noop });
  const hash = pluginId ? '#vtsuite-window=' + Buffer.from(JSON.stringify({ windowId: 'child', pluginId })).toString('base64url') : '';
  const window = Object.assign(new EventTarget(), { location: { hash }, innerWidth: 1280 });
  const styles = new Set<object>();
  const document = {
    documentElement: { dataset: {} }, head: { append: (style: object) => styles.add(style) },
    createElement: (tag: string) => tag === 'canvas'
      ? { getContext: () => ({ scale: noop, fillRect: noop, setLineDash: noop, fillText: noop,
          beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop }), toDataURL: () => 'data:image/png;base64,fixture' }
      : { dataset: {}, remove() { styles.delete(this); } },
  };
  type Client = typeof import('../packages/vtsuite-workbench/src/client-entry.js');
  let client!: Client;
  const loader = { load({ id, factory }: { id: string; factory: (require: (name: string) => unknown) => Client }) {
    assert.equal(id, '@vtsuite/workbench');
    assert.equal(client, undefined);
    client = factory(name => name === '@deepseek-ai/dsh-client-ui-primitives' ? {} : load(name));
  } };
  new Function('window', 'document', entry)(Object.assign(window, { __ModuleLoader__: loader }), document);
  async function start(off: string[] = [], ready = true) {
    disabled = off;
    connected = ready;
    const fiber = await ctx.plugin(client);
    await setImmediate();
    return fiber;
  }
  const remotes = () => [...new Set(typert.remotes.list().map(d => d.namespace))].sort();
  const routes = () => slots.entriesOfSlot('main').map(entry => entry.options.key).sort();
  return { ctx, slots, history, styles, remotes, routes, start, connect, listeners, lookups: () => lookups };
}

test('the built DSH entry waits for connection without blocking the loader and preserves workbench state across reconnects', async t => {
  const { ctx, routes, remotes, start, connect, listeners, lookups } = await fixture(t);
  const client = await start(['vtsuite-monitoring'], false);
  assert.deepEqual(routes(), []);
  assert.deepEqual(remotes(), ['vtsuiteLibrary']);
  assert.equal(lookups(), 0);
  await connect(true);
  const workbench = ctx.vtsuiteWorkbench;
  assert.ok(workbench.testing && !workbench.monitoring);
  workbench.library.resourceQuery = 'saved search';
  assert.deepEqual(routes(), [...baseRoutes, 'vtsuite-telecommand', 'vtsuite-telemetry', 'vtsuite-history', ...testingRoutes].sort());
  await connect(false);
  await connect(true);
  assert.equal(lookups(), 1);
  assert.equal(ctx.vtsuiteWorkbench, workbench);
  assert.equal(ctx.vtsuiteWorkbench.library.resourceQuery, 'saved search');
  await client.dispose();
  assert.equal(listeners.size, 0);
  assert.deepEqual(remotes(), []);
  assert.deepEqual(routes(), []);
  const pending = await start([], false);
  await pending.dispose();
  await connect(true);
  assert.equal(lookups(), 1);
  assert.equal(listeners.size, 0);
  assert.deepEqual(remotes(), []);
});

test('the real Cordis client registers one workbench and releases its routes and Remotes on reload', async t => {
  const { ctx, slots, styles, remotes, routes, start } = await fixture(t);
  for (let pass = 0; pass < 2; ++pass) {
    const client = await start();
    const workbench = ctx.vtsuiteWorkbench;
    assert.equal(slots.entriesOfSlot('sidebar').length, 1);
    assert.deepEqual(routes(), [...baseRoutes, ...controls, 'vtsuite-history', ...testingRoutes].sort());
    assert.deepEqual(slots.entriesOfSlot('sidebar.panellist').map(e => e.options.id).sort(), routes());
    assert.deepEqual(slots.entriesOfSlot('vtsuite.explorer').map(e => e.options.id).sort(), [...controls, ...testingRoutes].sort());
    assert.equal(slots.entriesOfSlot('conversation.input.left')[0].options.id, 'vtsuite-vt-mode');
    assert.deepEqual(remotes(), allRemotes);
    assert.ok(workbench.links && workbench.telecommandSelection && workbench.telemetrySelection);
    assert.ok(workbench.history && workbench.monitoring && workbench.report && workbench.testing);
    await client.dispose();
    assert.deepEqual(remotes(), []);
    assert.deepEqual(routes(), []);
    assert.equal(slots.entriesOfSlot('sidebar').length, 0);
    assert.equal(ctx.get('vtsuiteWorkbench'), undefined);
    assert.equal(workbench.renderReportPlot, undefined);
    assert.equal(styles.size, 0);
  }
});

for (const panel of testingRoutes) test(panel + ' renders a report through history without mounting its workspace', async t => {
  const { ctx, routes, remotes, history, start } = await fixture(t, panel);
  const client = await start();
  assert.deepEqual(routes(), [...baseRoutes, ...testingRoutes].sort());
  assert.deepEqual(remotes(), allRemotes);
  const workbench = ctx.vtsuiteWorkbench;
  assert.ok(workbench.testing && workbench.report && workbench.renderReportPlot);
  assert.ok(!workbench.telemetrySelection && !workbench.telecommandSelection && !workbench.history && !workbench.monitoring);
  const result = await workbench.renderReportPlot({
    modelId: 'A', kind: 'testing', name: 'run', runId: 'test', status: 'PASS',
    databasePath: 'D:/example/sample.sqlite', commands: [], items: [], anomalies: [],
  }, {
    id: 'step', name: 'step', requirement: '', actual: '4', verdict: 'PASS', selected: true, plot: true,
    startNs: '10000000000', endNs: '11000000000', variables: [{ telemetryId: 'v' }], options: { beforeSec: 0, afterSec: 0 },
  });
  assert.equal(result.png, 'fixture');
  assert.deepEqual(history, ['variables.list', 'query.open', 'query.describe', 'query.plot', 'query.close']);
  await client.dispose();
  assert.deepEqual(remotes(), []);
});

test('a detached telemetry workspace requests no unrelated service contracts', async t => {
  const { remotes, routes, start } = await fixture(t, 'vtsuite-telemetry');
  const client = await start();
  assert.deepEqual(routes(), [...baseRoutes, 'vtsuite-telemetry'].sort());
  assert.deepEqual(remotes(), ['vtsuiteEvents', 'vtsuiteLibrary', 'vtsuiteTm']);
  await client.dispose();
  assert.deepEqual(remotes(), []);
});

test('disabled features cannot be reintroduced by a reader or an event dock', async t => {
  const { ctx, remotes, routes, start } = await fixture(t);
  const client = await start(['vtsuite-events', 'vtsuite-telecommand-ui', 'vtsuite-monitoring', 'vtsuite-history']);
  assert.deepEqual(remotes(), ['vtsuiteLibrary', 'vtsuiteTesting', 'vtsuiteTm']);
  assert.deepEqual(routes(), [...baseRoutes, 'vtsuite-telemetry', ...testingRoutes].sort());
  assert.equal(ctx.vtsuiteWorkbench.renderReportPlot, undefined);
  assert.equal((ctx.vtsuiteWorkbench.EventLog as () => unknown)(), null);
  await client.dispose();
  const disabled = await start(['vtsuite-library-ui']);
  assert.equal(ctx.get('vtsuiteWorkbench'), undefined);
  assert.deepEqual(routes(), []);
  assert.deepEqual(remotes(), ['vtsuiteLibrary']);
  await disabled.dispose();
});
