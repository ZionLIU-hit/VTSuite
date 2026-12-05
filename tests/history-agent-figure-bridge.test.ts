import assert from 'node:assert/strict';
import test from 'node:test';
import { borrowedFigureVariableIds, HistoryController, historyTabKey, type Json } from '../packages/vtsuite-history/src/controller.js';
import type { HistoryCall } from '../packages/vtsuite-history/src/remote.js';

const columns = ['x', 'y', 'z', 'signal'].map(id => ({ id, telemetryId: id, name: `变量 ${id}`, unit: 'm' }));

function pendingFigure(requestId: string, plotType: 'time' | 'xy' | 'xyz'): Json {
  return {
    requestId, consumerId: 'history-ui-test', modelId: 'model-1', queryId: 'frozen-query',
    plotType, fromNs: '1700000000000000000', toNs: '1700000003000000000',
    variableIds: ['x', 'y', 'z', 'signal'], sourceIds: ['recording-1'], columns,
    pixelWidth: 900, valueMode: 'decoded',
    ...(plotType === 'xy' ? { xTelemetryId: 'x', yTelemetryIds: ['y'], xValueMode: 'raw', yValueMode: 'decoded', toleranceNs: '2000000' } : {}),
    ...(plotType === 'xyz' ? { trajectories: [{ id: 'track-one', xTelemetryId: 'x', yTelemetryId: 'y', zTelemetryId: 'z',
      xValueMode: 'raw', yValueMode: 'decoded', zValueMode: 'decoded', toleranceNs: '5000000' }] } : {}),
  };
}

test('Agent figures borrow the original frozen query and keep same-query tabs distinct', async () => {
  const calls: Array<{ operation: string; args: Json }> = [];
  const call: HistoryCall = async (operation, args) => { calls.push({ operation, args: args as Json }); return { status: 'OK' }; };
  const controller = new HistoryController(call, 'model-1');
  try {
    const xyId = controller.attachBorrowedFigure(pendingFigure('request-xy', 'xy'));
    const xyzId = controller.attachBorrowedFigure(pendingFigure('request-xyz', 'xyz'));
    const state = controller.getSnapshot();
    assert.equal(state.tabs.length, 2);
    assert.equal(state.tabs[0]?.queryId, 'frozen-query');
    assert.equal(state.tabs[1]?.queryId, 'frozen-query');
    assert.notEqual(xyId, xyzId);
    assert.deepEqual(state.tabs.map(historyTabKey), [xyId, xyzId]);
    assert.equal(state.activeTabId, xyzId);

    const xy = state.tabs[0]!;
    assert.equal(xy.borrowedFigure?.requestId, 'request-xy');
    assert.deepEqual(borrowedFigureVariableIds(pendingFigure('request-xy', 'xy')), ['x', 'y']);
    assert.equal(xy.figure?.panels[0]?.type, 'xy');
    assert.deepEqual(xy.figure?.panels[0]?.ids, ['x', 'y']);
    assert.equal(xy.figure?.panels[0]?.xId, 'x');
    assert.equal(xy.figure?.panels[0]?.valueModes?.x, 'raw');
    assert.equal(xy.figure?.panels[0]?.valueModes?.y, 'decoded');
    assert.equal(xy.plotFromNs, '1700000000000000000');
    assert.equal(xy.plotToNs, '1700000003000000000');
    assert.equal(xy.useRequestedPlotWindow, true);

    const xyz = state.tabs[1]!;
    assert.deepEqual(xyz.figure?.panels[0]?.trajectories?.map(track => [track.id, track.xId, track.yId, track.zId]),
      [['track-one', 'x', 'y', 'z']]);
    assert.equal(xyz.figure?.panels[0]?.trajectories?.[0]?.xValueMode, 'raw');
    assert.equal(calls.some(item => item.operation === 'query.open'), false);
  } finally { controller.dispose(); }
});

test('closing a borrowed figure releases only that request reference, never the frozen query', async () => {
  const calls: Array<{ operation: string; args: Json }> = [];
  const call: HistoryCall = async (operation, args) => { calls.push({ operation, args: args as Json }); return { status: 'OK' }; };
  const controller = new HistoryController(call, 'model-1');
  try {
    const first = controller.attachBorrowedFigure(pendingFigure('request-time', 'time'));
    const second = controller.attachBorrowedFigure(pendingFigure('request-xy', 'xy'));
    await controller.closeTab(first);
    assert.deepEqual(controller.getSnapshot().tabs.map(tab => tab.borrowedFigure?.requestId), ['request-xy']);
    assert.deepEqual(calls.map(item => item.operation), ['query.figure.release']);
    assert.equal(calls[0]?.args.queryId, 'frozen-query');
    assert.equal(calls[0]?.args.requestId, 'request-time');
    assert.equal(calls[0]?.args.consumerId, 'history-ui-test');
    assert.equal(calls[0]?.args.modelId, 'model-1');
    assert.equal(calls.some(item => item.operation === 'query.close'), false);

    await controller.closeTab(second);
    assert.deepEqual(calls.map(item => item.operation), ['query.figure.release', 'query.figure.release']);
    assert.equal(controller.getSnapshot().tabs.length, 0);
  } finally { controller.dispose(); }
});

test('model changes release all borrowed requests in the previous scope without closing them', () => {
  const calls: Array<{ operation: string; args: Json }> = [];
  const call: HistoryCall = async (operation, args) => { calls.push({ operation, args: args as Json }); return { status: 'OK' }; };
  const controller = new HistoryController(call, 'model-1');
  controller.attachBorrowedFigure(pendingFigure('request-1', 'time'));
  controller.attachBorrowedFigure(pendingFigure('request-2', 'xyz'));
  controller.selectModel('model-2');
  try {
    assert.deepEqual(calls.map(item => item.operation), ['query.figure.release', 'query.figure.release']);
    assert.deepEqual(calls.map(item => item.args.modelId), ['model-1', 'model-1']);
    assert.equal(calls.some(item => item.operation === 'query.close'), false);
    assert.equal(controller.getSnapshot().tabs.length, 0);
  } finally { controller.dispose(); }
});
