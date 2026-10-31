import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

test('a model communication revision invalidates old command previews and pending review dialogs', () => {
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  let snapshot: any = { selectedId: 'model-a', communicationRevisionByModel: { 'model-a': 'rev-1' } };
  const listeners = new Set<() => void>();
  const library = { subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); }, getSnapshot: () => snapshot };
  const controller = new TelecommandController(library as any, (async () => ({ status: 'OK' })) as any);
  try {
    controller.patch({ preview: { status: 'OK', transport: { revision: 'rev-1' } } as any, previewStale: false,
      modal: { kind: 'send', request: { requestId: 'request-a', state: 'PENDING_AUTH' }, checked: false } });
    snapshot = { ...snapshot, communicationRevisionByModel: { 'model-a': 'rev-2' } };
    for (const listener of listeners) listener();
    const state = controller.getSnapshot();
    assert.equal(state.previewStale, true);
    assert.equal(state.modal, null);
    assert.match(state.notice, /通信接口已变化/);

    controller.patch({ preview: { status: 'OK', transport: { revision: 'rev-2' } } as any, previewStale: false });
    snapshot = { ...snapshot, communicationRevisionByModel: { 'model-a': 'rev-2' } };
    for (const listener of listeners) listener();
    assert.equal(controller.getSnapshot().previewStale, false, 'opening settings without changing configuration keeps an up-to-date preview valid');
  } finally {
    void controller.dispose();
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});
