import assert from 'node:assert/strict';
import test from 'node:test';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { loadCommandFiles, loadCommands, activeCommandSource, currentProtocols, type CommandRead } from '../packages/vtsuite-testing-ui/src/command-options.js';

test('authoring lists protocol files and only opened workset pages with runtime IDs and no payload reads', async () => {
  const protocol = resourceId('protocols', 'test/TC.json');
  const a = resourceId('library', 'dated/one.bin');
  const b = resourceId('single-file', '');
  const calls: string[] = [];
  const read: CommandRead = async (method, args) => {
    calls.push(method + '/' + args.offset);
    assert.equal(args.limit, method === 'tc.bin.list' ? 2000 : 500);
    if (method === 'tc.bin.list') {
      assert.equal(args.openedOnly, true);
      assert.equal(args.authoringSummary, true);
    }
    if (method === 'tc.protocol.list') return { protocols: [
      { resourceId: protocol, name: 'TC.json' },
      { resourceId: 'missing', name: 'old.json', exists: false },
    ], nextOffset: null };
    assert.equal(method, 'tc.bin.list');
    const first = { resourceId: a, name: 'one.bin', path: 'C:/Test/dated/one.bin' };
    if (!args.offset) return { items: [first], nextOffset: 1, total: 3 };
    return { items: [first, { resourceId: b, name: 'one.bin', path: 'C:/Test/export/one.bin', metadata: {targetType: 'dynamics'} }, { resourceId: 'stale', status: 'NOT_FOUND' }],
      nextOffset: null, total: 3 };
  };
  const { protocols, bins } = await loadCommandFiles(read);
  assert.deepEqual(protocols, [{ id: protocol, label: 'TC.json' }]);
  assert.deepEqual(bins.map(item => item.id), [a, b]);
  assert.equal(bins[0].label, 'one.bin');
  assert.equal(bins[1].label, 'one.bin');
  assert.equal(bins[1].targetType, 'dynamics');
  assert.deepEqual(calls.sort(), ['tc.bin.list/0', 'tc.bin.list/1', 'tc.protocol.list/0']);
});

test('commands are read only for the chosen protocol and a single version', async () => {
  const calls: number[] = [];
  let revision = 'a';
  const read: CommandRead = async (method, args) => {
    assert.equal(method, 'tc.command.list');
    assert.equal(args.protocolResourceId, 'tc');
    assert.equal(args.limit, 200);
    calls.push(Number(args.offset));
    return args.offset === 0 ? {
      protocolVersion: 'a', commands: [
        { command_id: 'TC1', name: '测试', target_type: 'standard', category: '数据采集', specialKind: 'parameter_injection' },
        { command_id: 'removed', name: '已禁用', enabled: false },
      ], nextOffset: 2,
    } : {
      protocolVersion: revision, commands: [{ command_id: 'TC2', target_type: 'dynamics' }], nextOffset: null,
    };
  };
  assert.deepEqual(await loadCommands(read, ''), []);
  assert.deepEqual(await loadCommands(read, 'tc'), [
    { id: 'TC1', label: 'TC1 测试', targetType: 'standard', category: '数据采集', specialKind: 'parameter_injection' },
    { id: 'TC2', label: 'TC2', targetType: 'dynamics' },
  ]);
  assert.deepEqual(calls, [0, 2]);
  revision = 'b';
  await assert.rejects(loadCommands(read, 'tc'), /发生变化/);
});

test('stale selection and invalid offsets cannot lead to partial lists or repeated queries', async () => {
  const abort = new AbortController();
  let calls = 0;
  await assert.rejects(loadCommands(async (_, __, signal) => {
    assert.equal(signal, abort.signal);
    calls++;
    abort.abort();
    return { commands: [{ command_id: 'TC1' }], nextOffset: 1 };
  }, 'tc', abort.signal), { name: 'AbortError' });
  assert.equal(calls, 1);
  await assert.rejects(loadCommands(async () => ({ commands: [{ command_id: 'TC1' }], nextOffset: 0 }), 'tc'), /分页异常/);
  await assert.rejects(loadCommands(async () => ({ status: 'FAIL', message: '协议不可用' }), 'tc'), /协议不可用/);
});

test('authoring follows only the active model and saved TC protocol, ignoring previously parsed files', () => {
  const state = { modelId: 'a', protocol: { resourceId: 'b', version: 'v1', file: {name: 'current.json'} }, bins: [], binTotal: 0 };
  const tc = { subscribe: () => () => {}, getSnapshot: () => state };
  const files = [{ id: 'a', label: 'previous' }, { id: 'b', label: 'current' }];
  const key = activeCommandSource(tc, 'a');
  assert.deepEqual(currentProtocols(key, files), [files[1]]);
  assert.deepEqual(currentProtocols(activeCommandSource(tc, 'other'), files), []);
  assert.deepEqual(currentProtocols(activeCommandSource(undefined, 'a'), files), []);
  state.protocol.version = 'v2';
  assert.notEqual(activeCommandSource(tc, 'a'), key);
  state.protocol.resourceId = '';
  assert.deepEqual(currentProtocols(activeCommandSource(tc, 'a'), files), []);
});

test('TC search and page changes never switch protocols or trigger a workset re-read', () => {
  const state = { modelId: 'M', protocol: { resourceId: 'p', version: '1' }, catalogRevision: 3,
    bins: [{ resourceId: 'before' }], binTotal: 1 };
  const tc = { getSnapshot: () => state, subscribe: () => () => {} };
  const key = activeCommandSource(tc, 'M');
  state.bins = [{ resourceId: 'another page' }];
  state.binTotal = 500;
  assert.equal(activeCommandSource(tc, 'M'), key);
  state.protocol.version = '2';
  assert.notEqual(activeCommandSource(tc, 'M'), key);
});
