import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryController, MAX_HISTORY_VARIABLES, type HistoryVariable } from '../packages/vtsuite-history/src/controller.js';
import type { HistoryCall } from '../packages/vtsuite-history/src/remote.js';

function archivedVariable(sourceId: string, telemetryId: string): HistoryVariable {
  return {
    id: `${sourceId}-${telemetryId}`,
    telemetryId,
    name: `变量 ${telemetryId}`,
    sourceId,
    sourceType: 'native',
  };
}

test('telemetry selections survive source selection and resolve to the chosen archive identity', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'archive-1', name: '共享录制 1' }] };
    if (operation === 'variables.list') return { status: 'OK', variables: [archivedVariable(String(args.sourceId), 'TM001')] };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.appendPending([{ id: 'TM001', telemetryId: 'TM001', name: '电压', sourceId: 'live/source', sourceType: 'native' }]);
    assert.equal(controller.confirmPending().remaining, 0);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.id, 'TM001');

    await controller.loadSources('native');
    await controller.setSelectedSources(['archive-1']);

    assert.equal(controller.getSnapshot().selectedVariables.length, 1);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.id, 'archive-1-TM001');
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, []);
  } finally { controller.dispose(); }
});

test('loading a query template refreshes its source and remaps the saved variables', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'archive-1', name: '共享录制 1' }] };
    if (operation === 'variables.list') return { status: 'OK', variables: [archivedVariable(String(args.sourceId), 'TM001')] };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.patch({ templates: [{ name: '电压模板', sourceType: 'native',
      variables: [archivedVariable('archive-1', 'TM001')], sampling: 'second' }] });
    await controller.loadTemplate(0);

    assert.deepEqual(controller.getSnapshot().selectedSourceIds, ['archive-1']);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.id, 'archive-1-TM001');
    assert.equal(controller.getSnapshot().sampling, 'second');
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, []);
  } finally { controller.dispose(); }
});

test('same telemetry ID in multiple sources remains unresolved and cannot open a query', async () => {
  const requests: string[] = [];
  const call: HistoryCall = async (operation, args) => {
    requests.push(operation);
    if (operation === 'sources.list') return { status: 'OK', sources: [
      { id: 'archive-1', name: '共享录制 1' }, { id: 'archive-2', name: '共享录制 2' },
    ] };
    if (operation === 'variables.list') return {
      status: 'OK', variables: [archivedVariable(String(args.sourceId), 'TM001')],
    };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.appendPending([{ id: 'TM001', telemetryId: 'TM001', name: '电压', sourceId: 'live/source', sourceType: 'native' }]);
    controller.confirmPending();
    await controller.loadSources('native');
    await controller.setSelectedSources(['archive-1', 'archive-2']);
    await controller.openQuery();

    assert.equal(controller.getSnapshot().selectedVariables.length, 1);
    assert.match(controller.getSnapshot().variableResolutionIssues[0] ?? '', /多个匹配项/);
    assert.match(controller.getSnapshot().error, /多个匹配项/);
    assert.equal(requests.includes('query.open'), false);
  } finally { controller.dispose(); }
});

test('different packet references that collapse to one Oracle telemetry row stay pending with an explanation', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'archive-1', name: '共享录制 1' }] };
    if (operation === 'variables.list') return { status: 'OK', variables: [archivedVariable(String(args.sourceId), 'TM001')] };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.appendPending([
      { id: 'TM001', telemetryId: 'TM001', name: '来源 A 电压', sourceId: '', referenceSourceId: 'source-A', packetId: 'packet-1', sourceType: 'native' },
      { id: 'TM001', telemetryId: 'TM001', name: '来源 B 电压', sourceId: '', referenceSourceId: 'source-B', packetId: 'packet-2', sourceType: 'native' },
    ]);
    assert.equal(controller.getSnapshot().pendingVariables.length, 2);
    await controller.loadSources('native');
    await controller.setSelectedSources(['archive-1']);

    const confirmation = controller.confirmPending();
    assert.equal(confirmation.remaining, 2);
    assert.equal(controller.getSnapshot().selectedVariables.length, 0);
    assert.equal(controller.getSnapshot().pendingVariables.length, 2);
    assert.match(controller.getSnapshot().pendingError, /无法安全映射/);

    controller.removePending(controller.getSnapshot().pendingVariables[0]!);
    assert.equal(controller.confirmPending().remaining, 0);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.id, 'archive-1-TM001');
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, []);
    assert.equal(controller.getSnapshot().pendingError, '');
  } finally { controller.dispose(); }
});

test('variable-directory refresh does not collapse distinct source and packet selections', async () => {
  const call: HistoryCall = async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'archive-1', name: '共享录制 1' }] };
    if (operation === 'variables.list') return { status: 'OK', variables: [archivedVariable(String(args.sourceId), 'TM001')] };
    return { status: 'OK' };
  };
  const controller = new HistoryController(call);
  try {
    controller.patch({ selectedVariables: [
      { id: 'TM001', telemetryId: 'TM001', name: '来源 A 电压', sourceId: '', referenceSourceId: 'source-A', packetId: 'packet-1', sourceType: 'native' },
      { id: 'TM001', telemetryId: 'TM001', name: '来源 B 电压', sourceId: '', referenceSourceId: 'source-B', packetId: 'packet-2', sourceType: 'native' },
    ] });
    await controller.loadSources('native');
    await controller.setSelectedSources(['archive-1']);

    assert.equal(controller.getSnapshot().selectedVariables.length, 2);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.referenceSourceId, 'source-A');
    assert.equal(controller.getSnapshot().selectedVariables[1]?.referenceSourceId, 'source-B');
    assert.match(controller.getSnapshot().variableResolutionIssues[0] ?? '', /无法安全映射/);
  } finally { controller.dispose(); }
});

test('confirming pending variables preserves previously unresolved selected-variable diagnostics', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    controller.patch({ variableResolutionIssues: ['已选变量仍未匹配到来源。'] });
    controller.appendPending([{ id: 'B', name: '待加入变量', sourceId: 'live/source', sourceType: 'native' }]);
    controller.confirmPending();
    assert.deepEqual(controller.getSnapshot().variableResolutionIssues, ['已选变量仍未匹配到来源。']);
  } finally { controller.dispose(); }
});

test('pending selection preserves every item beyond the query limit and accepts the remainder after capacity is freed', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    const pending = Array.from({ length: MAX_HISTORY_VARIABLES + 1 }, (_, index) => ({
      id: `TM${String(index).padStart(3, '0')}`,
      telemetryId: `TM${String(index).padStart(3, '0')}`,
      name: `变量 ${index}`,
      sourceId: 'live/source',
      sourceType: 'native' as const,
    }));
    controller.appendPending(pending);
    assert.equal(controller.getSnapshot().pendingVariables.length, MAX_HISTORY_VARIABLES + 1);

    const first = controller.confirmPending();
    assert.equal(first.added, MAX_HISTORY_VARIABLES);
    assert.equal(first.remaining, 1);
    assert.equal(controller.getSnapshot().selectedVariables.length, MAX_HISTORY_VARIABLES);
    assert.equal(controller.getSnapshot().pendingVariables.length, 1);
    assert.match(controller.getSnapshot().pendingError, /还有 1 项保留待确认/);

    controller.removeVariable(controller.getSnapshot().selectedVariables[0]!);
    const second = controller.confirmPending();
    assert.equal(second.added, 1);
    assert.equal(second.remaining, 0);
    assert.equal(controller.getSnapshot().selectedVariables.length, MAX_HISTORY_VARIABLES);
    assert.equal(controller.getSnapshot().pendingVariables.length, 0);
  } finally { controller.dispose(); }
});

test('closing the pending picker does not clear variables already in the query draft', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    const selected: HistoryVariable = { id: 'A', name: '已有变量', sourceId: 'record', sourceType: 'native' };
    controller.patch({ selectedVariables: [selected] });
    controller.appendPending([{ id: 'B', name: '待加入变量', sourceId: 'live/source', sourceType: 'native' }]);
    controller.patch({ pendingVariables: [], pendingContext: undefined, pendingError: '' });
    assert.deepEqual(controller.getSnapshot().selectedVariables, [selected]);
  } finally { controller.dispose(); }
});
