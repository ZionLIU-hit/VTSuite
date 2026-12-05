import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeFailure, type RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { HistoryService, historyAgentOperations, type HistoryRecord } from '../packages/vtsuite-history/src/service.js';
import { apply as applyHistory } from '../packages/vtsuite-history/src/index.js';
import { unzipSync } from 'fflate';

async function setup() {
  const root = path.resolve('.local/tests/history-host');
  await mkdir(root, { recursive: true });
  const stateDirectory = await mkdtemp(path.join(root, 'fixture-'));
  const recordingDirectory = await mkdtemp(path.join(root, 'recordings-'));
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(stateDirectory, 'catalog.json') });
  const model = await library.catalog.create({ name: '历史测试型号' }, signal);
  const otherModel = await library.catalog.create({ name: '其他型号' }, signal);
  const inputs: { method: string; args: HistoryRecord }[] = [];
  let nextQuery = 0;
  let leases = 0;
  const runtime = {
    options: { stateDirectory },
    status: () => ({ state: 'READY' }),
    async acquire() { leases++; return async () => { leases--; }; },
    async call(method: string, args: HistoryRecord) {
      inputs.push({ method, args });
      if (method === 'tm.history.sources') {
        if (typeof args.directory !== 'string' || !existsSync(args.directory))
          throw new RuntimeFailure('SOURCE_DIRECTORY_MISSING', '录制目录不可用。');
        return { status: 'OK', directory: args.directory,
          sources: [{ id: 'S1', recordingId: 'S1', displayName: '测试录制', startedNs: '1760000000000000000' }] };
      }
      if (method === 'tm.history.open') return {
        status: 'OK', queryId: 'fixture-query-' + ++nextQuery,
        columns: [{ id: 'V1', name: '压力' }, { id: 'V2', name: '压力', unit: 'Pa' }],
      };
      if (method === 'tm.history.page') {
        const last = args.afterCursor === '1';
        return { status: 'OK', hasMore: !last, nextCursor: last ? null : '1',
          columns: [], rows: [{ timeNs: last ? '1760000000000000001' : '1760000000000000000',
            session: last ? 'S2' : 'S1', sequence: '9007199254740993', values: {
              [last ? 'V2' : 'V1']: { raw: '18446744073709551615', engineering: '1.25' },
            } }] };
      }
      if (method === 'tm.history.packet') return { status: 'OK', packet: { datagram_hex: 'AB'.repeat(50 * 1024) } };
      if (method === 'tm.history.replay.open') return { status: 'OK', queryId: args.queryId, replayId: 'fixture-replay-1', timeNs: '1760000000000000000' };
      if (method === 'tm.history.replay.seek') return {
        status: 'OK', timeNs: args.targetNs, timelineId: 'receive',
        values: [{ telemetryId: 'V1', referenceSourceId: 'RTU', packetId: 'P1', hasData: true, quality: 'VALID' }],
        gaps: [],
      };
      return { status: 'OK' };
    },
  };
  const service = new HistoryService(runtime as unknown as RuntimeManager, library);
  return { service, inputs, signal, model, otherModel, library, runtime, stateDirectory, recordingDirectory, activeLeases: () => leases };
}

test('stores only the selected SQLite recording directory in the current profile', async () => {
  const { service, signal, stateDirectory, recordingDirectory, model, inputs, activeLeases } = await setup();
  try {
    const result = await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    assert.equal(result.directory, recordingDirectory);
    assert.equal((result.sources as HistoryRecord[])[0]?.recordingId, 'S1');
    const file = await readFile(path.join(stateDirectory, 'history-source-directories.json'), 'utf8');
    assert.equal(JSON.parse(file)['model:' + model.id], recordingDirectory);
    const request = inputs.at(-1)!;
    assert.equal(request.method, 'tm.history.sources');
    assert.equal(request.args.directory, recordingDirectory);
    assert.equal(request.args.modelId, model.id);
    assert.equal((request.args.scope as HistoryRecord).modelId, model.id);
    assert.deepEqual([...historyAgentOperations].sort(), [
      'agent.replay.close', 'agent.replay.open', 'agent.replay.seek',
      'query.change', 'query.close', 'query.describe', 'query.export', 'query.intervals',
      'query.open', 'query.open_plot', 'query.packet', 'query.page', 'query.plot', 'query.report.agent',
      'query.sample', 'query.statistics', 'sources.list', 'variables.list',
    ]);
    await assert.rejects(service.forAgent('settings.get', {}, undefined, signal), { code: 'METHOD_DENIED' });
    assert.equal(activeLeases(), 1);
  } finally { await service.dispose(); }
  assert.equal(activeLeases(), 0);
});

test('registered Agent variable tool retains sourceId-only arguments', async () => {
  const { service, signal, model, library, runtime, recordingDirectory, inputs } = await setup();
  let toolService: HistoryService | undefined;
  try {
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    await library.catalog.bindSession(model.id, 'history-agent-session', signal);
    const registered: HistoryRecord[] = [];
    const context = {
      tools: { register(tool: HistoryRecord) { registered.push(tool); } },
      vtsuiteRuntime: runtime,
      get: () => library,
      provide: (_name: string, value: HistoryService) => { toolService = value; },
      effect: (install: () => () => void) => { install(); },
      plugin: () => undefined,
    };
    applyHistory(context as never);
    assert.deepEqual(registered.map(tool => tool.name).sort(), [
      'vtsuite_history_close', 'vtsuite_history_describe',
      'vtsuite_history_export', 'vtsuite_history_find_change', 'vtsuite_history_find_intervals',
      'vtsuite_history_open', 'vtsuite_history_open_plot', 'vtsuite_history_packet',
      'vtsuite_history_page', 'vtsuite_history_plot',
      'vtsuite_history_replay_close', 'vtsuite_history_replay_open', 'vtsuite_history_replay_seek',
      'vtsuite_history_report',
      'vtsuite_history_sample', 'vtsuite_history_sources',
      'vtsuite_history_statistics', 'vtsuite_history_variables',
    ]);
    const paramsFor = (suffix: string) => registered.find(tool => tool.name === `vtsuite_history_${suffix}`)!.parameters as HistoryRecord;
    const replaySeekParams = paramsFor('replay_seek');
    const replaySeekRequired = replaySeekParams.required as string[];
    assert.ok(['queryId', 'replayId', 'targetNs'].every(name => replaySeekRequired.includes(name)));
    assert.equal(((paramsFor('report').properties as HistoryRecord).figureRequestIds as HistoryRecord).type, 'array');
    assert.equal(((paramsFor('open_plot').properties as HistoryRecord).capturePng as HistoryRecord).type, 'boolean');
    const variablesTool = registered.find(tool => tool.name === 'vtsuite_history_variables')!;
    const required = (variablesTool.parameters as { required?: string[] }).required ?? [];
    assert.equal(required.includes('sourceId'), true);
    const properties = (variablesTool.parameters as HistoryRecord).properties as HistoryRecord;
    assert.equal((properties.sourceId as HistoryRecord).type, 'string');
    assert.equal(properties.recordingId, undefined);
    await (variablesTool.execute as (args: HistoryRecord, execution: HistoryRecord) => Promise<unknown>)(
      { modelId: model.id, sourceId: 'S1', offset: 0, limit: 500 },
      { agent: { id: 'history-agent-session' }, signal },
    );
    const native = inputs.at(-1)!;
    assert.equal(native.method, 'tm.history.variables');
    assert.equal(native.args.recordingId, 'S1');
    assert.equal(native.args.sourceId, undefined);
  } finally {
    await toolService?.dispose();
    await service.dispose();
  }
});

test('Agent query tools retain the six legacy names and expose frozen sample, change, describe and statistics calls', async () => {
  const { service, signal, model, library, runtime, recordingDirectory, inputs } = await setup();
  let toolService: HistoryService | undefined;
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'history-query-agent', signal);
    const registered: HistoryRecord[] = [];
    const context = {
      tools: { register(tool: HistoryRecord) { registered.push(tool); } },
      vtsuiteRuntime: runtime,
      get: () => library,
      provide: (_name: string, value: HistoryService) => { toolService = value; },
      effect: (install: () => () => void) => { install(); },
      plugin: () => undefined,
    };
    applyHistory(context as never);
    const run = async (name: string, args: HistoryRecord) => {
      const tool = registered.find(item => item.name === 'vtsuite_history_' + name);
      assert.ok(tool, 'registered Agent tool ' + name);
      return (tool!.execute as (args: HistoryRecord, execution: HistoryRecord) => Promise<unknown>)(
        { modelId: model.id, ...args }, { agent: { id: 'history-query-agent' }, signal },
      );
    };

    await run('sources', {
      directory: recordingDirectory, keyword: 'pressure',
      fromNs: '1760000000000000000', toNs: '1760000001000000000', limit: 10, offset: 0,
    });
    assert.deepEqual(Object.fromEntries(Object.entries(inputs.at(-1)!.args).filter(([key]) =>
      ['keyword', 'fromNs', 'toNs'].includes(key))), {
      keyword: 'pressure', fromNs: '1760000000000000000', toNs: '1760000001000000000',
    });

    await run('variables', { sourceId: 'S1', keyword: 'pressure', limit: 10, offset: 0 });
    assert.equal(inputs.at(-1)?.method, 'tm.history.variables');
    assert.equal(inputs.at(-1)?.args.keyword, 'pressure');
    assert.equal(inputs.at(-1)?.args.recordingId, 'S1');

    await run('open', { sourceIds: ['S1'], variableIds: ['V1', 'V2'], fromNs: '1760000000000000000', toNs: '1760000001000000000' });
    const queryId = String(inputs.at(-1)?.method === 'tm.history.open' ? 'fixture-query-1' : '');
    await run('describe', { queryId });
    assert.equal(inputs.at(-1)?.method, 'tm.history.describe');

    const sampleIdentity = {
      recordingId: 'S1', telemetryId: 'V1', sequence: '9007199254740993', timeNs: '1760000000000000000',
      logicalFrame: 1, observationOrdinal: 2, source: 'device', channel: 'main', clockDomain: 'domain-1', segment: '7',
    };
    await run('sample', { queryId, variableId: 'V1', sampleIdentity });
    assert.equal(inputs.at(-1)?.method, 'tm.history.sample');
    assert.equal((inputs.at(-1)?.args.sampleIdentity as HistoryRecord).sequence, '9007199254740993');

    await run('sample', { queryId, variableId: 'V1', targetNs: '1760000000000000001', valueMode: 'raw' });
    assert.equal(inputs.at(-1)?.args.targetNs, '1760000000000000001');
    assert.equal(inputs.at(-1)?.args.valueMode, 'raw');
    await assert.rejects(service.forAgent('query.sample', {
      queryId, variableId: 'V1', sampleIdentity, targetNs: '1760000000000000001',
    }, 'history-query-agent', signal), { code: 'INVALID_SAMPLE_SELECTOR' });
    await assert.rejects(service.forAgent('query.sample', {
      queryId, variableId: 'V1',
    }, 'history-query-agent', signal), { code: 'INVALID_SAMPLE_SELECTOR' });

    const nextAnchor = { ...sampleIdentity, sequence: '9007199254740994', timeNs: '1760000000000000001' };
    await run('find_change', {
      queryId, variableId: 'V1', direction: 'next', valueMode: 'decoded', nextAnchor, threshold: 0.25,
    });
    assert.equal(inputs.at(-1)?.method, 'tm.history.change');
    assert.deepEqual(inputs.at(-1)?.args.nextAnchor, nextAnchor);
    assert.equal(inputs.at(-1)?.args.valueMode, 'decoded');
    assert.equal(inputs.at(-1)?.args.threshold, 0.25);

    await run('statistics', { queryId, valueMode: 'raw' });
    assert.equal(inputs.at(-1)?.method, 'tm.history.statistics');
    assert.equal(inputs.at(-1)?.args.valueMode, 'raw');
    assert.equal(inputs.at(-1)?.args.variableIds, undefined);
    await run('statistics', { queryId, variableIds: ['V1', 'V2'], valueMode: 'decoded' });
    assert.deepEqual(inputs.at(-1)?.args.variableIds, ['V1', 'V2']);

    await run('find_intervals', {
      queryId, variableId: 'V1', valueMode: 'decoded',
      condition: { kind: 'numeric', operator: 'lt', value: '1.25' }, minDurationNs: '1000', limit: 25,
    });
    assert.equal(inputs.at(-1)?.method, 'tm.history.intervals');
    assert.deepEqual(inputs.at(-1)?.args.condition, { kind: 'numeric', operator: 'lt', value: '1.25' });
    assert.equal(inputs.at(-1)?.args.minDurationNs, '1000');

    await run('plot', {
      queryId, plotType: 'xy', variableIds: ['V1', 'V2'], fromNs: '1760000000000000000',
      toNs: '1760000001000000000', pixelWidth: 760, xTelemetryId: 'V1', yTelemetryIds: ['V2'],
    });
    assert.equal(inputs.at(-1)?.method, 'tm.history.plot');
    assert.equal(inputs.at(-1)?.args.summaryOnly, true);
    assert.equal(inputs.at(-1)?.args.plotType, 'xy');

    const output = await run('export', {
      queryId, format: 'csv', filename: 'agent-export', fromNs: '1760000000000000000',
      toNs: '1760000001000000000', variableIds: ['V1'], sampling: 'second',
      valueMode: 'both', replaceExisting: false,
    }) as HistoryRecord;
    assert.equal(output.status, 'OK');
    assert.equal(output.queryId, queryId);
    assert.equal(output.sampling, 'second');
    assert.equal(output.fromNs, '1760000000000000000');
    assert.equal(output.toNs, '1760000001000000000');
    assert.equal(output.variableIds instanceof Array, true);
    assert.equal(typeof output.path, 'string');
    const exportPages = inputs.filter(input => input.method === 'tm.history.page');
    assert.ok(exportPages.length > 0);
    assert.ok(exportPages.every(input => input.args.queryId === queryId
      && input.args.sampling === 'second' && input.args.fromNs === '1760000000000000000'
      && input.args.toNs === '1760000001000000000' && input.args.variableIds instanceof Array));
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1,
      'export pages the existing frozen query instead of opening a replacement query');
    const defaultWindowExport = await run('export', {
      queryId, format: 'csv', filename: 'agent-export-column-order', variableIds: ['V2', 'V1'],
      sampling: 'raw', valueMode: 'raw',
    }) as HistoryRecord;
    assert.deepEqual(defaultWindowExport.variableIds, ['V2', 'V1']);
    const orderedPage = inputs.filter(input => input.method === 'tm.history.page').at(-1)!;
    assert.equal(orderedPage.args.queryId, queryId);
    assert.equal(orderedPage.args.fromNs, '1760000000000000000');
    assert.equal(orderedPage.args.toNs, '1760000001000000000');
    assert.deepEqual(orderedPage.args.variableIds, ['V2', 'V1']);
    const orderedCsv = await readFile(String(defaultWindowExport.path), 'utf8');
    assert.ok(orderedCsv.indexOf('压力 · V2 · Pa · 源码') < orderedCsv.indexOf('压力 · V1 · 源码'),
      'export keeps the Agent-selected column order');
  } finally {
    await toolService?.dispose();
    await service.dispose();
  }
});

test('Agent open_plot waits for the UI to render the same existing query and acknowledges its plot contract', async () => {
  const { service, signal, model, library, recordingDirectory, inputs } = await setup();
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'plot-agent-session', signal);
    await service.forAgent('sources.list', { directory: recordingDirectory }, 'plot-agent-session', signal);
    const { queryId } = await service.forAgent('query.open', {
      sourceIds: ['S1'], variableIds: ['V1', 'V2'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, 'plot-agent-session', signal) as HistoryRecord;
    const waitingUi = service.forUi('query.figure.pending', {
      modelId: model.id, consumerId: 'fixture-history-window',
    }, signal);
    await new Promise(resolve => setTimeout(resolve, 5));
    const opening = service.forAgent('query.open_plot', {
      queryId, plotType: 'xy', variableIds: ['V1', 'V2'], xTelemetryId: 'V1', yTelemetryIds: ['V2'], capturePng: true,
    }, 'plot-agent-session', signal);
    const delivered = await waitingUi as HistoryRecord;
    const request = delivered.request as HistoryRecord;
    assert.equal(request.queryId, queryId);
    assert.equal(request.plotType, 'xy');
    assert.deepEqual(request.variableIds, ['V1', 'V2']);
    assert.equal(request.fromNs, '1760000000000000000');
    assert.equal(request.toNs, '1760000001000000000');
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1);
    const secondWindow = new AbortController();
    const competingUi = service.forUi('query.figure.pending', {
      modelId: model.id, consumerId: 'another-history-window',
    }, secondWindow.signal);
    await new Promise(resolve => setTimeout(resolve, 5));
    secondWindow.abort(new Error('second window closed'));
    await assert.rejects(competingUi);
    const renderedAck = {
      modelId: model.id, requestId: request.requestId, consumerId: request.consumerId, status: 'rendered', queryId,
      plotType: 'xy', fromNs: request.fromNs, toNs: request.toNs,
      variableIds: request.variableIds, axes: { plotType: 'xy', variableIds: ['V1', 'V2'], xId: 'V1', yIds: ['V2'] },
      pointCount: 12,
    };
    await assert.rejects(service.forUi('query.figure.ack', { ...renderedAck, queryId: 'different-query' }, signal),
      { code: 'INVALID_PLOT_ACK' });
    await assert.rejects(service.forUi('query.figure.ack', renderedAck, signal), { code: 'INVALID_ARGUMENT' });
    const accepted = await service.forUi('query.figure.ack', {
      ...renderedAck, pngBase64: Buffer.from('89504e470d0a1a0a0000000d494844520000000800000005', 'hex').toString('base64'),
    }, signal);
    assert.equal(accepted.accepted, true);
    const result = await opening;
    assert.equal(result.opened, true);
    assert.equal(result.queryId, queryId);
    assert.equal(result.pointCount, '12');
    assert.equal(result.capturedFigure, true);
    await assert.rejects(service.forAgent('query.report.agent', {
      queryId, figureRequestIds: ['not-a-captured-figure'],
    }, 'plot-agent-session', signal), { code: 'REPORT_FIGURE_NOT_FOUND' });
    await assert.rejects(service.forAgent('query.report.agent', {
      queryId, figureRequestIds: [request.requestId], fromNs: '1760000000000000001', toNs: '1760000001000000000',
    }, 'plot-agent-session', signal), { code: 'REPORT_FIGURE_RANGE_MISMATCH' });
    await assert.rejects(service.forAgent('query.report.agent', {
      queryId, plotImages: [],
    }, 'plot-agent-session', signal), { code: 'INVALID_REPORT_IMAGES' });
    const report = await service.forAgent('query.report.agent', {
      queryId, figureRequestIds: [request.requestId], filename: 'Agent历史报告',
    }, 'plot-agent-session', signal);
    assert.equal(report.status, 'OK');
    const reportFiles = unzipSync(await readFile(String(report.path)));
    const reportBody = new TextDecoder().decode(reportFiles['word/document.xml']);
    assert.match(reportBody, /图 1 · XY 图/);
    assert.ok(reportFiles['word/media/history.png']);
  } finally { await service.dispose(); }
});

test('borrowed figures keep an Agent-owned frozen query alive whichever side releases first', async () => {
  const { service, signal, model, library, recordingDirectory, inputs } = await setup();
  const agentId = 'query-owner-session';
  const consumerId = 'history-window';
  const requestPlot = async (queryId: string, variableIds: string[]) => {
    const pending = service.forUi('query.figure.pending', {
      modelId: model.id, consumerId,
    }, signal);
    await new Promise(resolve => setTimeout(resolve, 5));
    const opening = service.forAgent('query.open_plot', {
      queryId, plotType: 'time', variableIds,
    }, agentId, signal);
    const response = await pending as HistoryRecord;
    const request = response.request as HistoryRecord;
    await service.forUi('query.figure.ack', {
      modelId: model.id, consumerId, requestId: request.requestId,
      status: 'rendered', queryId, plotType: 'time',
      fromNs: request.fromNs, toNs: request.toNs, variableIds,
      axes: { plotType: 'time', variableIds }, pointCount: 1,
    }, signal);
    return { requestId: request.requestId, opening };
  };
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, agentId, signal);
    await service.forAgent('sources.list', { directory: recordingDirectory }, agentId, signal);

    const openedByAgent = await service.forAgent('query.open', {
      sourceIds: ['S1'], variableIds: ['V1'], fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, agentId, signal) as HistoryRecord;
    const firstQuery = String(openedByAgent.queryId);
    const first = await requestPlot(firstQuery, ['V1']);
    assert.equal((await first.opening as HistoryRecord).opened, true);
    const agentClose = await service.forAgent('query.close', { queryId: firstQuery }, agentId, signal) as HistoryRecord;
    assert.equal(agentClose.retainedByUi, true);
    assert.equal(inputs.filter(input => input.method === 'tm.history.close' && input.args.queryId === firstQuery).length, 0);
    await assert.rejects(service.forAgent('query.describe', { queryId: firstQuery }, agentId, signal),
      { code: 'QUERY_NOT_FOUND' });
    await service.forUi('query.page', { modelId: model.id, queryId: firstQuery }, signal);
    await service.forUi('query.figure.release', {
      modelId: model.id, queryId: firstQuery, requestId: first.requestId, consumerId,
    }, signal);
    assert.equal(inputs.filter(input => input.method === 'tm.history.close' && input.args.queryId === firstQuery).length, 1,
      'last UI release closes the Native query after its Agent owner has released it');

    const openedAgain = await service.forAgent('query.open', {
      sourceIds: ['S1'], variableIds: ['V1'], fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, agentId, signal) as HistoryRecord;
    const secondQuery = String(openedAgain.queryId);
    const second = await requestPlot(secondQuery, ['V1']);
    assert.equal((await second.opening as HistoryRecord).opened, true);
    await service.forUi('query.figure.release', {
      modelId: model.id, queryId: secondQuery, requestId: second.requestId, consumerId,
    }, signal);
    assert.equal(inputs.filter(input => input.method === 'tm.history.close' && input.args.queryId === secondQuery).length, 0,
      'closing the borrowed UI tab leaves the Agent-owned query available');
    await service.forAgent('query.describe', { queryId: secondQuery }, agentId, signal);
    await service.forAgent('query.close', { queryId: secondQuery }, agentId, signal);
    assert.equal(inputs.filter(input => input.method === 'tm.history.close' && input.args.queryId === secondQuery).length, 1);
  } finally { await service.dispose(); }
});

test('an Agent can open a recording it listed without changing the operator directory', async () => {
  const { service, signal, model, library, recordingDirectory, inputs } = await setup();
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'agent-selects-recording', signal);
    await service.forAgent('sources.list', { directory: recordingDirectory }, 'agent-selects-recording', signal);
    await service.forAgent('variables.list', { sourceId: 'S1' }, 'agent-selects-recording', signal);
    assert.equal(inputs.at(-1)?.args.directory, recordingDirectory);
    await service.forAgent('query.open', {
      sourceIds: ['S1'], variableIds: ['V1'], fromNs: '1', toNs: '2',
    }, 'agent-selects-recording', signal);
    assert.equal(inputs.at(-1)?.args.directory, recordingDirectory);
    await assert.rejects(service.forUi('sources.list', { modelId: model.id }, signal),
      (error: unknown) => (error as { code: string }).code === 'RECORDING_DIRECTORY_REQUIRED');
  } finally { await service.dispose(); }
});

test('a selected local recording directory works from the independent workstation scope', async () => {
  const { service, recordingDirectory, stateDirectory, inputs, signal } = await setup();
  try {
    await service.forUi('sources.list', { directory: recordingDirectory }, signal);
    const { queryId } = await service.forUi('query.open', {
      sourceIds: ['S1'], variableIds: ['V1'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, signal);
    assert.equal(queryId, 'fixture-query-1');
    await service.forUi('query.page', { queryId }, signal);
    const page = inputs.at(-1)!;
    assert.equal(page.args.modelId, 'workstation');
    assert.equal((page.args.scope as HistoryRecord).modelId, 'workstation');
    assert.equal(page.args.directory, recordingDirectory);
    assert.equal(JSON.parse(await readFile(path.join(stateDirectory, 'history-source-directories.json'), 'utf8')).workstation, recordingDirectory);
  } finally { await service.dispose(); }
});

test('a failed directory scan does not replace the last usable profile directory', async () => {
  const { service, recordingDirectory, stateDirectory, signal, model } = await setup();
  try {
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const missing = path.join(path.dirname(recordingDirectory), 'missing-recordings');
    await assert.rejects(service.forUi('sources.list', { modelId: model.id, directory: missing }, signal),
      { code: 'SOURCE_DIRECTORY_MISSING' });
    const persisted = JSON.parse(await readFile(path.join(stateDirectory, 'history-source-directories.json'), 'utf8'));
    assert.equal(persisted['model:' + model.id], recordingDirectory);
    await service.forUi('query.open', {
      modelId: model.id, sourceIds: ['S1'], variableIds: ['V1'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, signal);
  } finally { await service.dispose(); }
});

test('query handles pin the selected recording directory and cannot cross a model boundary', async () => {
  const { service, model, otherModel, inputs, signal, recordingDirectory } = await setup();
  try {
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const { queryId } = await service.forUi('query.open', {
      modelId: model.id, sourceIds: ['S1'], variableIds: ['V1'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, signal);
    assert.equal(queryId, 'fixture-query-1');
    await assert.rejects(service.forUi('query.page', { modelId: otherModel.id, queryId }, signal), { code: 'QUERY_NOT_FOUND' });
    await service.forUi('sources.list', { modelId: model.id, directory: path.dirname(recordingDirectory) }, signal);
    await service.forUi('query.page', { modelId: model.id, queryId }, signal);
    const page = inputs.at(-1)!;
    assert.equal(page.method, 'tm.history.page');
    assert.equal(page.args.directory, recordingDirectory);
    assert.equal(page.args.modelId, model.id);
    assert.equal((page.args.scope as HistoryRecord).modelId, model.id);
  } finally { await service.dispose(); }
});

test('exports a frozen query across pages with requested sampling and reads a large packet by exact identity', async () => {
  const { service, inputs, stateDirectory, signal, model, recordingDirectory } = await setup();
  try {
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const { queryId } = await service.forUi('query.open', {
      modelId: model.id, sourceIds: ['S1', 'S2'], variableIds: ['V1', 'V2'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, signal);
    const packet = await service.forUi('query.packet', { modelId: model.id, queryId, sessionId: 'S2', sequence: '9007199254740993' }, signal);
    assert.equal(String((packet.packet as HistoryRecord).datagram_hex).length, 102400);
    assert.equal(inputs.at(-1)?.args.sequence, '9007199254740993');
    const result = await service.forUi('query.export', {
      modelId: model.id, queryId, filename: '同名异源', format: 'csv', valueMode: 'both', sampling: 'second',
    }, signal);
    assert.equal(result.rows, 2);
    assert.equal(result.path, path.join(stateDirectory, 'history-exports', '同名异源.csv'));
    assert.equal(result.queryId, queryId);
    assert.equal(result.sampling, 'second');
    assert.equal(result.fromNs, '1760000000000000000');
    assert.equal(result.toNs, '1760000001000000000');
    const csv = await readFile(String(result.path), 'utf8');
    assert.match(csv, /18446744073709551615/);
    assert.match(csv, /1760000000000000001/);
    const pages = inputs.filter(input => input.method === 'tm.history.page');
    assert.deepEqual(pages.map(input => [input.args.afterCursor, input.args.sampling, input.args.directory,
      input.args.queryId, input.args.fromNs, input.args.toNs]), [
      [undefined, 'second', recordingDirectory, queryId, '1760000000000000000', '1760000001000000000'],
      ['1', 'second', recordingDirectory, queryId, '1760000000000000000', '1760000001000000000'],
    ]);
    await assert.rejects(service.forUi('query.export', { modelId: model.id, queryId, filename: '../越界', format: 'csv' }, signal), { code: 'INVALID_FILENAME' });
  } finally { await service.dispose(); }
});

test('replay uses a frozen query context and closes before its query', async () => {
  const { service, inputs, signal, model, recordingDirectory } = await setup();
  try {
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const { queryId } = await service.forUi('query.open', {
      modelId: model.id, sourceIds: ['S1'], variableIds: ['V1'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, signal);
    const opened = await service.forUi('query.replay.open', { modelId: model.id, queryId }, signal);
    assert.equal(opened.replayId, 'fixture-replay-1');
    const position = await service.forUi('query.replay.seek', {
      modelId: model.id, replayId: opened.replayId, targetNs: '1760000000000000001', mode: 'forward',
    }, signal);
    assert.equal(position.timeNs, '1760000000000000001');
    assert.equal((position.values as HistoryRecord[])[0]?.referenceSourceId, 'RTU');
    await service.forUi('query.close', { modelId: model.id, queryId }, signal);
    assert.deepEqual(inputs.slice(-2).map(input => input.method), ['tm.history.replay.close', 'tm.history.close']);
  } finally { await service.dispose(); }
});

test('Agent replay commands wait for the current model UI to start, seek and close the same replay', async () => {
  const { service, signal, model, library, recordingDirectory, inputs } = await setup();
  const agentId = 'replay-agent-session';
  const consumerId = 'replay-history-window';
  const nextCommand = () => service.forUi('query.replay.command.pending', { modelId: model.id, consumerId }, signal);
  const shortWait = () => new Promise(resolve => setTimeout(resolve, 5));
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, agentId, signal);
    await service.forAgent('sources.list', { directory: recordingDirectory }, agentId, signal);
    const { queryId } = await service.forAgent('query.open', {
      sourceIds: ['S1'], variableIds: ['V1'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, agentId, signal) as HistoryRecord;

    const waitingOpen = nextCommand();
    await shortWait();
    const opening = service.forAgent('agent.replay.open', { queryId }, agentId, signal);
    const openDelivery = await waitingOpen as HistoryRecord;
    const openCommand = openDelivery.command as HistoryRecord;
    assert.equal(openDelivery.status, 'OK');
    assert.equal(openCommand.command, 'open');
    assert.equal(openCommand.queryId, queryId);
    const openNative = await service.forUi('query.replay.open', {
      modelId: model.id, queryId, agentRequestId: openCommand.requestId,
    }, signal);
    assert.equal(openNative.replayId, 'fixture-replay-1');
    assert.equal(inputs.at(-1)?.args.queryId, queryId);
    assert.equal(inputs.at(-1)?.args.agentRequestId, undefined, 'Host strips the bridge token before Native');
    const openAck = {
      modelId: model.id, requestId: openCommand.requestId, consumerId, command: 'open', queryId,
      status: 'completed', result: {
        queryId, replayId: openNative.replayId, currentNs: '1760000000000000000', uiReady: true, displayLinked: true,
      },
    };
    assert.equal((await service.forUi('query.replay.command.ack', openAck, signal)).accepted, true);
    assert.equal((await service.forUi('query.replay.command.ack', openAck, signal)).accepted, true,
      'repeated acknowledgments are safe after a lost response');
    const openResult = await opening as HistoryRecord;
    assert.equal(openResult.replayId, 'fixture-replay-1');
    assert.equal(openResult.currentNs, '1760000000000000000');
    const otherWindow = new AbortController();
    const ignored = service.forUi('query.replay.command.pending', { modelId: model.id, consumerId: 'another-window' }, otherWindow.signal);
    let stolen = false;
    const otherDone = ignored.then(result => { stolen = Boolean(result.command); }, () => {});
    await assert.rejects(service.forAgent('agent.replay.open', { queryId }, agentId, signal), { code: 'REPLAY_ALREADY_OPEN' });
    for (const operation of ['query.replay.seek', 'query.replay.close']) {
      await assert.rejects(service.forUi(operation, {
        modelId: model.id, queryId: 'another-frozen-query', replayId: String(openNative.replayId),
        targetNs: '1760000000000000001',
      }, signal), { code: 'REPLAY_QUERY_MISMATCH' });
    }
    assert.equal(inputs.filter(input => ['tm.history.replay.seek', 'tm.history.replay.close'].includes(input.method)).length, 0,
      'Host rejects queryId mismatch before invoking Native');

    const waitingSeek = nextCommand();
    await shortWait();
    const seeking = service.forAgent('agent.replay.seek', {
      queryId, replayId: String(openNative.replayId), targetNs: '1760000000000000001', mode: 'jump',
    }, agentId, signal);
    const seekDelivery = await waitingSeek as HistoryRecord;
    otherWindow.abort();
    await otherDone;
    assert.equal(stolen, false, 'only the window which started the replay can receive its seek');
    const seekCommand = seekDelivery.command as HistoryRecord;
    assert.equal(seekCommand.command, 'seek');
    assert.equal(seekCommand.queryId, queryId);
    const seekNative = await service.forUi('query.replay.seek', {
      modelId: model.id, queryId, replayId: seekCommand.replayId, targetNs: seekCommand.targetNs,
      mode: seekCommand.mode, agentRequestId: seekCommand.requestId,
    }, signal);
    const seekTime = String(seekNative.timeNs ?? seekNative.currentNs);
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: seekCommand.requestId, consumerId, command: 'seek', queryId,
      status: 'completed', result: {
        queryId, replayId: openNative.replayId, currentNs: seekTime, uiReady: true, displayLinked: false,
      },
    }, signal);
    const seekResult = await seeking as HistoryRecord;
    assert.equal(seekResult.currentNs, seekTime);
    assert.equal(seekResult.displayLinked, false);

    const waitingClose = nextCommand();
    await shortWait();
    const closing = service.forAgent('agent.replay.close', { queryId, replayId: String(openNative.replayId) }, agentId, signal);
    const closeDelivery = await waitingClose as HistoryRecord;
    const closeCommand = closeDelivery.command as HistoryRecord;
    const closeNative = await service.forUi('query.replay.close', {
      modelId: model.id, queryId, replayId: closeCommand.replayId, agentRequestId: closeCommand.requestId,
    }, signal);
    assert.equal(closeNative.status, 'OK');
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: closeCommand.requestId, consumerId, command: 'close', queryId,
      status: 'completed', result: { queryId, replayId: openNative.replayId, displayLinked: true, liveRestored: true },
    }, signal);
    const closeResult = await closing as HistoryRecord;
    assert.equal(closeResult.liveRestored, true);
    assert.equal(closeResult.queryId, queryId);
    await assert.rejects(service.forAgent('agent.replay.seek', {
      queryId, replayId: String(openNative.replayId), targetNs: '1760000000000000001',
    }, agentId, signal), { code: 'REPLAY_NOT_FOUND' });

    const cancelled = new AbortController();
    const waitingCancelledOpen = nextCommand();
    await shortWait();
    const cancelledOpen = service.forAgent('agent.replay.open', { queryId }, agentId, cancelled.signal);
    const cancelledDelivery = await waitingCancelledOpen as HistoryRecord;
    const cancelledCommand = cancelledDelivery.command as HistoryRecord;
    cancelled.abort(new Error('Agent cancelled replay open'));
    await assert.rejects(cancelledOpen, /Agent cancelled replay open/);
    await assert.rejects(service.forUi('query.replay.open', {
      modelId: model.id, queryId, agentRequestId: cancelledCommand.requestId,
    }, signal), { code: 'REPLAY_REQUEST_NOT_FOUND' });
    assert.equal(inputs.filter(input => input.method === 'tm.history.replay.open').length, 1,
      'a cancelled Host command cannot create a Native replay session');
    assert.deepEqual(inputs.filter(input => input.method.startsWith('tm.history.replay.')).map(input => input.method), [
      'tm.history.replay.open', 'tm.history.replay.seek', 'tm.history.replay.close',
    ]);
  } finally { await service.dispose(); }
});

test('change search, full viewport export and scoped report templates keep query identity', async () => {
  const { service, model, otherModel, inputs, signal, recordingDirectory } = await setup();
  const fromNs = '1760000000000000000', toNs = '1760000001000000000';
  try {
    const template = {
      id: '', name: '双图模板', title: '归档报告', notes: '阶段说明', sections: ['notes','figures','overview'], previewRows: 8,
    };
    const result = await service.forUi('report.templates.save', { modelId: model.id, template }, signal);
    const { id } = (result.templates as { id: string }[])[0]!;
    assert.deepEqual((await service.forUi('report.templates.list', { modelId: otherModel.id }, signal)).templates, []);
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const { queryId } = await service.forUi('query.open', { modelId: model.id, sourceIds: ['S1','S2'], variableIds: ['V1','V2'], fromNs, toNs }, signal);
    const anchorSample = {session:'S1',sequence:'9007199254740993',logical_frame:1,ordinal:2};
    await service.forUi('query.change', { modelId: model.id, queryId, variableId:'V2',anchorNs:fromNs,anchorSample,direction:'next',threshold:'0.25' }, signal);
    assert.equal(inputs.at(-1)?.method, 'tm.history.change');
    assert.deepEqual(inputs.at(-1)?.args.anchorSample, anchorSample);
    assert.equal(inputs.at(-1)?.args.queryId, queryId);
    await service.forUi('query.export', { modelId: model.id, queryId, format:'csv',filename:'视窗',fromNs,toNs,variableIds:['V2'] }, signal);
    assert.deepEqual(inputs.filter(item => item.method === 'tm.history.page').map(item => [item.args.fromNs,item.args.toNs,item.args.variableIds]),
      [[fromNs,toNs,['V2']],[fromNs,toNs,['V2']]]);
    const image = Buffer.from('89504e470d0a1a0a0000000d494844520000000800000005','hex').toString('base64');
    const report = await service.forUi('query.report', { modelId: model.id, queryId, templateId:id,filename:'报告',plotImages:[image,image] }, signal);
    const files = unzipSync(await readFile(String(report.path)));
    const body = new TextDecoder().decode(files['word/document.xml']);
    assert.match(body,/归档报告/);
    assert.ok(body.indexOf('阶段说明') < body.indexOf('查询概况'));
    assert.doesNotMatch(body,/结果样本预览/);
    assert.ok(files['word/media/history.png'] && files['word/media/history-2.png']);
    assert.match(body,/r:embed="rId3"/);
  } finally { await service.dispose(); }
});
