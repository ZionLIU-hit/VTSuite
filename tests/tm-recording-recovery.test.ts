import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import type { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { watchRecordingRecovery } from '../packages/vtsuite-telemetry-ui/src/recording-recovery.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';

function source(id: string, modelId: string, category = '试验数据', type = 'directory') {
  return { id, modelId, category, type, displayName: id, absolutePath: 'D:/fixture/' + id, exists: true };
}

test('recovery receives only the registered test directories for the selected UI model', async () => {
  const data = {
    models: [{ id: 'a' }, { id: 'b' }, { id: 'empty' }],
    sources: [source('one', 'a'), source('two', 'a'), source('other', 'b'),
      source('protocol', 'a', '遥测协议'), source('file', 'a', '试验数据', 'file')],
  };
  const library = { catalog: { load: async () => data } } as unknown as ConstructorParameters<typeof TelemetryService>[1];
  let calls = 0;
  const runtime = {
    policy: { load: async () => {} }, acquire: async () => async () => {}, status: () => ({ state: 'READY' }),
    call: async (method: string, args: Record<string, any>) => {
      calls++;
      assert.equal(method, 'tm.recording.recover');
      assert.deepEqual(Object.keys(args).sort(), ['modelId', 'scope']);
      assert.equal(args.modelId, 'a');
      assert.deepEqual(args.scope.actor, { kind: 'ui' });
      assert.deepEqual(args.scope.sources.map((s: { id: string }) => s.id), ['one', 'two']);
      return { status: 'OK', removed: 1, unlocked: 0 };
    },
  } as unknown as RuntimeManager;
  const service = new TelemetryService(runtime, library), signal = new AbortController().signal;
  assert.deepEqual(await service.recoverRecordings('a', signal), { status: 'OK', removed: 1, unlocked: 0 });
  assert.deepEqual(await service.recoverRecordings('empty', signal), { status: 'OK', removed: 0, unlocked: 0 });
  await assert.rejects(service.recoverRecordings('unknown', signal), { code: 'MODEL_NOT_FOUND' });
  await assert.rejects(service.forModel('tm.recording.recover', { modelId: 'a' }, signal), { code: 'METHOD_NOT_FOUND' });
  assert.equal(calls, 1);
  await service.dispose();
});

test('startup recovery follows model changes, ignores stale replies and refreshes only after changes', async () => {
  const state = { selectedId: 'a', loading: true, sources: [source('one', 'a'), source('two', 'b')] };
  let refreshes = 0, notify = () => {};
  const library = {
    getSnapshot: () => state,
    subscribe(fn: () => void) { notify = fn; return () => { notify = () => {}; }; },
    refresh: async () => { refreshes++; notify(); },
  } as unknown as LibraryController;
  const calls: { modelId: unknown; signal?: AbortSignal; finish: (removed: number, unlocked: number) => void }[] = [];
  const stop = watchRecordingRecovery(library, (operation, args, signal) => {
    assert.equal(operation, 'recover_recordings');
    return new Promise(resolve => calls.push({ modelId: args.modelId, signal, finish: (removed, unlocked) => resolve({ status: 'OK', removed, unlocked }) }));
  });
  assert.equal(calls.length, 0);
  state.loading = false;
  notify(); notify();
  assert.equal(calls.length, 1);
  state.selectedId = 'b';
  notify();
  assert.deepEqual(calls.map(call => call.modelId), ['a', 'b']);
  assert.equal(calls[0].signal?.aborted, true);
  calls[0].finish(1, 0);
  calls[1].finish(0, 0);
  await setImmediate();
  assert.equal(refreshes, 0);
  state.sources.push(source('extra', 'b'));
  notify();
  calls[2].finish(0, 1);
  await setImmediate();
  assert.equal(refreshes, 1);
  assert.equal(calls.length, 3);
  state.selectedId = 'a';
  notify();
  stop();
  assert.equal(calls[3].signal?.aborted, true);
  calls[3].finish(1, 0);
  await setImmediate();
  assert.equal(refreshes, 1);
});
