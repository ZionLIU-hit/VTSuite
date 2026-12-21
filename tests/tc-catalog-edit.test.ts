import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { catalogDraft, catalogEditArgs, catalogEditRoute, catalogFrames, openCatalogEdit, saveCatalogEdit, type CatalogEdit } from '../packages/vtsuite-telecommand-ui/src/catalog-edit.js';
import { resourceMenuItems } from '../packages/vtsuite-telecommand-ui/src/resource-menus.js';
import { pendingBin, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';

const route: PendingRoute = { interfaceId: 'i', interfaceName: 'sample', targetType: 'standard', revision: 'r',
  mode: 'simulation', enabled: true, host: 'example.invalid', port: 1234 };
const original: CatalogEdit['original'] = { resourceId: 'bin', revision: 'v1', name: 'sample', hex: '0002',
  commandCode: '7', targetType: 'standard', payloadSemantics: 'command_payload', isB: true,
  node: 'VXWORK', defaultInterfaceId: '' };

test('only one catalog entry is editable, with compatible routes and complete spreadsheet bytes', () => {
  assert.ok(resourceMenuItems('bin-file').some(r => r.id === 'bin-edit'));
  assert.ok(!resourceMenuItems('bin-files').some(r => r.id === 'bin-edit'));
  const edit: CatalogEdit = { model: 'm', original, saved: () => {}, routes: [
    route, { ...route, enabled: false }, { ...route, deleted: true }, { ...route, targetType: 'dynamics', interfaceId: 'd' },
    { ...route, completeDatagramOnly: true }, { ...route, revision: '' },
  ] };
  const draft = (patch: Partial<typeof original>) => catalogDraft(edit, { ...original, ...patch });
  assert.deepEqual(draft({}).options, [route, edit.routes[3]]);
  assert.equal(draft({ hex: '00 02' }).dirty, false);
  assert.equal(draft({ hex: ' 00 aB\n  09' }).hex, '00AB09');
  assert.equal(draft({ hex: 'a0'.repeat(16383) }).issue, '');
  for (const hex of ['00 1', '000x', '', '  ', 'aa'.repeat(16384)]) assert.ok(draft({ hex }).issue);
  for (const name of [' ', 'a'.repeat(161), 'a\rb']) assert.ok(draft({ name }).issue);
  assert.ok(draft({ node: 'other' }).issue);
  assert.ok(draft({ defaultInterfaceId: 'missing' }).issue);
  const plain = { ...edit, original: { ...original, isB: false, node: '' } };
  const data = catalogDraft(plain, { ...original, hex: 'aa'.repeat(65535) });
  assert.equal(data.node, '');
  assert.equal(data.issue, '');
  assert.ok(catalogDraft(plain, { ...original, hex: 'aa'.repeat(65536) }).issue);
});

test('edit binds a single revision, clears prior view and route, never rewrites staged entries or dispatches', async t => {
  let model='m', notify = () => {}, clearCount = 0;
  const calls: any[] = [];
  const c = new TelecommandController({ getSnapshot: () => ({ selectedId: model }),
    subscribe: (fn: () => void) => { notify = fn; return () => {}; } } as any, async (op, args) => {
    calls.push({ op, ...args });
    return args.action === 'open' ? { status: 'OK', ...original } : { status: 'OK', resourceId: original.resourceId };
  });
  t.after(() => c.dispose());
  const queued = pendingBin(model, original.resourceId, { status: 'OK', file: { name: 'queued', size: 2 },
    resourceId: original.resourceId, payloadHash: 'old', metadata: { targetType: 'standard', payloadSemantics: 'command_payload' } });
  c.patch({ pending: [queued], binId: 'bin', binVerifiedHash: 'old', binHex: { status: 'OK', hex: '00' } });
  await openCatalogEdit(c, model, 'bin', [route], () => clearCount++);
  const edit: CatalogEdit = c.getSnapshot().modal!.edit;
  const updated = { name: ' revised ', hex: '00 af', node: 'VXWORKBB', defaultInterfaceId: 'i' };
  await saveCatalogEdit(c, edit, { ...updated, hex: 'gg' });
  model = 'm2'; notify();
  await saveCatalogEdit(c, edit, updated);
  assert.equal(calls.length, 1);
  model = 'm'; notify();
  await Promise.all([saveCatalogEdit(c, edit, updated), saveCatalogEdit(c, edit, updated)]);
  assert.deepEqual(calls, [
    { op:'catalog_edit', action: 'open', modelId: 'm', resourceId: 'bin' },
    { op:'catalog_edit', action:'save', modelId: 'm', revision:'v1', resourceId:'bin', name:'revised', hex:'00AF',
      node: 'VXWORKBB', defaultInterfaceId: 'i', interfaceRevision: 'r' },
  ]);
  assert.equal(clearCount, 1);
  const state = c.getSnapshot();
  assert.equal(state.catalogRevision, 1);
  assert.equal(state.pending[0], queued);
  assert.equal(state.binVerifiedHash, undefined);
  assert.equal(state.binHex, undefined);
  assert.equal(state.modal, null);
  assert.match(state.notice, /待发区/);
});

test('failed save retains the draft, can clear the default without changing source node', async t => {
  const c = new TelecommandController({ getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} } as any,
    async (_op, args) => {
      if (args.action === 'open') return { status: 'OK', ...original, defaultInterfaceId:'i' };
      assert.equal(args.interfaceRevision, '');
      assert.equal(args.defaultInterfaceId, '');
      assert.equal(args.node, original.node);
      throw Error('RESOURCE_CHANGED');
    });
  t.after(() => c.dispose());
  await openCatalogEdit(c, 'm', 'bin', [route], () => assert.fail());
  const modal=c.getSnapshot().modal!;
  await saveCatalogEdit(c, modal.edit, original);
  assert.equal(c.getSnapshot().modal, modal);
  assert.equal(c.getSnapshot().catalogRevision, 0);
  assert.match(c.getSnapshot().error, /RESOURCE_CHANGED/);
});

test('ordinary BINs inherit control defaults without copying them into the command', () => {
  const raw = { ...original, node: '', isB: false };
  const defaults = { function_id: 111, interface_id: 222, unit_id: 0 };
  const control = { ...route, standardEnvelope: 'sunwise_control', controlNode: 'VXWORK',
    wrapStandard: true, controlSplit994: true };
  const edit: CatalogEdit = { original: raw, model: 'm', routes: [control], saved() {} };
  const picked = { ...raw, defaultInterfaceId: 'i' };
  const missing = catalogDraft(edit, picked);
  assert.deepEqual(missing.options, [control]);
  assert.match(missing.issue, /主控 EB90.*功能号、接口号和部件号.*未配置默认参数/);
  const direct = { ...route, wrapStandard: false, controlNode: 'VXWORK' };
  for (const payloadSemantics of ['command_payload', 'full_datagram']) {
    const plain = { ...raw, payloadSemantics };
    const draft = catalogDraft({ ...edit, original: plain }, { ...plain, defaultInterfaceId: 'i' }, [direct]);
    assert.equal(draft.issue, '');
    assert.equal(draft.selected, direct);
    assert.equal(draft.control, undefined);
  }
  const inherited = catalogDraft(edit, picked, [{ ...control, controlDefaults: defaults }]);
  assert.equal(inherited.issue, '');
  assert.equal(inherited.control, undefined);
  assert.equal(inherited.controlChanged, false);
  assert.equal(catalogDraft(edit, { ...picked, control: { function_id: '0', interface_id: '1', unit_id: '2' } }).issue, '');
  const full = { ...raw, payloadSemantics: 'full_datagram' };
  assert.deepEqual(catalogDraft({ ...edit, original: full }, full).options, []);
  assert.deepEqual(catalogDraft(edit, picked, [{ ...control, controlNode: 'bad' }]).options, []);
  assert.equal(catalogDraft(edit, picked, [{ ...route, standardEnvelope: 'zlq_eb90', wrapStandard: true }]).issue, '');
  assert.ok(!resourceMenuItems('bin-file').some(item => item.id === 'bin-settings'));
});

test('a missing main-control binding never reaches a save request', async t => {
  const raw = { ...original, node: '', isB: false };
  const c = new TelecommandController({ getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} } as any,
    async (_op, args) => {
      assert.equal(args.action, 'open');
      return { status: 'OK', ...raw };
    });
  t.after(() => c.dispose());
  await openCatalogEdit(c, 'm', 'bin', [{ ...route, standardEnvelope: 'sunwise_control', controlNode: 'VXWORK',
    wrapStandard: true, controlSplit994: true }], () => assert.fail());
  const modal = c.getSnapshot().modal!;
  await saveCatalogEdit(c, modal.edit, { ...raw, defaultInterfaceId: 'i' });
  assert.equal(c.getSnapshot().modal, modal);
  assert.equal(c.getSnapshot().catalogRevision, 0);
  assert.equal(c.getSnapshot().error, '');
});

test('merged BIN editor preserves source metadata and allows cross-target interfaces', () => {
  const edit: CatalogEdit = { model: 'm', saved() {}, original: { ...original, node: '', isB: false, editableMetadata: true,
    category: 'old' }, routes: [route, { ...route, targetType: 'dynamics', interfaceId: 'd' }] };
  const draft = (patch: Partial<typeof edit.original>) => catalogDraft(edit, { ...edit.original, ...patch });
  assert.equal(draft({ commandCode: ' 7 ', category: ' old ' }).dirty, false);
  assert.deepEqual(draft({ commandCode: ' bz2001 ', category: ' ' }).metadata, { commandCode: 'BZ2001', category: '' });
  for (const patch of [{ commandCode: 'X Y' }, { commandCode: 'x'.repeat(49) }, { category: 'x'.repeat(65) },
    { category: 'x\ny' }, { payloadSemantics: 'x' }]) assert.ok(draft(patch).issue);
  assert.equal(draft({ targetType: 'dynamics', defaultInterfaceId: 'i' }).issue, '');
  const changed = draft({ targetType: 'dynamics', payloadSemantics: 'full_datagram', defaultInterfaceId: 'd' });
  assert.equal(changed.issue, '');
  assert.deepEqual(changed.options, edit.routes);
  assert.deepEqual(catalogEditArgs(edit, changed), { resourceId: 'bin', revision: 'v1', name: 'sample', hex: '0002',
    node: '', payloadSemantics: 'full_datagram', defaultInterfaceId: 'd', interfaceRevision: 'r' });
  const controlled = draft({ payloadSemantics: 'full_datagram', control: { function_id: '0', interface_id: '0', unit_id: '0' } });
  assert.match(controlled.issue, /取消本条覆盖/);
  const locked = catalogDraft({ ...edit, original }, { ...original, commandCode: 'xxx', category: 'changed',
    payloadSemantics: 'full_datagram' });
  assert.deepEqual(locked.metadata, {});
  assert.equal(locked.dirty, false);
  const managed = catalogDraft({ ...edit, original: { ...edit.original, managedArtifact: true } },
    { ...edit.original, commandCode: 'G1', category: 'new', payloadSemantics: 'full_datagram' });
  assert.deepEqual(managed.metadata, { commandCode: 'G1', category: 'new' });
  assert.equal(managed.targetType, 'standard');
  assert.equal(managed.payloadSemantics, 'command_payload');
});

test('preview resolves group settings without pinning them when saved and checks frame boundaries', () => {
  const edit: CatalogEdit = { model: 'm', saved() {}, original: { ...original, node: '', isB: false }, routes: [route] };
  const draft = catalogDraft(edit, { ...edit.original, name: 'new' });
  const assigned = catalogEditRoute(draft, edit.routes, [
    { node: '', targetType: 'standard', payloadSemantics: 'command_payload', interfaceId: 'i' }]);
  assert.equal(assigned.assignment, '分组');
  assert.equal(catalogEditArgs(edit, draft, assigned.route).defaultInterfaceId, 'i');
  assert.equal(catalogEditArgs(edit, draft).defaultInterfaceId, '');
  const frame = { status: 'OK', resourceId: 'bin', hex: 'EB90001104', datagramSizes: [2, 3] };
  assert.deepEqual(catalogFrames(frame, 'bin'), ['EB 90', '00 11 04']);
  for (const patch of [{ resourceId: 'other' }, { hex: 'EB 90' }, { hex: 'invalid' }, { datagramSizes: [0, 5] },
    { datagramSizes: [] }, { datagramSizes: [2] }]) assert.throws(() => catalogFrames({ ...frame, ...patch }, 'bin'));
});
