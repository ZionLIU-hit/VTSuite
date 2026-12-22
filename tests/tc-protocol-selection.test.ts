import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { protocolSelection } from '../packages/vtsuite-telecommand-ui/src/protocol-selection.js';
import type { NativeModelScope } from '../packages/vtsuite-runtime-host/src/access.js';

async function fixture(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'vt-selection-'));
  const catalog = path.join(root, 'catalog.json');
  const signal = new AbortController().signal;
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources: NativeModelScope['sources'] = ['A','B'].flatMap(modelId => ['file','directory'].map(type => ({
    id: modelId + type, modelId, displayName: 'protocol', category: '', type: type as 'file' | 'directory',
    resourceKind: 'tc_protocol' as const, absolutePath: path.join(root, modelId, type),
  })));
  const scope = (modelId: string): NativeModelScope => ({
    modelId, sources: sources.filter(s => s.modelId === modelId), actor: { kind: 'ui' },
  });
  const A = resourceId('Afile', ''), B = resourceId('Bfile', '');
  const next = resourceId('Adirectory', 'nested/template.json');
  const shared = { selectedId: 'A', sources, queued: '', fail: '', version: '1', pages: 0,
    wait: undefined as Promise<void> | undefined, loading: () => {} };
  const listeners = new Set<() => void>();
  const select = (id: string) => { shared.selectedId = id; for (const cb of listeners) cb(); };
  const client = () => {
    const ctl = new TelecommandController({
      getSnapshot: () => shared, subscribe: (cb: () => void) => {
        listeners.add(cb); return () => listeners.delete(cb);
      },
      isPanelOwner: () => true, windowContext: () => ({ clientId: 'demo' }), refresh: async () => {},
    } as any, async (op, args) => {
      if (op === 'protocol_selection') {
        const selection = await protocolSelection(catalog, scope(String(args.modelId)), args, signal, () => {});
        if (args.action === 'read' && shared.wait) { shared.loading(); await shared.wait; }
        return selection;
      }
      if (op === 'vtc_catalog') {
        if (shared.fail === 'bins') throw Error('missing directory');
        const protocolId = shared.queued; shared.queued = '';
        if (protocolId) return { status: 'OK', loaded: { count: 1 }, protocolId };
      }
      if (op === 'synchronize') return { status: 'OK', revision: 1, sourceRevision: '1' };
      if (args.method === 'tc.protocol.open') {
        return { status: 'OK', resourceId: args.protocolResourceId, version: shared.version };
      }
      if (args.method === 'tc.protocol.snapshot') {
        shared.pages++;
        if (args.protocolResourceId === shared.fail) throw new Error('file missing');
        const command_id = 'TEST' + String(args.offset);
        return { status: 'OK', version: shared.version, nextOffset: args.offset ? null : 1,
          commands: [{ command_id, name: command_id, parameters: [] }] };
      }
      if (String(args.method).includes('send')) throw Error('No send is permitted during restore');
      return { status: 'OK', items: [], total: 0 };
    });
    t.after(() => ctl.dispose());
    return ctl;
  };
  return { A, B, next, shared, select, client, catalog, scope, signal };
}

test('fresh controller reopens all pages of the saved file at its current version without reimporting or sending', async t => {
  const { client, A, shared } = await fixture(t);
  const first = client();
  await first.openProtocol(A);
  await first.dispose();
  shared.version = '2';
  const second = client();
  await second.setProtocolPanel('A');
  assert.equal(second.getSnapshot().protocol?.resourceId, A);
  assert.equal(second.getSnapshot().protocol?.version, '2');
  assert.equal(second.getSnapshot().commandTotal, 2);
  assert.equal(second.getSnapshot().page, 'catalog');
  assert.equal(second.getSnapshot().pending.length, 0);
  await second.synchronizeResources();
  assert.equal(shared.pages, 4);
});

test('selection follows the model and window, including explicit unload and directory members', async t => {
  const { client, A, B, next, select } = await fixture(t);
  const first = client();
  await first.openProtocol(A);
  select('B');
  await first.setProtocolPanel('B');
  assert.equal(first.getSnapshot().protocol, undefined);
  await first.openProtocol(B);
  select('A');
  await first.setProtocolPanel('A');
  assert.equal(first.getSnapshot().protocol?.resourceId, A);
  await first.setProtocolPanel('');
  const other = client();
  await other.setProtocolPanel('A');
  await other.openProtocol(next);
  await other.setProtocolPanel('');
  await first.setProtocolPanel('A');
  assert.equal(first.getSnapshot().protocol?.resourceId, next);
  await first.setProtocolPanel('');
  await other.closeProtocol();
  await first.setProtocolPanel('A');
  assert.equal(first.getSnapshot().protocol, undefined);
  const reboot = client();
  await reboot.setProtocolPanel('A');
  assert.equal(reboot.getSnapshot().protocol, undefined);
  select('B');
  await reboot.setProtocolPanel('B');
  assert.equal(reboot.getSnapshot().protocol?.resourceId, B);
});

test('a failed open cannot overwrite a prior selection and a moved source cannot silently replace it', async t => {
  const { client, A, next, shared } = await fixture(t);
  const ctl = client();
  await ctl.openProtocol(A);
  shared.fail = next;
  await ctl.openProtocol(next);
  assert.equal(ctl.getSnapshot().protocol?.resourceId, A);
  const restarted = client();
  await restarted.setProtocolPanel('A');
  assert.equal(restarted.getSnapshot().protocol?.resourceId, A);
  shared.sources[0].absolutePath += '-other';
  const changed = client();
  await changed.setProtocolPanel('A');
  assert.equal(changed.getSnapshot().protocol, undefined);
  assert.match(changed.getSnapshot().error, /重新选择/);
});

test('a delayed restore cannot override a newer manual selection', async t => {
  const { client, A, next, shared } = await fixture(t);
  await client().openProtocol(A);
  let release!: () => void;
  const started = new Promise<void>(resolve => { shared.loading = resolve; });
  shared.wait = new Promise<void>(resolve => { release = resolve; });
  const ctl = client();
  const opening = ctl.setProtocolPanel('A');
  await started;
  await ctl.openProtocol(next);
  release();
  await opening;
  assert.equal(ctl.getSnapshot().protocol?.resourceId, next);
});

test('newly queued VTC import wins once and becomes the durable selection', async t => {
  const { client, A, next, shared } = await fixture(t);
  await client().openProtocol(A);
  shared.sources.push({ ...shared.sources[1], id: 'a-library', resourceKind: 'command_library' });
  shared.queued = next;
  await client().setProtocolPanel('A');
  const restored = client();
  await restored.setProtocolPanel('A');
  assert.equal(restored.getSnapshot().protocol?.resourceId, next);
});

test('store rejects other models and validates ownership again before replacing the saved selection', async t => {
  const { catalog, scope, signal, A, B, next } = await fixture(t);
  const save = (id: string, owner = () => {}) => protocolSelection(catalog, scope('A'), { action: 'save', resourceId: id }, signal, owner);
  await save(A);
  await assert.rejects(save(B), /当前型号/);
  let calls = 0;
  await assert.rejects(save(next, () => { if (++calls === 2) throw Error('ownership lost'); }), /ownership lost/);
  const selected = await protocolSelection(catalog, scope('A'), { action: 'read' }, signal, () => {});
  assert.equal(selected.resourceId, A);
});

test('missing BIN directory does not prevent restoring a separate protocol file', async t => {
  const { client, A, shared } = await fixture(t);
  await client().openProtocol(A);
  shared.sources.push({ ...shared.sources[1], id: 'a-library', resourceKind: 'command_library' });
  shared.fail = 'bins';
  const ctl = client();
  await ctl.setProtocolPanel('A');
  assert.equal(ctl.getSnapshot().protocol?.resourceId, A);
  assert.match(ctl.getSnapshot().error, /指令目录/);
});

test('missing protocol reports once, without falling back to a different registered file', async t => {
  const { client, A, shared } = await fixture(t);
  await client().openProtocol(A);
  shared.fail = A;
  const ctl = client();
  await ctl.setProtocolPanel('A');
  const n = shared.pages;
  await ctl.synchronizeResources();
  assert.equal(shared.pages, n);
  assert.equal(ctl.getSnapshot().protocol, undefined);
  assert.match(ctl.getSnapshot().error, /恢复遥控协议库失败/);
});

test('switching away and returning to a dirty protocol keeps its command, inputs and packet section', async t => {
  const { client, A, shared } = await fixture(t);
  const ctl = client();
  await ctl.setProtocolPanel('A');
  await ctl.openProtocol(A);
  await ctl.selectCommand('TEST0', true, 'edit');
  ctl.patch({ dirty: true, commandPatch: { name:'草稿', description:'input' }, packetSection:'checksum',
    commandQuery:'TEST', fieldQuery:'filter' });
  const previous = ctl.getSnapshot(), pages = shared.pages;
  await ctl.setProtocolPanel('');
  await ctl.setProtocolPanel('A');
  const current = ctl.getSnapshot();
  assert.equal(current.page, 'edit');
  assert.equal(current.commandId, 'TEST0');
  assert.equal(current.packetSection, 'checksum');
  assert.equal(current.commandQuery, 'TEST');
  assert.equal(current.fieldQuery, 'filter');
  assert.deepEqual(current.commandPatch, previous.commandPatch);
  assert.equal(shared.pages, pages);
  await ctl.selectCommand('TEST1', true, 'edit');
  assert.equal(ctl.getSnapshot().modal?.kind, 'unsaved');
  assert.equal(ctl.getSnapshot().commandId, 'TEST0');
});
