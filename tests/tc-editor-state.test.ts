import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { addCommand, commandChanges, createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';

function controllerFixture(call: (operation: string, args: Record<string, any>) => Promise<any> = async () => ({ status: 'OK' })) {
  const originalWindow = (globalThis as any).window; (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }), refresh: async () => {} };
  const instance = new TelecommandController(library as any, call as any);
  return { instance, restore() { if (originalWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = originalWindow; } };
}

test('event log review keeps the active telecommand page, draft and log settings', async () => {
  const calls: string[] = [];
  const f = controllerFixture(async (operation, args) => {
    calls.push(operation + ':' + args.method);
    return { status: 'OK', request: { requestId: args.requestId, state: 'LOCAL_UDP_WRITTEN' } };
  });
  const c = f.instance;
  try {
    const draft = createProtocolDraft({ resourceId: 'p', version: 'v1', commands: [] });
    c.patch({ protocolDraft: draft, eventsCollapsed: false, eventHeight: 280 });
    for (const page of ['edit', 'generate', 'scenes', 'split', 'catalog'] as const) {
      c.patch({ page, modal: null });
      await c.reviewRequest('existing-' + page);
      const state = c.getSnapshot();
      assert.equal(state.page, page);
      assert.equal(state.protocolDraft, draft);
      assert.equal(state.modal?.request?.requestId, 'existing-' + page);
      assert.equal(state.eventsCollapsed, false);
      assert.equal(state.eventHeight, 280);
    }
    assert.deepEqual(calls, Array(5).fill('api:tc.command.status'));
  } finally { await c.dispose(); f.restore(); }
});

test('Save As opens and binds the new protocol only after the save work finishes', async () => {
  const calls: Array<{ operation: string; method?: string; protocolResourceId?: string }> = [];
  const f = controllerFixture(async (operation, args) => {
    const method = operation === 'api' ? String(args.method) : undefined;
    calls.push({ operation, method, protocolResourceId: String(args.protocolResourceId ?? '') });
    if (method === 'tc.protocol.saveAs') return { status: 'OK', resourceId: 'copy-resource', version: 'v2' };
    if (method === 'tc.protocol.open') return { status: 'OK', resourceId: args.protocolResourceId, version: 'v2', categories: [], commandCount: 0 };
    if (method === 'tc.protocol.snapshot') return { status: 'OK', resourceId: args.protocolResourceId, version: 'v2', commands: [], categories: [], total: 0, nextOffset: null };
    if (method === 'tc.command.list') return { status: 'OK', commands: [], total: 0, nextOffset: null };
    return { status: 'OK' };
  });
  try {
    const draft = createProtocolDraft({ resourceId: 'source-resource', version: 'v1', commands: [{ command_id: 'A', name: 'A', parameters: [] }] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'source-resource', version: 'v1' }, protocolDraft: draft });
    await f.instance.saveAsProtocol('destination', 'copy.json');
    const saveIndex = calls.findIndex(call => call.method === 'tc.protocol.saveAs');
    const openIndex = calls.findIndex(call => call.method === 'tc.protocol.open' && call.protocolResourceId === 'copy-resource');
    assert.ok(saveIndex >= 0 && openIndex > saveIndex, 'the saved target is opened after the save request returns');
    assert.equal(f.instance.getSnapshot().protocol?.resourceId, 'copy-resource');
    assert.equal(f.instance.getSnapshot().busy, '');
  } finally { await f.instance.dispose(); f.restore(); }
});

test('a Save As target conflict leaves the original protocol bound and the confirmation available', async () => {
  const calls: string[] = [];
  const f = controllerFixture(async (operation, args) => {
    const method = operation === 'api' ? String(args.method) : '';
    calls.push(method);
    if (method === 'tc.protocol.saveAs') return { status: 'RESOURCE_EXISTS', message: 'target exists' };
    return { status: 'OK' };
  });
  try {
    const draft = createProtocolDraft({ resourceId: 'source-resource', version: 'v1', commands: [{ command_id: 'A', name: 'A', parameters: [] }] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'source-resource', version: 'v1' }, protocolDraft: draft,
      modal: { kind: 'save-as-overwrite' } });
    await f.instance.saveAsProtocol('destination', 'copy.json', true, 'old-target-version');
    assert.equal(f.instance.getSnapshot().protocol?.resourceId, 'source-resource');
    assert.equal(f.instance.getSnapshot().modal?.kind, 'save-as-overwrite');
    assert.equal(calls.includes('tc.protocol.open'), false, 'failed writes never switch the current binding');
  } finally { await f.instance.dispose(); f.restore(); }
});

test('opening a library from Model Library reaches the editor tab after unsaved changes are discarded', async () => {
  const f = controllerFixture(async (operation, args) => {
    const method = operation === 'api' ? String(args.method) : '';
    if (method === 'tc.protocol.open') return { status: 'OK', resourceId: args.protocolResourceId, version: 'other-v1', categories: [] };
    if (method === 'tc.protocol.snapshot') return { status: 'OK', resourceId: args.protocolResourceId, version: 'other-v1', commands: [], categories: [], total: 0, nextOffset: null };
    return { status: 'OK', commands: [], values: {}, bindings: [] };
  });
  try {
    const current = addCommand(createProtocolDraft({ resourceId: 'current-resource', version: 'current-v1', commands: [] }),
      { command_id: 'UNSAVED', name: 'Unsaved', parameters: [] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'current-resource', version: 'current-v1' },
      protocolDraft: current, dirty: true });
    await f.instance.openProtocol('other-resource', false, 'protocol', 'open', 'edit');
    assert.equal(f.instance.getSnapshot().modal?.next?.page, 'edit');
    await f.instance.afterUnsaved(f.instance.getSnapshot().modal!.next);
    assert.equal(f.instance.getSnapshot().protocol?.resourceId, 'other-resource');
    assert.equal(f.instance.getSnapshot().page, 'edit');
  } finally { await f.instance.dispose(); f.restore(); }
});

test('copying a different registered protocol restores and retains the currently open library', async () => {
  const calls: Array<{ method?: string; protocolResourceId?: string }> = [];
  const f = controllerFixture(async (operation, args) => {
    const method = operation === 'api' ? String(args.method) : undefined;
    const protocolResourceId = String(args.protocolResourceId ?? '');
    calls.push({ method, protocolResourceId });
    if (method === 'tc.protocol.open' && protocolResourceId === 'other-resource') return { status: 'OK', resourceId: protocolResourceId, version: 'other-v1', categories: [] };
    if (method === 'tc.protocol.saveAs') return { status: 'OK', resourceId: 'copy-resource', version: 'copy-v1' };
    return { status: 'OK' };
  });
  try {
    const current = createProtocolDraft({ resourceId: 'current-resource', version: 'current-v1', commands: [{ command_id: 'C', name: 'Current', parameters: [] }] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'current-resource', version: 'current-v1' }, protocolDraft: current,
      modal: { kind: 'copy-protocol', sourceResourceId: 'other-resource' } });
    assert.equal(await f.instance.copyProtocolLibrary('other-resource', 'destination', 'other-copy.json'), true);
    assert.ok(calls.some(call => call.method === 'tc.protocol.open' && call.protocolResourceId === 'current-resource'), 'restore native active library');
    assert.ok(calls.some(call => call.method === 'tc.protocol.close' && call.protocolResourceId === 'other-resource'), 'close the temporary source document');
    assert.equal(f.instance.getSnapshot().protocol?.resourceId, 'current-resource', 'copy does not switch the UI binding');
    assert.equal(f.instance.getSnapshot().modal, null);
  } finally { await f.instance.dispose(); f.restore(); }
});

test('full-library export snapshots include the selected editor draft, even when another command is selected in the explorer', async () => {
  const f = controllerFixture();
  try {
    const draft = createProtocolDraft({ resourceId: 'r1', version: 'v1', commands: [
      { command_id: 'A', name: 'Before', category: 'Base', parameters: [{ name: 'Mode', input_type: 'uint08', type: 'uint08' }] },
      { command_id: 'B', name: 'Other', category: 'Base', parameters: [] },
    ], categories: ['Base', 'Empty'] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'r1', version: 'v1' }, protocolDraft: draft, commandId: 'A', selectedCommandIds: ['B'], definition: structuredClone(draft.commands[0]), commandPatch: { name: 'Edited', format: { packet_id: 'AA BB' } }, dirty: true });
    const snapshot = f.instance.snapshotForExport();
    assert.equal(snapshot.commands.length, 2);
    assert.deepEqual(snapshot.categories, ['Base', 'Empty']);
    assert.equal(snapshot.commands.find(command => command.command_id === 'A')?.name, 'Edited');
    assert.deepEqual(snapshot.commands.find(command => command.command_id === 'A')?.format, { packet_id: 'AA BB' });
    assert.equal(snapshot.commands.find(command => command.command_id === 'B')?.name, 'Other');
  } finally { await f.instance.dispose(); f.restore(); }
});

test('renaming a command ID becomes an atomic old-ID removal and new-ID definition in the library draft', async () => {
  const f = controllerFixture();
  try {
    const draft = createProtocolDraft({ resourceId: 'r1', version: 'v1', commands: [{ command_id: 'OLD', name: 'Mode', parameters: [{ name: 'Value', input_type: 'uint08' }] }] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'r1' }, protocolDraft: draft, commandId: 'OLD', definition: structuredClone(draft.commands[0]), commandPatch: { command_id: 'NEW' }, dirty: true });
    const snapshot = f.instance.snapshotForExport(), changes = commandChanges(snapshot);
    assert.deepEqual(snapshot.commands.map(command => command.command_id), ['NEW']);
    assert.deepEqual(changes.map(change => change.commandId), ['NEW', 'OLD']);
    assert.equal('remove' in changes[0]!, false);
    assert.equal('remove' in changes[1]!, true);
  } finally { await f.instance.dispose(); f.restore(); }
});

test('discard restores the saved definition and compatible recent values without calling a persistence write', async () => {
  const calls: string[] = [];
  const f = controllerFixture(async (operation, args) => {
    if (operation !== 'api') return { status: 'OK' };
    calls.push(String(args.method));
    if (args.method === 'tc.command.inputs.get') return { status: 'OK', values: { Value: 'saved-before' }, bindings: { Value: { input_type: 'uint08', data_type: 'uint08', input_mode: 'parameter' } } };
    return { status: 'OK', commands: [], total: 0 };
  });
  try {
    const base = { command_id: 'A', name: 'Before', parameters: [{ name: 'Value', input_type: 'uint08', type: 'uint08', definition_default: '55' }] };
    const draft = createProtocolDraft({ resourceId: 'r1', version: 'v1', commands: [base] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'r1' }, protocolDraft: draft, commandId: 'A', definition: { ...base, parameters: [{ ...base.parameters[0], input_type: 'uint16', type: 'uint16' }] }, originalFields: { 0: base.parameters[0] }, fieldCount: 1, fields: [{ index: 0, fieldId: 'field-0', field: base.parameters[0] }], edits: { 0: { ...base.parameters[0], input_type: 'uint16', type: 'uint16' } }, dirty: true, valuesByCommand: { A: { Value: 'edited-under-new-type' } }, valueBindingsByCommand: { A: { Value: { input_type: 'uint16', data_type: 'uint16', input_mode: 'parameter' } } }, values: { Value: 'edited-under-new-type' } });
    await f.instance.discardDefinitionChanges();
    const state = f.instance.getSnapshot();
    assert.equal(state.definition?.parameters?.[0]?.input_type, 'uint08');
    assert.deepEqual(state.values, { Value: 'saved-before' });
    assert.equal(state.definition?.parameters?.[0]?.definition_default, '55', 'discard preserves existing per-protocol defaults without copying them into instance inputs');
    assert.equal(calls.includes('tc.command.inputs.put'), false);
  } finally { await f.instance.dispose(); f.restore(); }
});

test('command copy and category copy/move preserve field metadata and stay as in-memory library drafts', async () => {
  const writes: string[] = [], f = controllerFixture(async (operation, args) => { writes.push(`${operation}:${args.method ?? ''}`); return { status: 'OK' }; });
  try {
    const field = { name: 'Mode', input_type: 'uint08', output_type: 'uint08', metadata: { privateEditorRule: { scale: 0.5, enum: ['A', 'B'] } }, bit_items: [{ name: 'state', high_bit: 1, low_bit: 0, candidate_values: [{ label: 'ready', value: 1 }] }] };
    const draft = createProtocolDraft({ resourceId: 'r1', version: 'v1', commands: [
      { command_id: 'PARENT', name: 'Parent', category: 'Parent', parameters: [] },
      { command_id: 'A', name: 'Alpha', category: 'Parent/Sub', parameters: [field] },
      { command_id: 'B', name: 'Beta', category: 'Parent/Sub/Child', parameters: [{ name: 'Token', input_type: 'uint16', metadata: { token: 'retain' } }] },
      { command_id: 'KEEP', name: 'Keep', category: 'Other', parameters: [] },
    ], categories: ['Parent', 'Parent/Sub', 'Parent/Sub/Child', 'Other', 'Destination'] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'r1' }, protocolDraft: draft, commandId: 'A', definition: structuredClone(draft.commands[1]), commandPatch: { name: 'Alpha edited' }, dirty: true });
    f.instance.stageCopyCommands(['A']);
    let snapshot = f.instance.getSnapshot().protocolDraft!;
    const copy = snapshot.commands.find(command => command.command_id !== 'A' && command.name === 'Alpha edited 副本');
    assert.ok(copy); assert.notEqual(copy.command_id, 'A');
    assert.deepEqual(copy.parameters, [field]);
    assert.equal(snapshot.commands.find(command => command.command_id === 'A')?.name, 'Alpha edited');
    assert.equal(writes.length, 0);

    const beforeCopy = createProtocolDraft({ resourceId: 'r2', version: 'v2', commands: [
      { command_id: 'A', name: 'Alpha', category: 'Parent/Sub', parameters: [field] },
      { command_id: 'B', name: 'Beta', category: 'Parent/Sub/Child', parameters: [{ name: 'Token', input_type: 'uint16', metadata: { token: 'retain' } }] },
      { command_id: 'KEEP', name: 'Keep', category: 'Other', parameters: [] },
    ], categories: ['Parent', 'Parent/Sub', 'Parent/Sub/Child', 'Other', 'Destination'] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'r2' }, protocolDraft: beforeCopy, commandId: 'KEEP', definition: structuredClone(beforeCopy.commands[2]), commandPatch: {}, dirty: false });
    f.instance.stageCopyCategory('Parent/Sub', 'Destination');
    snapshot = f.instance.getSnapshot().protocolDraft!;
    assert.ok(snapshot.categories.includes('Destination/Sub_副本'));
    assert.ok(snapshot.categories.includes('Destination/Sub_副本/Child'));
    assert.deepEqual(snapshot.commands.find(command => command.command_id.startsWith('A_COPY'))?.parameters, [field]);
    assert.deepEqual(snapshot.commands.find(command => command.command_id.startsWith('B_COPY'))?.parameters, [{ name: 'Token', input_type: 'uint16', metadata: { token: 'retain' } }]);
    f.instance.stageMoveCategory('Destination/Sub_副本', 'Other');
    snapshot = f.instance.getSnapshot().protocolDraft!;
    assert.ok(snapshot.categories.includes('Other/Sub_副本'));
    assert.ok(snapshot.categories.includes('Other/Sub_副本/Child'));
    assert.equal(snapshot.commands.find(command => command.command_id.startsWith('A_COPY'))?.category, 'Other/Sub_副本');
    assert.equal(snapshot.commands.find(command => command.command_id.startsWith('B_COPY'))?.category, 'Other/Sub_副本/Child');
    assert.equal(writes.length, 0, 'copy/move only change the draft until the whole library is saved');
  } finally { await f.instance.dispose(); f.restore(); }
});

test('reopening the same protocol resource preserves its explorer and scroll state, while opening another resource resets them', async () => {
  const commands = ['A', 'B'].map(command_id => ({ command_id, name: command_id === 'A' ? 'Alpha' : 'Beta', category: 'Root/Sub', parameters: [] }));
  const f = controllerFixture(async (operation, args) => {
    if (operation !== 'api') return { status: 'OK' };
    if (args.method === 'tc.protocol.open') return { status: 'OK', resourceId: args.protocolResourceId, version: `${args.protocolResourceId}-v1`, categories: ['Root', 'Root/Sub'], commandCount: 2, file: { name: `${args.protocolResourceId}.json` } };
    if (args.method === 'tc.protocol.snapshot') return { status: 'OK', resourceId: args.protocolResourceId, version: `${args.protocolResourceId}-v1`, categories: ['Root', 'Root/Sub'], commands, nextOffset: null };
    if (args.method === 'tc.command.inputs.get') return { status: 'OK', values: {}, bindings: {} };
    return { status: 'OK' };
  });
  try {
    const initial = createProtocolDraft({ resourceId: 'same', version: 'same-v1', commands, categories: ['Root', 'Root/Sub'] });
    f.instance.patch({ protocol: { status: 'OK', resourceId: 'same', version: 'same-v1' }, protocolDraft: initial, commands, commandTotal: 2, commandQuery: 'Alpha', collapsedCategories: ['Root'], selectedCommandIds: ['B'], commandId: 'A', definition: commands[0], fields: [], fieldCount: 0, fieldMatchedCount: 0, protocolScroll: 77, page: 'edit', protocolTab: 'edit' });
    await f.instance.openProtocol('same', true);
    let state = f.instance.getSnapshot();
    assert.equal(state.commandQuery, 'Alpha');
    assert.deepEqual(state.collapsedCategories, ['Root']);
    assert.deepEqual(state.selectedCommandIds, ['B']);
    assert.equal(state.protocolScroll, 77);
    assert.equal(state.commandId, 'A'); assert.equal(state.page, 'edit');

    await f.instance.openProtocol('other', true);
    state = f.instance.getSnapshot();
    assert.equal(state.commandQuery, '');
    assert.deepEqual(state.collapsedCategories, []);
    assert.deepEqual(state.selectedCommandIds, []);
    assert.equal(state.protocolScroll, 0);
  } finally { await f.instance.dispose(); f.restore(); }
});

test('adding a category only changes the local category list until explicit protocol save', async () => {
  const calls: Record<string, any>[] = [];
  const f = controllerFixture(async (operation, args) => {
    calls.push({operation, ...args});
    return {status:'OK', version:'v2'};
  });
  try {
    const c = f.instance;
    const draft = createProtocolDraft({resourceId:'p', version:'v1',
      commands: [{command_id:'C1', name:'指令', category:'已有分类'}]});
    c.patch({ page:'generate', protocol:{status:'OK',resourceId:'p',version:'v1'}, protocolDraft:draft,
      commandQuery:'原搜索', modal:{kind:'create-category'} });
    c.stageNewCategory('已有分类');
    assert.equal(c.getSnapshot().protocolDraft, draft);
    assert.equal(c.getSnapshot().modal?.kind, 'create-category');
    assert.match(c.getSnapshot().error,/已经存在/);
    let updates = 0;
    const unsubscribe = c.subscribe(() => updates++);
    c.stageNewCategory('  联试 A01  ');
    unsubscribe();
    const s = c.getSnapshot();
    assert.equal(updates, 1);
    assert.equal(s.protocolDraft!.commands, draft.commands);
    assert.equal(s.protocolDraft!.originalCommands, draft.originalCommands);
    assert.deepEqual(draft.categories, ['已有分类']);
    assert.deepEqual(s.protocolDraft!.categories, ['已有分类','联试 A01']);
    assert.equal(s.revealCategory,'联试 A01');
    assert.equal(s.commandQuery,'');
    assert.equal(s.modal,null);
    assert.equal(s.error,'');
    assert.ok(s.dirty && s.protocolDraft!.dirty);
    assert.equal(calls.length,0);
    assert.ok(await c.saveProtocol());
    assert.deepEqual(calls.map(call => call.method),['tc.protocol.update']);
    assert.deepEqual(calls[0].categories,['已有分类','联试 A01']);
    assert.deepEqual(calls[0].commandChanges,[]);
    assert.equal(c.getSnapshot().protocolDraft!.dirty,false);
  } finally { await f.instance.dispose(); f.restore(); }
});

test('category editing leaves health reporting live without refreshing firmware on each status poll', async () => {
  const calls: string[] = [];
  let health = 'BUSY';
  const f = controllerFixture(async (operation, args) => {
    calls.push(args.method ?? operation);
    return { status:'OK', health:{state:health} };
  });
  try {
    const c = f.instance;
    c.patch({page:'generate', modal:{kind:'create-category'}});
    let renders = 0;
    c.subscribe(() => renders++);
    await c.refreshStatus();
    assert.equal(c.runtime.health?.state,'BUSY');
    await c.refreshStatus();
    assert.equal(renders,1);
    health = 'READY';
    await c.refreshStatus();
    assert.equal(c.runtime.health?.state,'READY');
    assert.equal(renders,2);
    assert.deepEqual(calls,['status','status','status']);
    c.patch({modal:null});
    await c.refreshStatus();
    assert.equal(calls.at(-1),'tc.firmware.status');
  } finally { await f.instance.dispose(); f.restore(); }
});
