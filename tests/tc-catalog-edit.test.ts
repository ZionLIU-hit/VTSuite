import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { catalogDraft, openCatalogEdit, saveCatalogEdit, type CatalogEdit } from '../packages/vtsuite-telecommand-ui/src/catalog-edit.js';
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
    route, { ...route, enabled: false }, { ...route, deleted: true }, { ...route, targetType: 'dynamics' },
    { ...route, completeDatagramOnly: true }, { ...route, revision: '' },
  ] };
  const draft = (patch: Partial<typeof original>) => catalogDraft(edit, { ...original, ...patch });
  assert.deepEqual(draft({}).options, [route]);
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
