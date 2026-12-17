import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import type { TmCall } from '../packages/vtsuite-telemetry-ui/src/remote.js';

const idle = { status: 'OK', state: 'IDLE', activeResourceId: '' };
const ready = { status: 'OK', state: 'READY', activeResourceId: 'set-a', protocolVersion: 'v1' };
const protocol = { status: 'OK', resourceId: 'set-a', version: 'v1', definitions: [{ id: 'A' }] };
const dock = { primary: 'table', rightPages: ['chart'], activeRight: 'chart', detached: [], splitRatio: .66 };

function setup(owner = true, standalone = false) {
  let notify = () => {};
  const library = {
    getSnapshot: () => ({selectedId: 'model-a'}),
    isPanelOwner: (id: string) => owner && id === 'vtsuite-telemetry',
    subscribe: (listener: () => void) => { notify = listener; return () => { notify = () => {}; }; },
  } as unknown as LibraryController;
  const calls: string[] = [];
  const runtime = { status: async () => ready as typeof idle, dock };
  const call: TmCall = async (op, args) => {
    const method = op === 'api' ? String(args.method) : op;
    calls.push(method);
    if (method === 'tm.runtime.status') return runtime.status();
    if (method === 'tm.protocol.snapshot' || method === 'tm.protocol.open') return protocol;
    if (method === 'tm.preferences.get') return { status: 'OK',
      preferences: { workspaceDock: runtime.dock, workspaceView: { resourceId: 'set-a' } } };
    if (method === 'tm.preferences.update') runtime.dock = (args.preferences as any).workspaceDock;
    if (method === 'tm.page.list') return { status: 'OK', pages: ['table', 'chart'].map(id => ({ id, saved: true, revision: '1' })) };
    return {status: 'OK'};
  };
  const controller = new TelemetryController(library, call, standalone);
  return { controller, runtime, calls, setOwner(value: boolean) { owner = value; notify(); } };
}

test('telemetry waits for ownership, reads the live snapshot and restores saved split layout on handoff', async t => {
  const { controller, calls, setOwner, runtime } = setup(false, true);
  t.after(() => controller.dispose());
  await controller.refresh();
  await controller.poll();
  controller.saveWorkspaceDock(dock);
  assert.deepEqual(calls, []);
  setOwner(true);
  await setImmediate();
  assert.equal(controller.getSnapshot().protocol?.resourceId, 'set-a');
  assert.equal(controller.getSnapshot().page, 'table');
  assert.deepEqual(controller.getSnapshot().workspaceDock, dock);
  controller.saveWorkspaceDock({ ...dock, splitRatio: .32 });
  controller.saveWorkspaceDock({ ...dock, splitRatio: .42 });
  await controller.flushPreferences();
  assert.equal(runtime.dock.splitRatio, .42);
  assert.equal(controller.windowGuard(), undefined);
  setOwner(false);
  calls.length = 0;
  await controller.poll();
  controller.saveWorkspaceDock(dock);
  assert.deepEqual(calls, []);
  runtime.dock = { ...dock, splitRatio: .38 };
  runtime.status = async () => idle;
  setOwner(true);
  assert.equal(controller.getSnapshot().protocol, undefined, 'no stale protocol during the handoff');
  await setImmediate();
  assert.equal(controller.getSnapshot().protocol, undefined);
  assert.equal(controller.getSnapshot().workspaceDock?.splitRatio, .38);
  assert.equal(controller.getSnapshot().page, 'table');
  controller.dispose();
  assert.equal(calls.some(method => /protocol\.(open|close)|disconnect|stop/.test(method)), false);
});

test('a late response from the previous telemetry window cannot override the new view', async t => {
  const { controller, calls, setOwner, runtime } = setup();
  t.after(() => controller.dispose());
  let finish!: (value: typeof idle) => void;
  runtime.status = () => new Promise(resolve => { finish = resolve; });
  const pending = controller.poll();
  await setImmediate();
  setOwner(false);
  runtime.status = async () => idle;
  setOwner(true);
  await setImmediate();
  finish(ready);
  await pending;
  assert.equal(controller.getSnapshot().status?.state, 'IDLE');
  assert.equal(calls.includes('tm.protocol.snapshot'), false);
  assert.equal(calls.includes('tm.protocol.open'), false);
});

test('remote unload clears live samples, preserves unsaved protocol edits and never closes collection', async t => {
  for (const inline of [true, false]) {
    const { controller, calls, runtime } = setup();
    t.after(() => controller.dispose());
    runtime.status = async () => idle;
    controller.patch({protocol, definitions: protocol.definitions, values: { A: { rawValue: 1 } },
      dirty: inline, workspaceDockLoaded: true, selected: ['A'], plotStreams: { P: { samples: [] } } });
    if (!inline) {
      assert.equal(controller.beginNewProtocolDraft(), true);
      controller.operate({ kind: 'insert', index: 0, definition: { id: 'B', name: '未保存' } });
    }
    assert.match(controller.windowGuard()!, /草稿/);
    await controller.poll();
    const state = controller.getSnapshot();
    assert.equal(state.protocol, undefined);
    assert.deepEqual(state.values, {});
    assert.deepEqual(state.selected, []);
    assert.deepEqual(state.plotStreams, {});
    assert.equal(state.editor?.dirty, true);
    assert.equal(state.editor?.definitions[0].id, inline ? 'A' : 'B');
    assert.match(controller.windowGuard()!, /草稿/);
    assert.equal(calls.some(method => /protocol\.(open|close)|disconnect|stop/.test(method)), false);
  }
});

test('the first main-window heartbeat still restores its saved workspace once', async t => {
  const { controller, calls, setOwner, runtime } = setup(false);
  t.after(() => controller.dispose());
  runtime.status = async () => idle;
  setOwner(true);
  await setImmediate();
  assert.equal(controller.getSnapshot().protocol?.resourceId, 'set-a');
  setOwner(false);
  setOwner(true);
  assert.equal(controller.getSnapshot().protocol, undefined, 'no stale protocol during the handoff');
  await setImmediate();
  assert.equal(controller.getSnapshot().protocol, undefined);
  assert.equal(calls.filter(method => method === 'tm.protocol.open').length, 1);
});
