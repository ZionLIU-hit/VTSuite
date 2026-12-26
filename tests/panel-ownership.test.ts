import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

const entry = buildSync({ entryPoints: ['packages/vtsuite-library-ui/src/client.tsx'], bundle: true,
  format: 'cjs', platform: 'node', write: false, loader: { '.css': 'empty' },
  external: ['@deepseek-ai/*', 'react', 'react-dom'] }).outputFiles[0].text;
const load = createRequire(import.meta.url);
const tm = 'vtsuite-telemetry';
const child = { windowId: 'tm1', pluginId: tm, backendInstanceId: 'session', modelId: 'A', ready: true };
const base = { status: 'OK', models: [{ id: 'A' }, { id: 'B' }], sources: [], catalogRevision: 'same',
  backendInstanceId: 'session', windows: [], windowRevision: 0, activeModelId: 'A', modelRevision: 1 };
function controller(call: (op: string, args: any) => Promise<any>, standalone = false, browser: Record<string, unknown> = {}): LibraryController {
  const hash = standalone ? '#vtsuite-window=' + Buffer.from(JSON.stringify(child)).toString('base64url') : '';
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', 'window', entry)(mod, mod.exports,
    (name: string) => name.startsWith('@deepseek-ai/') ? {} : load(name), { innerWidth: 1280, location: { hash }, ...browser });
  const Controller = (mod.exports as any).LibraryController;
  return new Controller(call);
}

test('late catalog response and stale revision cannot undo a model switch', async () => {
  let release!: () => void, slow = false;
  let latest = base;
  const ctl = controller(async (op, args) => {
    if (op === 'window_set_model') {
      assert.equal(args.expectedModelRevision, 1);
      latest = { ...base, activeModelId: args.modelId, modelRevision: 2 };
    }
    const snapshot = latest;
    if (slow && op === 'snapshot') await new Promise<void>(r => { release = r; });
    return snapshot;
  });
  await ctl.refresh();
  slow = true;
  const late = ctl.refresh(false);
  await ctl.select('B');
  release();
  await late;
  assert.equal(ctl.getSnapshot().selectedId, 'B');
  await ctl.checkCatalog();
  assert.equal(ctl.getSnapshot().selectedId, 'B');
  assert.equal(ctl.windowContext().modelRevision, 2);
  ctl.dispose();
});

test('handoff blocks concurrent opens, protects drafts and ignores expired ownership snapshots', async () => {
  let release!: () => void, count = 0;
  const moved = { ...base, windows: [child], windowRevision: 2 };
  const ctl = controller(async op => {
    if (op !== 'window_open') return base;
    ++count;
    await new Promise<void>(r => { release = r; });
    return moved;
  });
  await ctl.refresh();
  const off = ctl.registerPanelGuard(tm, () => 'save first');
  await ctl.openPluginWindow(tm, 'TM');
  assert.equal(count, 0);
  assert.equal(ctl.getSnapshot().error, 'save first');
  off();
  const opening = ctl.openPluginWindow(tm, 'TM');
  await new Promise(r => setImmediate(r));
  assert.equal(ctl.isPanelOwner(tm), false);
  await ctl.openPluginWindow(tm, 'TM');
  assert.equal(count, 1);
  release();
  await opening;
  assert.equal(ctl.isPanelOwner(tm), false);
  assert.equal(ctl.isPanelOwner('vtsuite-telecommand'), true);
  ctl.syncWindows({ ...base, windowRevision: 3 } as any);
  ctl.syncWindows(moved as any);
  assert.equal(ctl.isPanelOwner(tm), true);
  ctl.dispose();
});

test('child needs its own heartbeat and never mounts another plugin', async () => {
  const moved = { ...base, windows: [child], windowRevision: 2 };
  const ctl = controller(async () => moved, true);
  await ctl.refresh();
  assert.equal(ctl.isPanelOwner(tm), false);
  ctl.syncWindows(moved as any, true);
  assert.equal(ctl.isPanelOwner(tm), true);
  assert.equal(ctl.isPanelOwner('vtsuite-telecommand'), false);
  const off = ctl.registerPanelGuard(tm, () => 'save first');
  const switched = { ...moved, modelRevision: 2, activeModelId: 'B' };
  ctl.syncWindows(switched as any, true);
  assert.equal(ctl.getSnapshot().selectedId, 'A');
  off();
  ctl.syncWindows(switched as any, true);
  assert.equal(ctl.getSnapshot().selectedId, 'B');
  ctl.windows.suspend();
  assert.equal(ctl.isPanelOwner(tm), false);
  ctl.syncWindows({ ...moved, backendInstanceId: 'new' } as any, true);
  assert.equal(ctl.windows.closed, true);
  ctl.dispose();
});

test('testing and run monitor move as a unit, launch failure restores main', async () => {
  const ctl = controller(async op => {
    if (op === 'window_open') throw new Error('missing browser');
    return base;
  });
  await ctl.refresh();
  await ctl.openPluginWindow(tm, 'TM');
  assert.equal(ctl.getSnapshot().error, 'missing browser');
  assert.equal(ctl.isPanelOwner(tm), true);
  ctl.syncWindows({ ...base, windows: [{ ...child, pluginId: 'vtsuite-testing-run' }], windowRevision: 1 } as any);
  assert.equal(ctl.isPanelOwner('vtsuite-testing'), false);
  assert.equal(ctl.isPanelOwner('vtsuite-testing-run'), false);
  ctl.dispose();
});

test('DSH desktop never opens the user browser, even when the helper fails', async () => {
  for (const browser of [{ location: { protocol: 'dsh-app:' } }, { location: { protocol: 'https:' }, dshDesktop: {} }]) {
    let popup = 0, mode;
    const ctl = controller(async (op, args) => {
      if (op === 'window_open') {
        mode = args.presentation;
        throw Error('missing helper');
      }
      return base;
    }, false, { ...browser, open: () => { popup++; } });
    await ctl.refresh();
    await ctl.openPluginWindow(tm, 'TM');
    assert.equal(mode, 'desktop');
    assert.equal(popup, 0);
    assert.equal(ctl.isPanelOwner(tm), true);
    ctl.dispose();
  }
});

test('blocked web popups leave ownership and all business state in the main page', async () => {
  let requests = 0;
  const ctl = controller(async op => {
    if (op === 'window_open') requests++;
    return base;
  }, false, { location: { protocol: 'https:' }, open: () => null });
  await ctl.refresh();
  await ctl.openPluginWindow(tm, 'TM');
  assert.equal(requests, 0);
  assert.equal(ctl.isPanelOwner(tm), true);
  assert.match(ctl.getSnapshot().error, /拦截/);
  ctl.dispose();
});

test('temporary navigation waits for an editor choice and is independent from ownership checks', () => {
  const ctl = controller(async () => base);
  const tc = 'vtsuite-telecommand';
  let pending: (() => void) | undefined;
  let visits = 0;
  const go = () => { ++visits; };
  const stop = ctl.beforePanelLeave(tc, action => { pending = action; });
  ctl.navigateFrom(tc, go);
  assert.equal(visits, 0);
  pending = undefined; // Cancel.
  ctl.navigateFrom(tm, go);
  assert.equal(visits, 1);
  ctl.navigateFrom(tc, go);
  assert.equal(visits, 1);
  (pending as (() => void) | undefined)?.();
  assert.equal(visits, 2);
  stop();
  ctl.navigateFrom(tc, go);
  assert.equal(visits, 3);
  ctl.dispose();
});

test('a twelve-second heartbeat gap suspends the window, a 26-second gap permanently expires its lease', async () => {
  const moved = { ...base, windows: [child], windowRevision: 2 };
  const ctl = controller(async () => moved, true);
  await ctl.refresh();
  ctl.syncWindows(moved as any, true);
  const ownership: boolean[] = [];
  ctl.subscribe(() => ownership.push(ctl.isPanelOwner(tm)));
  ctl.windows.checkLease(12_000);
  assert.equal(ctl.isPanelOwner(tm), false);
  ctl.syncWindows(moved as any, true);
  assert.equal(ctl.isPanelOwner(tm), true);
  assert.deepEqual(ownership, [false, true]);
  ctl.windows.checkLease(26_000);
  ctl.syncWindows(moved as any, true);
  assert.equal(ctl.isPanelOwner(tm), false);
  assert.equal(ctl.windows.closed, true);
  await assert.rejects(ctl.call('window_heartbeat', {}));
  ctl.dispose();
});

test('stale generations, catalog responses and foreign backends never publish mixed library state', async () => {
  let latest: any = base;
  const ctl = controller(async () => latest);
  await ctl.refresh();
  const observations: string[] = [];
  ctl.subscribe(() => {
    const {selectedId, models} = ctl.getSnapshot();
    observations.push(selectedId + ':' + models.map(m => m.id).join(''));
  });
  let resolve!: (value: unknown) => void;
  latest = new Promise(done => { resolve = done; });
  const pending = ctl.refresh();
  ctl.connectionChanged(false);
  latest = {...base,activeModelId:'B',models:[{id:'B'}],catalogRevision:'new',modelRevision:2,windowRevision:2};
  await ctl.connectionChanged(true);
  resolve({...base,models:[{id:'obsolete'}]});
  await pending;
  latest = {...latest,windowRevision:1,models:[{id:'outdated'}]};
  await ctl.refresh();
  latest = {...latest,backendInstanceId:'foreign',models:[{id:'foreign'}],windowRevision:3};
  await ctl.refresh();
  assert.equal(ctl.windows.closed, true);
  assert.equal(ctl.getSnapshot().selectedId, 'B');
  assert.deepEqual(ctl.getSnapshot().models.map(m => m.id), ['B']);
  assert.deepEqual([...new Set(observations)].sort(), ['A:AB','B:B']);
  ctl.dispose();
});

test('a lost testing window offers the full read-only draft outside its live status, with an adaptive recovery area', async () => {
  const {createElement} = await import('react');
  const {renderToStaticMarkup} = await import('react-dom/server');
  const {readFileSync} = await import('node:fs');
  const mod = {exports:{} as typeof import('../packages/vtsuite-library-ui/src/panel-ownership.js')};
  const source = buildSync({ entryPoints: ['packages/vtsuite-library-ui/src/panel-ownership.tsx'],
    bundle:true, format:'cjs', platform:'node', write:false, external:['react'] }).outputFiles[0].text;
  // Render a fixed store snapshot with no running client subscription.
  new Function('module','exports','require',source)(mod,mod.exports,(name:string)=> name==='react'
    ? {...load(name),useSyncExternalStore:(_subscribe:unknown,get:()=>unknown)=>get()} : load(name));
  const library = controller(async()=>base);
  const draft = JSON.stringify({text:'x'.repeat(32000),note:'<draft>'});
  library.windows.recovery = () => draft;
  library.freeze('窗口已失效');
  const render = (id:string) => renderToStaticMarkup(createElement(mod.exports.ownedPanel(library,id,()=>null)));
  for (const id of ['vtsuite-testing','vtsuite-testing-run']) {
    const html = render(id);
    assert.match(html,/role="status">窗口已失效<\/[^>]+>\s*<label class="vt-panel-recovery">/);
    assert.match(html,/<textarea [^>]*readonly/i);
    assert.ok(html.includes('x'.repeat(32000)) && html.includes('&lt;draft&gt;'));
  }
  assert.doesNotMatch(render(tm),/textarea/);
  library.dispose();
  const css = readFileSync('packages/vtsuite-library-ui/src/styles.css','utf8');
  assert.match(css,/\.vt-panel-away\s*\{[^}]*overflow:\s*auto/);
  assert.match(css,/\.vt-panel-recovery\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css,/\.vt-panel-recovery textarea\s*\{[^}]*width:\s*100%[^}]*resize:\s*vertical/);
  assert.match(css,/\.vt-catalog-info dd\[role="alert"\]\s*\{[^}]*--dsw-alias-state-warn-label/);
});
