import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryController, localInputToNs, type HistoryVariable } from '../packages/vtsuite-history/src/controller.js';
import type { HistoryCall, HistoryResult } from '../packages/vtsuite-history/src/remote.js';
import { replayStepNs } from '../packages/vtsuite-history/src/history-replay.js';

test('an ending second uses an exclusive boundary one second past its start', () => {
  const value = '2026-12-03T11:22:33';
  assert.equal(BigInt(localInputToNs(value, true)) - BigInt(localInputToNs(value)), 1_000_000_000n);
});

test('the replay step can be typed with millisecond precision', () => {
  assert.equal(replayStepNs('0.125'), 125_000_000n);
  assert.equal(replayStepNs('.001'), 1_000_000n);
  assert.equal(replayStepNs(' 2 '), 2_000_000_000n);
  for (const invalid of ['', '0', '-0.1', '0.0001', 'NaN', '9223372036.855']) assert.equal(replayStepNs(invalid), undefined);
});

test('canceling a new history query releases its handle without touching existing results', async () => {
  let resolveSecond: ((result: HistoryResult) => void) | undefined;
  const operations: string[] = [];
  const controller = new HistoryController(async (operation, args) => {
    if (operation === 'query.open') {
      if (operations.length === 0) { operations.push('old'); return { status: 'OK', queryId: 'prior', columns: args.columns }; }
      return new Promise(resolve => { resolveSecond = resolve; });
    }
    if (operation === 'query.close') operations.push(String(args.queryId));
    return { status: 'OK' };
  });
  try {
    controller.patch({ selectedSourceIds: ['run'], selectedVariables: [{ id: 'V1', name: 'V1', sourceId: 'run' }] });
    await controller.openQuery('plot');
    const next = controller.openQuery('plot');
    controller.cancelOpeningQuery();
    resolveSecond!({ status: 'OK', queryId: 'cancelled' });
    assert.equal(await next, undefined);
    assert.deepEqual(controller.getSnapshot().tabs.map(tab => tab.queryId), ['prior']);
    assert.deepEqual(operations, ['old', 'cancelled']);
  } finally { controller.dispose(); }
});

test('a direct paired query opens a new plot tab with the chosen axes in selection order', async () => {
  const requests: string[] = [];
  const controller = new HistoryController(async (operation, args) => {
    requests.push(operation);
    return { status: 'OK', queryId: 'paired', columns: args.columns, fromNs: args.fromNs, toNs: args.toNs };
  });
  try {
    const variables = ['Y', 'X', 'Z'].map(id => ({ id, name: id, sourceId: 'wire', recordingId: 'run' }));
    controller.patch({ selectedVariables: variables, selectedSourceIds: ['run'] });
    await controller.openQuery('plot', 991, 'xyz');
    const [tab] = controller.getSnapshot().tabs;
    assert.equal(tab?.plotType, 'xyz');
    assert.deepEqual(tab?.columns.map(column => column.id), ['Y', 'X', 'Z']);
    assert.deepEqual(requests, ['query.open']);
  } finally { controller.dispose(); }
});

test('a slow recording directory response cannot overwrite the newly selected SQLite directory', async () => {
  let resolvePrevious: (result: HistoryResult) => void = () => {};
  const call: HistoryCall = async (operation, args) => {
    if (operation !== 'sources.list') return { status: 'OK', variables: [] };
    if (args.directory === 'D:/previous') return new Promise(resolve => { resolvePrevious = resolve; });
    return { status: 'OK', directory: 'D:/current', sources: [{ id: 'recording:new', name: '当前录制' }] };
  };
  const controller = new HistoryController(call);
  try {
    const previous = controller.loadSources('D:/previous');
    await controller.loadSources('D:/current');
    resolvePrevious({ status: 'OK', directory: 'D:/previous', sources: [{ id: 'older', name: '旧录制' }] });
    await previous;
    assert.equal(controller.getSnapshot().sourceDirectory, 'D:/current');
    assert.deepEqual(controller.getSnapshot().sources.map(item => item.id), ['recording:new']);
  } finally { controller.dispose(); }
});

test('two frozen results keep their own identity, input range and continuation cursor', async () => {
  const requests: { operation: string; args: Record<string, unknown> }[] = [];
  let sequence = 0;
  const call: HistoryCall = async (operation, args) => {
    requests.push({ operation, args });
    if (operation === 'query.open') return {
      status: 'OK', queryId: 'query-' + ++sequence, fromNs: args.fromNs, toNs: args.toNs,
      sourceIds: args.sourceIds, columns: args.columns, rows: [], nextCursor: String(sequence), hasMore: true,
    };
    if (operation === 'query.page') return {
      status: 'OK', rows: [], nextCursor: args.queryId === 'query-1' ? '1' : '2', hasMore: true,
    };
    return { status: 'OK', rows: [], hasMore: false };
  };
  const first: HistoryVariable = { id: 'A', name: '温度', telemetryId: 'A', recordingId: 'record1', sourceId: 'source-A' };
  const second: HistoryVariable = { ...first, recordingId: 'record2' };
  const controller = new HistoryController(call, 'unit-model');
  try {
    controller.patch({ selectedSourceIds: ['record1'], selectedVariables: [first],
      queryFrom: '2026-12-03T10:09:00', queryTo: '2026-12-03T10:09:01' });
    await controller.openQuery();
    controller.patch({ selectedSourceIds: ['record2'], selectedVariables: [second],
      queryFrom: '2026-12-03T10:09:10', queryTo: '2026-12-03T10:09:11' });
    await controller.openQuery();
    assert.equal(controller.getSnapshot().activeTabId, 'query-2');
    assert.equal(controller.getSnapshot().tabs[0]?.hasMore, true);
    controller.activateTab('query-1');
    await controller.loadMore('query-1');
    assert.equal(requests.at(-1)?.args.queryId, 'query-1');
    assert.equal(requests.at(-1)?.args.afterCursor, '1');
    assert.equal(requests.at(-1)?.args.deferTotal, true);
    const [older, newer] = controller.getSnapshot().tabs;
    assert.deepEqual(older?.sourceIds, ['record1']);
    assert.deepEqual(newer?.sourceIds, ['record2']);
    assert.equal(older?.title, '温度 · 12-03 10:09～12-03 10:09');
    assert.equal(newer?.title, '温度 · 12-03 10:09～12-03 10:09 #2');
    assert.notEqual(older?.fromNs, newer?.fromNs);
    const identity = { telemetryId: 'A', sequence: '7', logicalFrame: 1, observationOrdinal: 0 };
    await controller.inspectSample('query-1', 'trajectory-1', { receiveNs: '1700000000000000000', sampleIdentity: identity });
    assert.equal(requests.at(-1)?.operation, 'query.sample');
    assert.equal(requests.at(-1)?.args.queryId, 'query-1');
    assert.equal(requests.at(-1)?.args.variableId, 'A');
    assert.deepEqual(requests.at(-1)?.args.sampleIdentity, identity);
  } finally { controller.dispose(); }
});

test('interactive paging derives the total only after the final page and resets it on sampling changes', async () => {
  const calls: Record<string, unknown>[] = [];
  const controller = new HistoryController(async (operation, args) => {
    if (operation === 'query.open') return { status: 'OK', queryId: 'paged', columns: args.columns, hasMore: true };
    if (operation !== 'query.page') return { status: 'OK' };
    calls.push(args);
    return args.afterCursor
      ? { status: 'OK', rows: [{ timeNs: '2000000000' }], hasMore: false }
      : { status: 'OK', rows: [{ timeNs: '1000000000' }], hasMore: true, nextCursor: 's:next' };
  });
  try {
    controller.patch({ selectedSourceIds: ['run'], selectedVariables: [{ id: 'V1', name: 'V1', sourceId: 'run' }],
      sampling: 'second' });
    await controller.openQuery();
    assert.equal(controller.getSnapshot().tabs[0]?.totalRows, undefined);
    await controller.loadMore('paged');
    assert.equal(controller.getSnapshot().tabs[0]?.totalRows, '2');
    assert.equal(calls[1]?.afterCursor, 's:next');
    await controller.setSampling('paged', 'raw');
    assert.equal(controller.getSnapshot().tabs[0]?.totalRows, undefined);
    assert.equal(calls[2]?.afterCursor, undefined);
    assert.equal(calls[2]?.sampling, 'raw');
    assert.ok(calls.every(call => call.deferTotal === true));
  } finally { controller.dispose(); }
});

test('window handoff keeps history figures and templates but not raw pages or plots', async () => {
  const closed: string[] = [];
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'query.open') return { status: 'OK', queryId: 'Q1', columns: args.columns };
    if (operation === 'query.close') closed.push(String(args.queryId));
    return { status: 'OK', sources: [], variables: [] };
  };
  const first = new HistoryController(call, 'M');
  const second = new HistoryController(call, 'M');
  const variables = [{ id: 'speed', name: '速度', sourceId: 'run' }];
  first.patch({ selectedSourceIds: ['run'], selectedVariables: variables,
    templates: [{ name: '速度曲线', variables, sampling: 'raw' }] });
  await first.openQuery('plot');
  first.updateTab('Q1', { figure: { layout: '1×1', panels: [{ type: 'time', ids: ['speed'] }] },
    rawPacket: { hex: 'AA' }, plotSeries: [{ values: [100] }], pages: [[{ timeNs: '0', values: {} }]] });
  const snapshot = JSON.parse(JSON.stringify(first.windowSnapshot()));
  first.releaseWindow();
  first.selectModel('other');
  assert.deepEqual(closed, []);
  second.restoreWindow(snapshot);
  const state = second.getSnapshot();
  assert.equal(state.activeTabId, 'Q1');
  assert.equal(state.templates[0]?.name, '速度曲线');
  assert.deepEqual(state.tabs[0]?.figure?.panels[0]?.ids, ['speed']);
  assert.deepEqual(state.tabs[0]?.pages, []);
  assert.equal(state.tabs[0]?.rawPacket, undefined);
  assert.equal(state.tabs[0]?.plotSeries, undefined);
  second.selectModel('other');
  assert.deepEqual(closed, ['Q1']);
});
