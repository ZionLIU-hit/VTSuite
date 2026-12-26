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

test('the production client contains no development React DOM or unresolved environment checks', () => {
  assert.ok(!entry.includes('react-dom.development.js'));
  assert.ok(entry.includes('react-dom.production.min.js'));
  assert.ok(!entry.includes('process.env.NODE_ENV'));
});

type StyleNode = {dataset: {pluginCss?:string}; textContent?: string};
function checkSharedStyles(styles: Set<StyleNode>, paths: string[]) {
  const names = [...styles].map(style => style.dataset.pluginCss);
  assert.ok(names.includes('@vtsuite/shared'));
  assert.ok(names.every(Boolean));
  assert.equal(new Set(names).size,names.length);
  const css = [...styles].map(style => style.textContent).join('\n').replaceAll('\r\n','\n');
  for (const path of paths) {
    const source = readFileSync('packages/vtsuite-' + path,'utf8').trim().replaceAll('\r\n','\n');
    assert.equal(css.split(source).length - 1, 1, path);
  }
}
const commandStyles = ['hex-bytes','picker-catalog','parameter-injection','zlq-header']
  .map(name => 'telecommand-ui/src/' + name + '.css');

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

async function fixture(t: TestContext, pluginId?: string, withMonitorSession = false, deferLayout = false) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const typert = new TypertRegistry(ctx);
  const slots = createSlots(ctx);
  const history: string[] = [];
  const status = 'OK', queryId = 'query', modelId = 'A', fromNs = '10000000000', toNs = '11000000001';
  // Run the SDK gateway over a synthetic recording. No native runtime or hardware is used.
  let connected = false, disabled: string[] = [], lookups = 0, snapshots = 0;
  const listeners = new Set<() => void>();
  async function connect(available: boolean, off?: string[]) {
    if (off) disabled = off;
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
      if (endpoint === 'vtsuiteLibrary/request' && args.operation === 'snapshot') snapshots++;
      if (withMonitorSession && endpoint === 'vtsuiteLibrary/request') {
        return {ok:true, value:{status, models:[{id:modelId,name:'Example'}], sources:[], activeModelId:modelId,
          modelRevision:1, windowRevision:1, backendInstanceId:'fixture', catalogRevision:'1',
          windows:[{windowId:'child',pluginId,ready:true,modelId}]}};
      }
      if (withMonitorSession && endpoint === 'vtsuiteMonitoring/request') {
        assert.equal(args.args.modelId,modelId);
        if (args.operation === 'sessions') return {ok:true, value:{status,session:{event_count:0,session_id:'run',
          profile_id:'p',profile_name:'Synthetic',state:'STOPPED'}}};
        if (args.operation === 'events') return {ok:true,value:{status,events:[]}};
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
  const provideLayout = () => ctx.provide('layout', { panelInfo: { getSnapshot: () => ({ activePanelId: pluginId ?? null }), subscribe: () => noop },
    closeRightbar: noop, selectPanel: noop });
  if (!deferLayout) provideLayout();
  const hash = pluginId ? '#vtsuite-window=' + Buffer.from(JSON.stringify({ windowId: 'child', pluginId, backendInstanceId:'fixture' })).toString('base64url') : '';
  const window = Object.assign(new EventTarget(), { location: { hash }, innerWidth: 1280 });
  const styles = new Set<StyleNode>();
  const document = {
    documentElement: { dataset: {} }, head: { append: (style: StyleNode) => styles.add(style) },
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
  return { ctx, slots, history, styles, remotes, routes, start, connect, provideLayout, listeners, snapshots: () => snapshots, lookups: () => lookups };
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
  assert.equal(workbench.links?.monitoring,undefined);
  assert.equal(workbench.links?.monitoringReport,undefined);
  assert.equal(workbench.monitoringReport,undefined);
  workbench.library.resourceQuery = 'saved search';
  assert.deepEqual(routes(), [...baseRoutes, 'vtsuite-telecommand', 'vtsuite-telemetry', 'vtsuite-history', ...testingRoutes].sort());
  await connect(false);
  await connect(true);
  assert.equal(lookups(), 2);
  assert.equal(ctx.vtsuiteWorkbench, workbench);
  assert.equal(ctx.vtsuiteWorkbench.library.resourceQuery, 'saved search');
  await client.dispose();
  assert.equal(listeners.size, 0);
  assert.deepEqual(remotes(), []);
  assert.deepEqual(routes(), []);
  const pending = await start([], false);
  await pending.dispose();
  await connect(true);
  assert.equal(lookups(), 2);
  assert.equal(listeners.size, 0);
  assert.deepEqual(remotes(), []);
});

test('a changed disabled set freezes the mounted workspace without replacing drafts or remounting', async t => {
  const { ctx, start, connect, routes } = await fixture(t);
  await start(['vtsuite-monitoring','vtsuite-history']);
  const workbench = ctx.vtsuiteWorkbench;
  const before = routes();
  workbench.library.resourceQuery = 'saved search';
  await connect(true,['vtsuite-history','vtsuite-monitoring']);
  assert.equal(workbench.library.windows.closed,false);
  await connect(true,[]);
  assert.equal(workbench.library.windows.closed,true);
  assert.match(workbench.library.getSnapshot().error,/重新打开/);
  assert.equal(workbench.library.resourceQuery,'saved search');
  assert.equal(ctx.vtsuiteWorkbench, workbench);
  assert.deepEqual(routes(),before);
});

test('a changed disabled set during initial mount freezes the late workbench before reading any catalog', async t => {
  const {ctx,start,connect,provideLayout,lookups,snapshots} = await fixture(t,undefined,false,true);
  await start(['vtsuite-monitoring']);
  assert.equal(ctx.get('vtsuiteWorkbench'),undefined);
  await connect(true,[]);
  assert.equal(lookups(),2);
  provideLayout();
  await setImmediate();
  const library = ctx.vtsuiteWorkbench.library;
  assert.equal(library.windows.closed,true);
  assert.equal(snapshots(),0);
  assert.match(library.getSnapshot().error,/重新打开/);
  await connect(true,['vtsuite-monitoring']);
  assert.equal(library.windows.closed,true);
});

test('a disconnect during initial mount pauses the late library until the same configuration reconnects', async t => {
  const {ctx,start,connect,provideLayout,snapshots} = await fixture(t,undefined,true,true);
  await start();
  await connect(false);
  provideLayout();
  await setImmediate();
  const library = ctx.vtsuiteWorkbench.library;
  assert.match(library.getSnapshot().error,/连接中断/);
  assert.equal(snapshots(),0);
  await connect(true);
  assert.equal(library.windows.closed,false);
  assert.equal(library.getSnapshot().selectedId,'A');
  assert.equal(library.getSnapshot().error,'');
});

test('the real Cordis client registers one workbench and releases its routes and Remotes on reload', async t => {
  const { ctx, slots, styles, remotes, routes, start } = await fixture(t);
  for (let pass = 0; pass < 2; ++pass) {
    const client = await start();
    const workbench = ctx.vtsuiteWorkbench;
    assert.ok([...styles].some(style => style.dataset.pluginCss === '@vtsuite/monitoring'));
    checkSharedStyles(styles, [...commandStyles,'monitoring/src/styles.css','events/src/styles.css',
      'telemetry-ui/src/selection-basket.css','telemetry-ui/src/plot-callout.css','library-ui/src/vtm-buttons.css']);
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
  const { ctx, routes, remotes, history, styles, start } = await fixture(t, panel);
  const client = await start();
  assert.deepEqual(routes(), [...baseRoutes, ...testingRoutes].sort());
  checkSharedStyles(styles, [...commandStyles,'monitoring/src/styles.css']);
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

test('a detached testing workspace reads monitoring evidence and preserves its own open preview', async t => {
  const {ctx,start} = await fixture(t,'vtsuite-testing-run',true);
  const client = await start();
  const workbench = ctx.vtsuiteWorkbench;
  assert.ok(!workbench.monitoring && workbench.monitoringReport);
  const show = workbench.monitoringReport;
  await assert.rejects(show('B','p','run',false), /型号/);
  await assert.rejects(show('A','bad-profile','run',false), /档案/);
  await show('A','p','run',false);
  assert.match(workbench.library.windows.guard() ?? '', /报告/);
  await assert.rejects(show('A','p','run',false), /报告编辑/);
  await client.dispose();
});

test('a detached monitoring window offers no unavailable report, history or telemetry route', async t => {
  const {ctx,start} = await fixture(t,'vtsuite-monitoring');
  const client = await start(['vtsuite-testing-ui','vtsuite-history','vtsuite-telemetry-ui']);
  const links = ctx.vtsuiteWorkbench.links!;
  assert.equal(links.monitoringReport,undefined);
  assert.equal(links.testing,undefined);
  assert.equal(links.history,undefined);
  assert.equal(links.telemetrySelection,undefined);
  await client.dispose();
});

for (const panel of [undefined, 'vtsuite-telemetry', 'vtsuite-history']) {
  test('shared action and selection styles follow panel defaults in ' + (panel ?? 'main'), async t => {
    const { styles, start } = await fixture(t, panel);
    const client = await start();
    const order = [...styles].map(s => s.dataset.pluginCss);
    const controls = order.indexOf('@vtsuite/controls');
    for (const name of (panel ? [panel] : ['vtsuite-telemetry', 'vtsuite-history'])) {
      const plugin = name === 'vtsuite-telemetry' ? '@vtsuite/telemetry-ui' : '@vtsuite/history';
      assert.ok(order.includes(plugin) && order.indexOf(plugin) < controls, order.join(', '));
    }
    checkSharedStyles(styles, ['library-ui/src/vtm-buttons.css', 'telemetry-ui/src/selection-basket.css']);
    await client.dispose();
    assert.equal(styles.size, 0);
  });
}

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
