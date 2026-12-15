import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryController, historyGroupName, historyVariableKey, MAX_HISTORY_VARIABLES, type HistoryVariable } from '../packages/vtsuite-history/src/controller.js';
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

test('history loads active-protocol variables and queries across recordings matching the time range without manual recording selection', async () => {
  const calls: { operation: string; args: Record<string, any> }[] = [];
  const call: HistoryCall = async (operation, args) => {
    calls.push({ operation, args });
    if (operation === 'sources.list') {
      if (!args.directory) return { status: 'RECORDING_DIRECTORY_REQUIRED', message: '请选择本地 SQLite 录制目录。' };
      if (args.fromNs && args.toNs) {
        return {
          status: 'OK',
          directory: args.directory,
          sources: [
            { id: 'rec-1300', name: '13:00-13:55' },
            { id: 'rec-1405', name: '14:05-15:00' },
          ],
        };
      }
      return {
        status: 'OK',
        directory: args.directory,
        sources: [
          { id: 'rec-1300', name: '13:00-13:55', maxReceiveNs: '1700003300000000000' },
          { id: 'rec-1405', name: '14:05-15:00', maxReceiveNs: '1700007200000000000' },
        ],
      };
    }
    if (operation === 'variables.list' && args.recordingId === '') {
      return {
        status: 'OK',
        variables: [{
          id: 'TM001', telemetryId: 'TM001', recordingId: '', sourceId: '',
          name: '母线电压', variableName: 'g_bus_voltage', unit: 'V',
        }],
      };
    }
    if (operation === 'query.open') {
      return {
        status: 'OK',
        queryId: 'q-cross-1',
        sourceIds: args.sourceIds,
        fromNs: args.fromNs,
        toNs: args.toNs,
        columns: args.columns,
        rows: [],
        hasMore: false,
      };
    }
    if (operation === 'query.page') return { status: 'OK', rows: [], hasMore: false };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    await controller.loadSources(undefined, 'D:/Data/model/试验数据');
    assert.equal(controller.getSnapshot().sourceDirectory, 'D:/Data/model/试验数据');
    assert.deepEqual(controller.getSnapshot().selectedSourceIds, []);
    assert.equal(controller.getSnapshot().variables.length, 1);
    assert.equal(controller.getSnapshot().variables[0]?.variableName, 'g_bus_voltage');

    controller.toggleVariable(controller.getSnapshot().variables[0]!);
    const queryId = await controller.openQuery('table');
    assert.equal(queryId, 'q-cross-1');
    const openCall = calls.find(entry => entry.operation === 'query.open');
    assert.deepEqual(openCall?.args.sourceIds, ['rec-1300', 'rec-1405']);
  } finally { controller.dispose(); }
});

test('bulk removal keeps other packet bindings and clears the event context with the last chip', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    const items = ['first', 'second', 'third'].map(packet => liveVariable('TM001', packet));
    controller.appendPending(items, { sourceIds: ['recording-1'] });
    controller.removePendingKeys([historyVariableKey(items[0]), historyVariableKey(items[2])]);
    assert.deepEqual(controller.getSnapshot().pendingVariables, [items[1]]);
    assert.deepEqual(controller.getSnapshot().pendingContext?.sourceIds, ['recording-1']);
    controller.removePendingKeys([historyVariableKey(items[1])]);
    assert.equal(controller.getSnapshot().pendingContext, undefined);
  } finally { controller.dispose(); }
});

test('live history browser resolves full identities and appends without consuming pending event choices', () => {
  const controller = new HistoryController(async () => ({status:'OK'}));
  try {
    const pending = liveVariable('other');
    controller.appendPending([pending], { fromNs: '999999' });
    const first = { ...recordingVariable('rec','A','packet_123'), packetName:'平台状态', group:'平台' };
    const second = { ...recordingVariable('rec','A','packet_456'), packetName:'环境数据', group:'平台' };
    controller.patch({selectedSourceIds:['rec'], variables:[first,second], selectedVariables:[first]});
    const selection = { identity:{telemetryId:'A',sourceId:'source-A',packetId:'packet_456'}, name:'温度' };
    controller.appendBrowsed([selection, selection]);
    const state = controller.getSnapshot();
    assert.deepEqual(state.selectedVariables.map(historyGroupName),['平台状态','环境数据']);
    assert.equal(state.selectedVariables[1]?.recordingId,'rec');
    assert.deepEqual(state.pendingVariables,[pending]);
    assert.equal(state.pendingContext?.fromNs,'999999');
    controller.appendBrowsed([{telemetryId:'A'}]);
    assert.match(controller.getSnapshot().error,/多个匹配项/);
    assert.equal(controller.getSnapshot().selectedVariables.length,2);
  } finally { controller.dispose(); }
});

test('live packet labels survive without a loaded recording catalog', () => {
  const controller = new HistoryController(async () => ({status:'OK'}));
  try {
    controller.appendBrowsed([{name:'电压', packetName:'电源包',identity:{telemetryId:'A',sourceId:'s',packetId:'packet_123'}}]);
    const [row] = controller.getSnapshot().selectedVariables;
    assert.equal(historyGroupName(row!), '电源包');
    assert.equal(row!.packetId,'packet_123');
    assert.equal(historyGroupName({...row!,packetName:'',group:'平台'}), '平台');
    assert.equal(historyGroupName({...row!,packetName:'',group:''}), '未命名分包');
  } finally { controller.dispose(); }
});
