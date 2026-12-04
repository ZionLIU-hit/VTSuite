import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryController, MAX_HISTORY_VARIABLES, type HistoryVariable } from '../packages/vtsuite-history/src/controller.js';
import type { HistoryCall } from '../packages/vtsuite-history/src/remote.js';

function recordingVariable(recordingId: string, telemetryId: string, packetId = 'packet-1', sourceId = 'source-A'): HistoryVariable {
  return {
    id: telemetryId,
    telemetryId,
    recordingId,
    name: `变量 ${telemetryId}`,
    sourceId,
    referenceSourceId: sourceId,
    packetId,
  };
}

function liveVariable(telemetryId: string, packetId = 'packet-1', sourceId = 'source-A'): HistoryVariable {
  return {
    id: telemetryId,
    telemetryId,
    recordingId: '',
    name: `变量 ${telemetryId}`,
    sourceId: '',
    referenceSourceId: sourceId,
    packetId,
  };
}

test('telemetry selections survive local recording selection and resolve to the recorded identity', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', directory: 'D:/recordings', sources: [
      { id: 'recording-1', recordingId: 'recording-1', name: '本地录制 1' },
    ] };
    if (operation === 'variables.list') return {
      status: 'OK', variables: [recordingVariable(String(args.recordingId), 'TM001')],
    };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.appendPending([liveVariable('TM001')]);
    assert.equal((await controller.confirmPending()).remaining, 0);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.recordingId, '');

    await controller.loadSources('D:/recordings');
    await controller.setSelectedSources(['recording-1']);

    assert.equal(controller.getSnapshot().selectedVariables.length, 1);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.recordingId, 'recording-1');
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, []);
  } finally { controller.dispose(); }
});

test('loading a query template refreshes its SQLite source and remaps the saved variables', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'recording-1', name: '本地录制 1' }] };
    if (operation === 'variables.list') return {
      status: 'OK', variables: [recordingVariable(String(args.recordingId), 'TM001')],
    };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.patch({ templates: [{ name: '电压模板',
      variables: [recordingVariable('recording-1', 'TM001')], sampling: 'second' }] });
    await controller.loadTemplate(0);

    assert.deepEqual(controller.getSnapshot().selectedSourceIds, ['recording-1']);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.recordingId, 'recording-1');
    assert.equal(controller.getSnapshot().sampling, 'second');
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, []);
  } finally { controller.dispose(); }
});

test('the same telemetry ID in two recordings remains unresolved and cannot open a query', async () => {
  const requests: string[] = [];
  const call: HistoryCall = async (operation, args) => {
    requests.push(operation);
    if (operation === 'sources.list') return { status: 'OK', sources: [
      { id: 'recording-1', name: '本地录制 1' }, { id: 'recording-2', name: '本地录制 2' },
    ] };
    if (operation === 'variables.list') return {
      status: 'OK', variables: [recordingVariable(String(args.recordingId), 'TM001')],
    };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.appendPending([liveVariable('TM001')]);
    await controller.confirmPending();
    await controller.loadSources('D:/recordings');
    await controller.setSelectedSources(['recording-1', 'recording-2']);
    await controller.openQuery();

    assert.equal(controller.getSnapshot().selectedVariables.length, 1);
    assert.match(controller.getSnapshot().variableResolutionIssues[0] ?? '', /多个匹配项/);
    assert.match(controller.getSnapshot().error, /多个匹配项/);
    assert.equal(requests.includes('query.open'), false);
  } finally { controller.dispose(); }
});

test('different packet references remain separate and unresolved references stay pending', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'recording-1', name: '本地录制 1' }] };
    if (operation === 'variables.list') return {
      status: 'OK', variables: [recordingVariable(String(args.recordingId), 'TM001', 'packet-1')],
    };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    await controller.loadSources('D:/recordings');
    await controller.setSelectedSources(['recording-1']);
    controller.appendPending([liveVariable('TM001', 'packet-1'), liveVariable('TM001', 'packet-2')]);
    assert.equal(controller.getSnapshot().pendingVariables.length, 2);

    const confirmation = await controller.confirmPending();
    assert.equal(confirmation.added, 1);
    assert.equal(confirmation.remaining, 1);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.packetId, 'packet-1');
    assert.equal(controller.getSnapshot().pendingVariables[0]?.packetId, 'packet-2');
    assert.match(controller.getSnapshot().pendingError, /未在当前来源中找到/);

    controller.removePending(controller.getSnapshot().pendingVariables[0]!);
    assert.equal((await controller.confirmPending()).remaining, 0);
    assert.equal(controller.getSnapshot().selectedVariables.length, 1);
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, []);
  } finally { controller.dispose(); }
});

test('a telemetry event cannot silently choose a recording and an explicit recording resolves it', async () => {
  const requests: string[] = [];
  const call: HistoryCall = async (operation, args) => {
    requests.push(operation);
    if (operation === 'sources.list') return { status: 'OK', sources: [
      { id: 'recording-local', recordingId: 'recording-local', databasePath: 'D:/history/event.sqlite', name: '事件录制' },
    ] };
    if (operation === 'variables.list') return {
      status: 'OK', variables: [recordingVariable(String(args.recordingId), 'TM001')],
    };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  const fromNs = '1700000000123456789';
  const toNs = '1700000030123456789';
  try {
    controller.appendPending([liveVariable('TM001')], {
      sourceIds: ['missing-session'], fromNs, toNs, label: '监视事件',
    });

    const unresolved = await controller.confirmPending();
    assert.equal(unresolved.remaining, 1);
    assert.equal(controller.getSnapshot().selectedVariables.length, 0);
    assert.equal(controller.getSnapshot().pendingVariables.length, 1);
    assert.match(controller.getSnapshot().pendingError, /未能匹配本地 SQLite 录制/);
    assert.equal(requests.includes('query.open'), false);

    const resolved = await controller.confirmPending('recording-local');
    assert.equal(resolved.remaining, 0);
    assert.deepEqual(controller.getSnapshot().selectedSourceIds, ['recording-local']);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.recordingId, 'recording-local');
    assert.equal(controller.getSnapshot().exactFromNs, fromNs);
    assert.equal(controller.getSnapshot().exactToNs, toNs);
    assert.equal(requests.includes('query.open'), false);
  } finally { controller.dispose(); }
});

test('recording-directory refresh preserves references from distinct packet bindings', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'recording-1', name: '本地录制 1' }] };
    if (operation === 'variables.list') return { status: 'OK', variables: [
      recordingVariable(String(args.recordingId), 'TM001', 'packet-1'),
      recordingVariable(String(args.recordingId), 'TM001', 'packet-2'),
    ] };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.patch({ selectedVariables: [
      liveVariable('TM001', 'packet-1'), liveVariable('TM001', 'packet-2'),
    ] });
    await controller.loadSources('D:/recordings');
    await controller.setSelectedSources(['recording-1']);

    assert.equal(controller.getSnapshot().selectedVariables.length, 2);
    assert.deepEqual(controller.getSnapshot().selectedVariables.map(item => item.packetId), ['packet-1', 'packet-2']);
    assert.deepEqual(controller.getSnapshot().selectedVariables.map(item => item.recordingId), ['recording-1', 'recording-1']);
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, []);
  } finally { controller.dispose(); }
});

test('confirming pending variables preserves earlier unresolved diagnostics', async () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    controller.patch({ variableResolutionIssues: ['已选变量仍未匹配到来源。'] });
    controller.appendPending([liveVariable('B')]);
    await controller.confirmPending();
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, ['已选变量仍未匹配到来源。']);
  } finally { controller.dispose(); }
});

test('pending selection preserves entries over the query limit until capacity is freed', async () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    const pending = Array.from({ length: MAX_HISTORY_VARIABLES + 1 }, (_, index) => liveVariable(`TM${String(index).padStart(3, '0')}`));
    controller.appendPending(pending);
    assert.equal(controller.getSnapshot().pendingVariables.length, MAX_HISTORY_VARIABLES + 1);

    const first = await controller.confirmPending();
    assert.equal(first.added, MAX_HISTORY_VARIABLES);
    assert.equal(first.remaining, 1);
    assert.equal(controller.getSnapshot().selectedVariables.length, MAX_HISTORY_VARIABLES);
    assert.equal(controller.getSnapshot().pendingVariables.length, 1);
    assert.match(controller.getSnapshot().pendingError, /还有 1 项保留待确认/);

    controller.removeVariable(controller.getSnapshot().selectedVariables[0]!);
    const second = await controller.confirmPending();
    assert.equal(second.added, 1);
    assert.equal(second.remaining, 0);
    assert.equal(controller.getSnapshot().selectedVariables.length, MAX_HISTORY_VARIABLES);
    assert.equal(controller.getSnapshot().pendingVariables.length, 0);
  } finally { controller.dispose(); }
});

test('closing the pending picker leaves the existing query draft untouched', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    const selected: HistoryVariable = { id: 'A', name: '已有变量', recordingId: 'recording-1', sourceId: '' };
    controller.patch({ selectedVariables: [selected] });
    controller.appendPending([liveVariable('B')]);
    controller.patch({ pendingVariables: [], pendingContext: undefined, pendingError: '' });
    assert.deepEqual(controller.getSnapshot().selectedVariables, [selected]);
  } finally { controller.dispose(); }
});

test('the same telemetry ID from two recording IDs has a distinct pending identity', async () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    controller.appendPending([
      { ...liveVariable('TM001'), recordingId: 'recording-1' },
      { ...liveVariable('TM001'), recordingId: 'recording-2' },
    ]);
    assert.equal(controller.getSnapshot().pendingVariables.length, 2);
    const result = await controller.confirmPending();
    assert.equal(result.added, 2);
    assert.deepEqual(controller.getSnapshot().selectedVariables.map(item => item.recordingId), ['recording-1', 'recording-2']);
  } finally { controller.dispose(); }
});
