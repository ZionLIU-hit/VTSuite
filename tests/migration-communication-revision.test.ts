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

test('control sources without a standard transport keep their HEX across polls, and expire once per real edit', async () => {
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const snapshot = { selectedId: 'm', communicationRevisionByModel: {} as Record<string, string> };
  let notify!: () => void;
  const library = { subscribe: (fn: () => void) => { notify = fn; return () => {}; }, getSnapshot: () => snapshot };
  let revision = 'r1';
  const controller = new TelecommandController(library as any, async (op, args) => {
    if (op !== 'api' || args.method !== 'tc.interface.list') throw new Error('unexpected RPC');
    return { status: 'OK', revision, interfaces: [{ targetType: 'standard', configuration: { revision } }] };
  });
  // TcCommands::previewJson removes transport for control payloads. The node
  // is resolved later, independently of the default standard interface.
  const vtcControl = { node: 'VXWORKBB', function_id: 221, interface_id: 3, unit_id: 2, split_994: true };
  const preview = { status: 'OK', commandId: 'SW_72019FD4', protocolResourceId: 'p', protocolVersion: 'v1',
    targetType: 'standard', target: vtcControl.node, vtcNode: vtcControl.node, vtcControl,
    payloadSemantics: 'command_payload', hex: '00 01 02', totalBytes: 3 };
  try {
    controller.patch({ preview, previewStale: false });
    await controller.refreshCommunicationRevision();
    assert.equal(controller.getSnapshot().communicationRevision, 'r1');
    assert.equal(controller.getSnapshot().previewStale, false);
    assert.equal(controller.getSnapshot().notice, '');
    const first = controller.getSnapshot();
    snapshot.communicationRevisionByModel.m = 'r1';
    notify();
    for (let i = 0; i < 3; ++i) await controller.refreshCommunicationRevision();
    assert.equal(controller.getSnapshot(), first);
    revision = 'r2';
    await controller.refreshCommunicationRevision();
    assert.equal(controller.getSnapshot().previewStale, true);
    assert.match(controller.getSnapshot().notice, /通信接口已变化/);
    controller.patch({ preview: { ...preview }, previewStale: false, notice: '' });
    const next = controller.getSnapshot();
    snapshot.communicationRevisionByModel.m = 'r2';
    notify();
    await controller.refreshCommunicationRevision();
    assert.equal(controller.getSnapshot(), next, 'the same edit can be observed by polling and settings');
    const oldPoll = controller.refreshCommunicationRevision();
    snapshot.communicationRevisionByModel.m = 'r3';
    notify();
    assert.equal(controller.getSnapshot().previewStale, true);
    await oldPoll;
    assert.equal(controller.getSnapshot().communicationRevision, 'r3', 'an older poll cannot revert an edit');
    controller.patch({ preview: { ...preview, transport: { revision: 'r2' } }, previewStale: false });
    revision = 'r3';
    await controller.refreshCommunicationRevision();
    assert.equal(controller.getSnapshot().previewStale, true, 'an explicit transport revision mismatch still invalidates');
  } finally {
    await controller.dispose();
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});
