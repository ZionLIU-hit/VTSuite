import test from 'node:test';
import assert from 'node:assert/strict';
import { forbiddenResourceMenuItems, resourceMenuItems, type ResourceContext } from '../packages/vtsuite-telecommand-ui/src/resource-menus.js';
import { addCategory, addCommand, chunkCommandChanges, cloneCommand, commandChanges, createProtocolDraft, mergeProtocolImport, moveCommands, protocolImportConflicts, removeCategory, removeCommand, renameCategory, replaceCommand, undoLastProtocolImport } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { TelecommandController, reconcileFieldIds } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { buildBinTree, dispatchBinMenuAction, selectionFromTree, visibleBinIds, type BinMenuHandlers } from '../packages/vtsuite-telecommand-ui/src/resource-tree.js';

const contexts: ResourceContext[] = ['protocol-empty', 'protocol-category', 'protocol-command', 'protocol-commands', 'bin-empty', 'bin-file', 'bin-files', 'bin-directory'];

test('resource context menus expose actions for the clicked resource type only', () => {
  for (const context of contexts) {
    const ids = resourceMenuItems(context).map(item => item.id);
    assert.equal(new Set(ids).size, ids.length, `${context} should not repeat actions`);
    for (const forbidden of forbiddenResourceMenuItems(context)) {
      assert.equal(ids.includes(forbidden), false, `${context} must not render ${forbidden}`);
    }
  }
});

test('protocol menus are file-agnostic and cover category and command editing', () => {
  assert.deepEqual(resourceMenuItems('protocol-empty').map(item => item.id), ['command-new', 'category-new', 'protocol-refresh']);
  assert.ok(resourceMenuItems('protocol-category').some(item => item.id === 'category-rename'));
  assert.ok(resourceMenuItems('protocol-command').some(item => item.id === 'command-generate'));
  assert.ok(!resourceMenuItems('protocol-command').some(item => item.id === 'command-decode'));
  assert.deepEqual(resourceMenuItems('protocol-commands').map(item => item.id), ['command-copy-batch', 'command-export-batch', 'command-move-batch', 'command-remove-batch']);
  for (const context of ['protocol-empty', 'protocol-category', 'protocol-command'] as const) {
    assert.ok(resourceMenuItems(context).every(item => item.id !== 'protocol-new'));
  }
});

test('BIN menus never show protocol library or command-definition operations', () => {
  assert.deepEqual(resourceMenuItems('bin-empty').map(item => item.id), ['bin-open-file', 'bin-open-directory', 'bin-load-all', 'bin-refresh', 'bin-clear']);
  assert.deepEqual(resourceMenuItems('bin-files').map(item => item.id), ['bin-enqueue', 'bin-batch-interface', 'bin-remove-batch']);
  assert.equal(resourceMenuItems('bin-file').find(item => item.id === 'bin-decode')?.label, '反解指令');
  assert.ok(!resourceMenuItems('bin-file').some(item => item.id === 'bin-load'));
  assert.equal(resourceMenuItems('bin-file')[0].id, 'bin-enqueue');
  assert.equal(resourceMenuItems('bin-file')[0].label, '加入待发区');
  for (const context of ['bin-empty', 'bin-file', 'bin-files', 'bin-directory'] as const) {
    const ids = resourceMenuItems(context).map(item => item.id);
    assert.ok(!ids.includes('bin-send'));
    assert.equal(ids.some(id => id.startsWith('protocol-') || id.startsWith('command-') || id.startsWith('category-')), false, context);
  }
});

test('protocol and BIN tree selection helper retains Ctrl and Shift extended-selection semantics', () => {
  const items = ['A', 'B', 'C', 'D'];
  assert.deepEqual(selectionFromTree(items, ['A'], 'B', {}), ['B']);
  assert.deepEqual(selectionFromTree(items, ['A'], 'C', { ctrlKey: true }), ['A', 'C']);
  assert.deepEqual(selectionFromTree(items, ['A'], 'D', { shiftKey: true }), ['A', 'B', 'C', 'D']);
  assert.deepEqual(selectionFromTree(items, ['A', 'C'], 'C', { metaKey: true }), ['A']);
});

test('pending selection follows the visible tree order and never includes collapsed children', () => {
  const rid = (path: string) => 'vts1.' + Buffer.from(JSON.stringify(['root', path])).toString('base64url');
  const rows = ['A/1.bin', 'B/2.bin', 'A/3.bin', 'C/4.bin'].map(path => ({ resourceId: rid(path), file: { name: path.split('/').at(-1) } }));
  const tree = buildBinTree(rows, [{ sourceId: 'root', type: 'directory', displayName: '指令' }]);
  const order = visibleBinIds(tree, key => key === 'root:B');
  assert.deepEqual(order, [rid('A/1.bin'), rid('A/3.bin'), rid('C/4.bin')]);
  assert.deepEqual(selectionFromTree(order, [order[0]], order[2], { shiftKey: true }), order);
  assert.deepEqual(selectionFromTree(order, [order[2]], order[0], { ctrlKey: true }), [order[2], order[0]]);
  assert.deepEqual(visibleBinIds(tree, key => key === 'root'), []);
});

test('BIN explorer preserves Chinese directory labels and round-trips their registered identities', () => {
  const resourceId = 'vts1.' + Buffer.from(JSON.stringify(['source-中文', '甲目录/子目录/同名指令.bin'])).toString('base64url');
  const roots = buildBinTree([{ resourceId, file: { name: '同名指令.bin', path: 'D:/型号/协议/甲目录/子目录/同名指令.bin' } }], [{ sourceId: 'source-中文', type: 'directory', displayName: '协议', absolutePath: 'D:/型号/协议' }]);
  const folder = roots[0].children.get('甲目录')!;
  assert.equal(folder.name, '甲目录');
  assert.deepEqual(JSON.parse(Buffer.from(folder.resourceId!.slice(5), 'base64url').toString('utf8')), ['source-中文', '甲目录']);
  assert.equal(folder.children.get('子目录')!.name, '子目录');
});

test('BIN explorer builds nested registered directories without flattening relative paths', () => {
  const sid = 'source-folder';
  const rid = (relativePath: string) => 'vts1.' + Buffer.from(JSON.stringify([sid, relativePath])).toString('base64url');
  const rows = [
    { resourceId: rid('payloads/imu/attitude.bin'), file: { name: 'attitude.bin', path: 'D:/model/payloads/imu/attitude.bin', size: 64 } },
    { resourceId: rid('payloads/imu/rate.bin'), file: { name: 'rate.bin', path: 'D:/model/payloads/imu/rate.bin', size: 48 } },
    { resourceId: rid('payloads/gps.bin'), file: { name: 'gps.bin', path: 'D:/model/payloads/gps.bin', size: 32 } },
  ];
  const roots = buildBinTree(rows, [{ id: sid, sourceId: sid, modelId: 'model-A', type: 'directory', displayName: '试验数据', absolutePath: 'D:/model', exists: true }]);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].name, '试验数据');
  const payloads = roots[0].children.get('payloads');
  assert.ok(payloads);
  assert.ok(payloads.resourceId?.startsWith('vts1.'));
  const imu = payloads.children.get('imu');
  assert.ok(imu?.resourceId?.startsWith('vts1.'));
  assert.deepEqual([...imu!.children.values()].map(entry => entry.name).sort(), ['attitude.bin', 'rate.bin']);
  assert.equal(payloads.children.get('file:' + rows[2].resourceId)?.name, 'gps.bin');
  assert.equal(roots[0].children.get('payloads')?.children.get('imu')?.children.size, 2);
});

test('BIN folder locate and remove dispatch never asks the file-only BIN description route to read a directory', async () => {
  const located: string[] = [], removed: string[][] = [], refreshed: string[] = [];
  let fileSelectCalls = 0;
  const handlers: BinMenuHandlers = {
    selectFile: async () => { fileSelectCalls++; throw new Error('tc.bin.describe expects a file'); },
    locate: async resourceId => { located.push(resourceId); },
    remove: resourceIds => { removed.push(resourceIds); },
    refreshDirectory: async resourceId => { refreshed.push(resourceId); },
    runFileAction: async () => { throw new Error('Directory actions must not enter the BIN file action path'); },
  };
  const directoryId = 'vts1.YmFuay5zcmM6cmVzb3VyY2U';
  const children = ['vts1.file-a', 'vts1.file-b'];
  assert.equal(await dispatchBinMenuAction('bin-directory', 'bin-locate', directoryId, children, 'nested', handlers), true);
  assert.equal(await dispatchBinMenuAction('bin-directory', 'bin-remove-directory', directoryId, children, 'nested', handlers), true);
  assert.equal(await dispatchBinMenuAction('bin-directory', 'bin-refresh', directoryId, children, 'nested', handlers), true);
  assert.equal(await dispatchBinMenuAction('bin-file', 'bin-locate', children[0], [children[0]], 'file.bin', handlers), true);
  assert.equal(await dispatchBinMenuAction('bin-file', 'bin-send', children[0], [children[0]], 'file.bin', handlers), false);
  assert.deepEqual(located, [directoryId, children[0]]);
  assert.deepEqual(removed, [children]);
  assert.deepEqual(refreshed, [directoryId]);
  assert.equal(fileSelectCalls, 0, 'directory and locate routes never call tc.bin.describe');
});

test('whole-library drafts add, clone, move, rename, and delete commands without writing per-command files', () => {
  const first = { command_id: 'A', name: 'Alpha', category: '姿态', parameters: [{ name: 'Mode', input_type: 'uint08', scale: 2, metadata: { retained: true } }] };
  const base = createProtocolDraft({ resourceId: 'r1', version: 'v1', commands: [first], categories: ['姿态', '电源'] });
  let draft = addCategory(base, '维护');
  draft = addCommand(draft, { command_id: 'B', name: 'Beta', category: '维护', parameters: [] });
  draft = cloneCommand(draft, 'A', 'A_COPY', 'Alpha 副本');
  draft = moveCommands(draft, ['B'], '电源');
  draft = renameCategory(draft, '姿态', '姿态控制');
  draft = replaceCommand(draft, 'B', { ...draft.commands.find(c => c.command_id === 'B')!, description: '本地草稿' });
  assert.equal(draft.commands.length, 3);
  assert.deepEqual(draft.commands.find(c => c.command_id === 'A')?.parameters, first.parameters);
  assert.equal(draft.commands.find(c => c.command_id === 'B')?.category, '电源');
  assert.ok(draft.categories.includes('维护'));
  assert.equal(base.commands.length, 1, 'draft edits must not mutate the loaded baseline');
  assert.equal(commandChanges(draft).length, 3);
  draft = removeCommand(draft, 'A_COPY');
  draft = removeCategory(draft, '姿态控制');
  assert.equal(draft.commands.some(c => c.command_id === 'A_COPY'), false);
  assert.equal(draft.commands.find(c => c.command_id === 'A')?.category, '未分类');
  const changes = commandChanges(draft);
  assert.equal(changes.some(change => 'remove' in change && change.commandId === 'A_COPY'), false, 'a new command created and removed in the same draft never needs a disk delete');
  assert.ok(changes.some(change => 'definition' in change && change.commandId === 'A'));
});

test('editing a saved definition and then deleting it still persists a removal; cancelling a new command leaves no disk operation', () => {
  const draft = createProtocolDraft({ resourceId: 'r1', version: 'v1', commands: [{ command_id: 'EXIST', name: 'Existing', parameters: [] }], categories: ['初始'] });
  const edited = replaceCommand(draft, 'EXIST', { ...draft.commands[0], name: 'Edited' });
  const deleted = removeCommand(edited, 'EXIST');
  assert.deepEqual(commandChanges(deleted), [{ commandId: 'EXIST', remove: true }]);
  const createdThenRemoved = removeCommand(addCommand(draft, { command_id: 'TEMP', name: 'Temporary', parameters: [] }), 'TEMP');
  assert.deepEqual(commandChanges(createdThenRemoved), []);
  assert.throws(() => addCommand(draft, { command_id: 'exist', name: 'Case duplicate', parameters: [] }), /重复/);
  assert.throws(() => cloneCommand(draft, 'EXIST', 'EXIST', 'Duplicate'), /未使用/);
});

test('protocol import merges into the current JSON draft, handles ID conflicts, and can be undone after save', () => {
  const base = createProtocolDraft({ resourceId: 'target', version: 'v1', commands: [{ command_id: 'KEEP', name: 'Keep', category: '基础', parameters: [] }], categories: ['基础'] });
  const incoming = [
    { command_id: 'KEEP', name: 'Source Keep', category: '外部', parameters: [] },
    { command_id: 'NEW', name: 'New', category: '外部', parameters: [{ name: 'Raw', scale: 2, offset: -1, lookup: [{ raw: 3, label: '状态' }] }] },
  ];
  assert.deepEqual(protocolImportConflicts(base, incoming), ['KEEP']);
  const merged = mergeProtocolImport(base, { sourceResourceId: 'source', sourceName: 'source.json', sourceVersion: 'source-v1', commands: incoming, categories: ['外部'] }, { KEEP: 'copy' });
  assert.equal(merged.commands.length, 3);
  assert.equal(merged.commands.find(command => command.command_id === 'KEEP')?.name, 'Keep');
  assert.equal(merged.commands.find(command => command.command_id === 'NEW')?.parameters[0].lookup[0].label, '状态');
  assert.ok(merged.commands.some(command => command.command_id === 'KEEP_IMPORT'));
  const saved = createProtocolDraft({ resourceId: 'target', version: 'v2', commands: merged.commands, categories: merged.categories });
  saved.lastImport = merged.lastImport;
  const undone = undoLastProtocolImport(saved);
  assert.equal(undone.commands.length, 1);
  assert.equal(undone.commands[0].command_id, 'KEEP');
  assert.deepEqual(undone.categories, ['基础']);
  assert.equal(undone.lastImport, undefined);
});

test('protocol command changes split below the bounded IPC payload and reject a single oversized definition', () => {
  const changes = Array.from({ length: 30 }, (_, index) => ({ commandId: 'C' + index, definition: { command_id: 'C' + index, name: '指令' + index, parameters: [{ remark: '字'.repeat(14000) }] } }));
  const batches = chunkCommandChanges(changes);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), changes);
  assert.ok(batches.every(batch => new TextEncoder().encode(JSON.stringify(batch)).byteLength < 600 * 1024));
  assert.throws(() => chunkCommandChanges([{ commandId: 'HUGE', definition: { remark: '字'.repeat(400000) } }]), /过大/);
});

test('field IDs follow surviving and inserted fields when the protocol draft is saved', () => {
  assert.deepEqual(reconcileFieldIds(['field-a', 'field-b', 'field-c'], [1], ['field-new']), ['field-a', 'field-c', 'field-new']);
  assert.deepEqual(reconcileFieldIds(['field-a', 'field-b', 'field-c'], [0, 2], ['field-x', 'field-y']), ['field-b', 'field-x', 'field-y']);
});

test('send source follows the explicit action, not the selected Protocol/BIN explorer tab', async () => {
  const oldWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const calls: Array<{ operation: string; args: Record<string, any> }> = [];
  const controller = new TelecommandController(library as any, async (operation, args) => {
    calls.push({ operation, args });
    if (operation === 'api' && args.method === 'tc.send.prepare') return { status: 'OK', request: { requestId: args.requestId, state: 'PENDING_AUTH' } };
    return { status: 'OK' } as any;
  });
  try {
    controller.patch({ mode: 'protocol', protocol: { status: 'OK', resourceId: 'protocol-A' }, protocolDraft: createProtocolDraft({ resourceId: 'protocol-A', version: 'v1', commands: [{ command_id: 'C', name: 'Command', parameters: [] }] }), commandId: 'C', definition: { command_id: 'C', name: 'Command', target_type: 'standard' }, binId: 'bin-B', binInfo: { status: 'OK', resourceId: 'bin-B', metadata: { targetType: 'dynamics' } } });
    await controller.prepareSend('bin');
    const binPrepare = calls.filter(call => call.operation === 'api' && call.args.method === 'tc.send.prepare').at(-1)!.args;
    assert.equal(binPrepare.resourceId, 'bin-B');
    assert.equal(binPrepare.protocolResourceId, undefined);
    controller.patch({ mode: 'bin', modal: null });
    await controller.prepareSend('command');
    const commandPrepare = calls.filter(call => call.operation === 'api' && call.args.method === 'tc.send.prepare').at(-1)!.args;
    assert.equal(commandPrepare.protocolResourceId, 'protocol-A');
    assert.equal(commandPrepare.commandId, 'C');
    assert.equal(commandPrepare.resourceId, undefined);
  } finally {
    controller.dispose();
    if (oldWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = oldWindow;
  }
});

test('batch move and delete actions stay inside the whole-library draft until explicit save', async () => {
  const oldWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const calls: string[] = [];
  const controller = new TelecommandController(library as any, async operation => { calls.push(operation); return { status: 'OK' } as any; });
  try {
    const draft = createProtocolDraft({ resourceId: 'target', version: 'v1', commands: ['A', 'B', 'C'].map(command_id => ({ command_id, name: command_id, category: 'Old', parameters: [] })), categories: ['Old', 'New'] });
    controller.patch({ protocol: { status: 'OK', resourceId: 'target' }, protocolDraft: draft });
    controller.stageMoveCommands(['A', 'B'], 'New');
    assert.deepEqual(controller.getSnapshot().protocolDraft?.commands.filter(command => command.category === 'New').map(command => command.command_id), ['A', 'B']);
    controller.deleteCommands(['A', 'B']);
    assert.deepEqual(controller.getSnapshot().protocolDraft?.commands.map(command => command.command_id), ['C']);
    assert.deepEqual(commandChanges(controller.getSnapshot().protocolDraft!).map(change => change.commandId), ['A', 'B']);
    assert.equal(calls.length, 0, 'context menu actions only update the in-memory protocol draft');
  } finally {
    controller.dispose();
    if (oldWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = oldWindow;
  }
});

test('loading a registered library with a dirty draft asks first; cancelling preserves the current document', async () => {
  const oldWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const calls: Array<{ operation: string; args: Record<string, any> }> = [];
  const controller = new TelecommandController(library as any, async (operation, args) => { calls.push({ operation, args }); return { status: 'OK' } as any; });
  try {
    const draft = createProtocolDraft({ resourceId: 'existing-library', version: 'v1', commands: [{ command_id: 'UNSAVED', name: 'Unsaved', parameters: [] }], categories: ['Working'] });
    const changed = addCommand(draft, { command_id: 'NEW', name: 'Draft command', parameters: [] });
    controller.patch({ protocol: { status: 'OK', resourceId: 'existing-library' }, protocolDraft: changed, dirty: true, commandId: 'NEW', definition: changed.commands[1] });
    await controller.openProtocol('other-library');
    assert.equal(controller.getSnapshot().modal?.kind, 'unsaved');
    assert.deepEqual(controller.getSnapshot().protocolDraft?.commands.map(command => command.command_id), ['UNSAVED', 'NEW']);
    controller.patch({ modal: null });
    assert.equal(controller.getSnapshot().protocol?.resourceId, 'existing-library');
    assert.equal(controller.getSnapshot().dirty, true);
    assert.equal(controller.getSnapshot().protocolDraft?.commands.some(command => command.command_id === 'NEW'), true);
    assert.equal(calls.some(call => call.operation === 'api' && call.args.method === 'tc.protocol.open'), false);
  } finally {
    controller.dispose();
    if (oldWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = oldWindow;
  }
});

test('saving a searched tail field retains the active filter and stable field identity', async () => {
  const oldWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const controller = new TelecommandController(library as any, async () => ({ status: 'OK', version: 'v2', commandCount: 1 }));
  try {
    const fields = Array.from({ length: 1500 }, (_, i) => ({ name: `字段${i + 1}`, input_type: 'uint08', definition_default: '0', metadata: { custom: i } }));
    const definition = { command_id: 'LONG', name: 'Long', parameters: fields };
    controller.patch({ protocol: { status: 'OK', resourceId: 'r1', version: 'v1' }, protocolDraft: createProtocolDraft({ resourceId: 'r1', version: 'v1', commands: [definition] }), commandId: 'LONG', definition,
      fields: [{ index: 1499, fieldId: 'field-1499', field: fields[1499] }], originalFields: { 1499: fields[1499] }, fieldIdsByCommand: { LONG: fields.map((_, i) => `field-${i}`) }, fieldCount: 1500, fieldMatchedCount: 1, fieldQuery: '字段1500', edits: { 1499: { ...fields[1499], remark: 'Saved tail' } }, dirty: true });
    assert.equal(await controller.saveProtocol(), true);
    const state = controller.getSnapshot(); assert.equal(state.fieldQuery, '字段1500'); assert.equal(state.fields.length, 1); assert.equal(state.fields[0].index, 1499); assert.equal(state.fields[0].fieldId, 'field-1499'); assert.equal(state.fields[0].field.remark, 'Saved tail'); assert.equal(state.fieldMatchedCount, 1); assert.equal(state.nextFieldOffset, undefined);
    controller.patch({ fields: [], error: 'PARAMETER_REQUIRED：缺少参数 字段1500' });
    assert.deepEqual(controller.errorField(), { name: '字段1500', index: 1499 }, 'error location must search the entire definition and prefer the full field name over prefixes');
  } finally { controller.dispose(); if (oldWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = oldWindow; }
});

test('command and parameter terms match across fields before slicing successive pages', async () => {
  const oldWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const controller = new TelecommandController(library as any, async () => { throw new Error('draft search must stay local'); });
  try {
    const parameters = Array.from({ length: 402 }, (_, index) => ({
      name: '温度' + index, remark: index % 2 ? '传感器' : '电源', unit: 'Kelvin',
    }));
    const commands = Array.from({ length: 402 }, (_, index) => ({
      command_id: 'Cmd' + index, name: '设置', category: index % 2 ? '热控/A组' : '电源/A组',
      description: '测试', parameters: index === 1 ? parameters : [],
    }));
    controller.patch({ protocol: { status: 'OK', resourceId: 'r', version: '1' },
      protocolDraft: createProtocolDraft({ resourceId: 'r', version: '1', commands }),
      commandId: 'Cmd1', commandQuery: ' 热控　测试 CMD  设置 ', fieldQuery: '传感器\t温度 kelv' });
    await controller.refreshCommands();
    assert.equal(controller.getSnapshot().commandTotal, 201);
    assert.equal(controller.getSnapshot().commandOffset, 200);
    await controller.refreshCommands(200);
    assert.equal(controller.getSnapshot().commands.at(-1)?.command_id, 'Cmd401');
    assert.equal(controller.getSnapshot().commandOffset, undefined);
    await controller.searchFields();
    assert.equal(controller.getSnapshot().fieldMatchedCount, 201);
    assert.equal(controller.getSnapshot().nextFieldOffset, 200);
    await controller.loadFields();
    assert.equal(controller.getSnapshot().fields.at(-1)?.index, 401);
    assert.equal(controller.getSnapshot().nextFieldOffset, undefined);
    controller.patch({ commandQuery: '设置 不存在' });
    await controller.refreshCommands();
    assert.equal(controller.getSnapshot().commandTotal, 0);
  } finally {
    controller.dispose();
    if (oldWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = oldWindow;
  }
});
