import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

const library = {
  subscribe: () => () => {},
  getSnapshot: () => ({ selectedId: 'model', models: [{ id: 'model' }], sources: [] }),
} as unknown as LibraryController;
const field = { name: '字段', streamPosition: 0, streamBit: 7, bitWidth: 8, declaredLength: 1, dataType: 'UInt8' };

test('cancel on an empty telemetry editor discards the provisional row and keeps a pristine draft', t => {
  const tm = new TelemetryController(library, async () => ({ status: 'OK' }));
  t.after(() => tm.dispose());
  assert.ok(tm.beginNewProtocolDraft());
  const before = tm.getSnapshot().editor;
  tm.beginFieldInsert(0, field);
  assert.equal(tm.getSnapshot().modal?.definition.id, 'TMK001');
  assert.equal(tm.getSnapshot().editor, before);
  tm.patch({ modal: null });
  assert.equal(tm.editorState().definitions.length, 0);
  assert.equal(tm.editorState().dirty, false);
  tm.closeEditor();
  assert.equal(tm.getSnapshot().modal, null);
  assert.equal(tm.getSnapshot().editor, undefined);
});

test('linked telemetry changes are applied exactly once on confirmation, never on cancel or failed edits', t => {
  const tm = new TelemetryController(library, async () => ({ status: 'OK' }));
  t.after(() => tm.dispose());
  assert.ok(tm.beginNewProtocolDraft());
  tm.patch({ autoUpdateFollowing: true });
  tm.patchEditor({ definitions: [{ ...field, id: 'TMK001' }, { ...field, id: 'TMK002', streamPosition: 1 }] });
  const before = structuredClone(tm.getSnapshot().editor);
  tm.beginFieldInsert(1, { ...field, streamPosition: 1 });
  assert.equal(tm.getSnapshot().modal?.definition.id, 'TMK002');
  tm.patch({ modal: null });
  assert.deepEqual(tm.getSnapshot().editor, before);
  tm.beginFieldInsert(1, { ...field, streamPosition: 1 });
  const dialog = tm.getSnapshot().modal!;
  tm.confirmField({ ...dialog.definition, id: ' ' });
  assert.match(tm.getSnapshot().error, /ID/);
  assert.equal(tm.getSnapshot().modal, dialog);
  assert.deepEqual(tm.getSnapshot().editor, before);
  tm.confirmField({ ...dialog.definition, name: '新参数', declaredLength: 2, bitWidth: 16, dataType: 'UInt16' });
  assert.equal(tm.getSnapshot().modal, null);
  assert.equal(tm.getSnapshot().error, '');
  assert.deepEqual(tm.editorState().definitions.map(row => [row.id, row.streamPosition]),
    [['TMK001', 0], ['TMK002', 1], ['TMK003', 3]]);
  const editor = tm.getSnapshot().editor;
  tm.patch({ modal: { kind: 'field', index: 0, definition: field } });
  tm.confirmField({ ...field, id: 'TMK003' });
  assert.match(tm.getSnapshot().error, /重复/);
  assert.equal(tm.getSnapshot().modal?.kind, 'field');
  assert.equal(tm.getSnapshot().editor, editor);
  tm.confirmField({ ...field, id: 'TMK001', name: '改名' });
  assert.equal(tm.editorState().definitions[0].name, '改名');
  assert.equal(tm.getSnapshot().modal, null);
});

test('new and cloned command editors select the normalized draft ID and clear previous values and preview', async t => {
  const tc = new TelecommandController(library, async () => ({ status: 'OK' }));
  t.after(() => tc.dispose());
  const protocolDraft = createProtocolDraft({ commands: [], resourceId: 'demo', version: 'v1' });
  tc.patch({ protocolDraft, protocol: { status: 'OK', resourceId: 'demo' } });
  const definition = { command_id: '  TC_001 ', name: 'Example', parameters: [{ name: 'foo', input_type: 'uint08' }] };
  for (const id of ['TC_001', 'TC_002']) {
    tc.patch({ preview: { status: 'OK', hex: 'AB' }, values: { foo: '99' }, fieldQuery: 'stale' });
    if (id === 'TC_001') await tc.createCommand(definition);
    else await tc.cloneCommand('TC_001', ' TC_002 ', '副本');
    const state = tc.getSnapshot();
    assert.equal(state.error, '');
    assert.equal(state.commandId, id);
    assert.equal(state.definition?.command_id, id);
    assert.deepEqual(state.selectedCommandIds, [id]);
    assert.equal(state.fields[0].fieldId, state.fieldIdsByCommand[id][0]);
    assert.equal(state.preview, undefined);
    assert.deepEqual(state.values, {});
    assert.equal(state.fieldQuery, '');
  }
  const draft = tc.getSnapshot().protocolDraft;
  for (const id of ['   ', ' tc_001 ']) {
    await tc.createCommand({ ...definition, command_id: id });
    assert.match(tc.getSnapshot().error, /不能为空或重复/);
    await tc.cloneCommand('TC_001', id, '副本');
    assert.match(tc.getSnapshot().error, /未使用/);
    assert.equal(tc.getSnapshot().protocolDraft, draft);
  }
});
