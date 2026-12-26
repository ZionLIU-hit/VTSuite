import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeFailure, type RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { HistoryService, historyAgentOperations, type HistoryRecord } from '../packages/vtsuite-history/src/service.js';
import { apply as applyHistory } from '../packages/vtsuite-history/src/index.js';
import { unzipSync } from 'fflate';

async function setup(options: { statisticsFailureOnce?: boolean; describeFailureOnce?: boolean; matchedRecordingDirectory?: string; packetHex?: string; beforeHistoryPage?: () => Promise<void> } = {}) {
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
  const queryDescriptors = new Map<string, HistoryRecord>();
  let statisticsFailures = options.statisticsFailureOnce ? 1 : 0;
  let describeFailures = options.describeFailureOnce ? 1 : 0;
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
        const hasFixture = !options.matchedRecordingDirectory
          || path.resolve(String(args.directory)).toLocaleLowerCase() === path.resolve(options.matchedRecordingDirectory).toLocaleLowerCase();
        return { status: 'OK', directory: args.directory,
          sources: hasFixture ? [{ id: 'S1', recordingId: 'S1', sessionId: 'S1', displayName: '测试录制', startedNs: '1760000000000000000',
            minReceiveNs: '1760000000000000000', maxReceiveNs: '1760000000000000001', upperSequence: '2' }] : [] };
      }
      if (method === 'tm.history.open') {
        const queryId = 'fixture-query-' + ++nextQuery;
        const sourceId = (args.sourceIds as string[] | undefined)?.[0] ?? 'S1';
        const variableIds = (args.variableIds as string[] | undefined) ?? ['V1'];
        const allColumns = [{ id: 'V1', name: '压力', unit: '' }, { id: 'V2', name: '压力', unit: 'Pa' }];
        const columns = allColumns.filter(column => variableIds.includes(column.id));
        const fromNs = String(args.fromNs ?? '1760000000000000000');
        const toNs = String(args.toNs ?? '1760000000000000002');
        queryDescriptors.set(queryId, {
          status: 'OK', queryId, modelId: args.modelId, sourceIds: [sourceId], variableIds,
          fromNs, toNs, toExclusiveNs: toNs,
          frozenBounds: [{ recordingId: sourceId, fromNs: '1760000000000000000', lastSampleNs: '1760000000000000001', upperSequence: '2' }],
          lastIncludedNs: '1760000000000000001', totalRows: '2', totalRowsKnown: true, hasSamples: true,
          columns, state: 'COMPLETED', timeBasis: 'receive', sampling: 'raw',
          valueModes: variableIds.map(variableId => ({ variableId, default: 'engineering', supported: ['raw', 'engineering', 'both'] })),
        });
        return { status: 'OK', queryId, columns };
      }
      if (method === 'tm.history.describe') {
        if (describeFailures > 0) { describeFailures--; return { status: 'ERROR', code: 'FIXTURE_DESCRIBE_RETRY', message: 'fixture retry' }; }
        return queryDescriptors.get(String(args.queryId)) ?? { status: 'OK' };
      }
      if (method === 'tm.history.page') {
        await options.beforeHistoryPage?.();
        const last = args.afterCursor === '1';
        return { status: 'OK', hasMore: !last, nextCursor: last ? null : '1',
          columns: [], rows: [{ timeNs: last ? '1760000000000000001' : '1760000000000000000',
            session: last ? 'S2' : 'S1', sequence: '9007199254740993', values: {
              [last ? 'V2' : 'V1']: { raw: '18446744073709551615', engineering: '1.25' },
            } }] };
      }
      if (method === 'tm.history.packet') return { status: 'OK', packet: { datagram_hex: options.packetHex ?? 'AB'.repeat(50 * 1024), byteCount: options.packetHex === undefined ? 50 * 1024 : options.packetHex.replace(/\s/g, '').length / 2 } };
      if (method === 'tm.history.statistics') {
        if (statisticsFailures > 0) { statisticsFailures--; return { status: 'ERROR', code: 'FIXTURE_RETRY', message: 'fixture retry' }; }
        const identity = (sequence: string, timeNs: string) => ({
          recordingId: 'S1', sessionId: 'S1', telemetryId: 'V1', source: 'device', channel: 'main',
          sequence, logicalFrame: Number(sequence), observationOrdinal: 0, timeNs, segment: '1', clockDomain: 'device',
        });
        return { status: 'OK', queryId: args.queryId, variables: [{ variableId: 'V1', sampleCount: '2',
          minimum: { value: '1', sampleIdentity: identity('1', '1760000000000000000') },
          maximum: { value: '2', sampleIdentity: identity('2', '1760000000000000001') } }] };
      }
      if (method === 'tm.history.sample') return { status: 'OK', queryId: args.queryId,
        sample: { raw_value: String((args.sampleIdentity as HistoryRecord)?.sequence), sampleIdentity: args.sampleIdentity } };
      if (method === 'tm.history.intervals') return { status: 'OK', queryId: args.queryId, variableId: args.variableId,
        intervals: [{ startNs: '1760000000000000001', endNs: '1760000000000000002', startSampleIdentity: {
          timeNs: '1760000000000000001', sequence: '2', recordingId: 'S1', sessionId: 'S1', telemetryId: 'V1',
        } }], hasMore: false, nextCursor: null };
      if (method === 'tm.history.replay.open') return { status: 'OK', queryId: args.queryId, replayId: 'fixture-replay-1', timeNs: '1760000000000000000' };
      if (method === 'tm.history.replay.seek') return {
        status: 'OK', timeNs: args.targetNs, timelineId: 'receive',
        values: [{ telemetryId: 'V1', referenceSourceId: 'RTU', packetId: 'P1', hasData: true, quality: 'VALID' }],
        gaps: [],
      };
      return { status: 'OK' };
    },
  };
  const telemetryCalls: { method: string; args: Record<string, unknown>; agentId?: string }[] = [];
  const telemetry = { async forAgent(method: string, args: Record<string, unknown>, agentId: string | undefined) {
    telemetryCalls.push({ method, args, agentId });
    return { status: 'OK', protocolResourceId: 'fixture-protocol', reception: { state: 'RUNNING', running: true },
      values: [{ telemetryId: 'V1', hasData: true, quality: 'VALID', rawValue: '2', engineeringValue: '2' }] };
  } };
  const service = new HistoryService(runtime as unknown as RuntimeManager, library, telemetry);
  return { service, inputs, telemetry, telemetryCalls, signal, model, otherModel, library, runtime, stateDirectory, recordingDirectory, activeLeases: () => leases };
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
      'query.change', 'query.close', 'query.describe', 'query.export', 'query.finish', 'query.intervals', 'query.investigate',
      'query.open', 'query.open_plot', 'query.packet', 'query.page', 'query.plot', 'query.report.agent',
      'query.sample', 'query.statistics', 'sources.list', 'variables.list',
    ]);
    await assert.rejects(service.forAgent('settings.get', {}, undefined, signal), { code: 'METHOD_DENIED' });
    assert.equal(activeLeases(), 1);
  } finally { await service.dispose(); }
  assert.equal(activeLeases(), 0);
});

test('registered Agent variable tool retains sourceId-only arguments', async () => {
  const packetHex = '01 fe 20 ed 3f dc 5e cb';
  const { service, signal, model, library, runtime, recordingDirectory, inputs, telemetry } = await setup({ packetHex });
  let toolService: HistoryService | undefined;
  try {
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    await library.catalog.bindSession(model.id, 'history-agent-session', signal);
    const registered: HistoryRecord[] = [];
    const context = {
      tools: { register(tool: HistoryRecord) { registered.push(tool); } },
      vtsuiteRuntime: runtime,
      get: (name: string) => name === 'vtsuiteTelemetry' ? telemetry : library,
      provide: (_name: string, value: HistoryService) => { toolService = value; },
      effect: (install: () => () => void) => { install(); },
      plugin: () => undefined,
    };
    applyHistory(context as never);
    assert.deepEqual(registered.map(tool => tool.name).sort(), [
      'vtsuite_history_close', 'vtsuite_history_describe',
      'vtsuite_history_export', 'vtsuite_history_find_change', 'vtsuite_history_find_intervals',
      'vtsuite_history_finish', 'vtsuite_history_investigate',
      'vtsuite_history_open', 'vtsuite_history_open_plot', 'vtsuite_history_packet',
      'vtsuite_history_page', 'vtsuite_history_plot',
      'vtsuite_history_replay_close', 'vtsuite_history_replay_open', 'vtsuite_history_replay_seek',
      'vtsuite_history_report',
      'vtsuite_history_sample', 'vtsuite_history_sources',
      'vtsuite_history_statistics', 'vtsuite_history_variables',
    ]);
    const paramsFor = (suffix: string) => registered.find(tool => tool.name === `vtsuite_history_${suffix}`)!.parameters as HistoryRecord;
    const descriptionFor = (suffix: string) => String(registered.find(tool => tool.name === `vtsuite_history_${suffix}`)!.description);
    assert.match(descriptionFor('investigate'), /已知录制 session ID 和变量 ID/);
    assert.match(descriptionFor('variables'), /已有变量 ID/);
    assert.match(descriptionFor('describe'), /最新计数/);
    const replaySeekParams = paramsFor('replay_seek');
    const replaySeekRequired = replaySeekParams.required as string[];
    assert.ok(['queryId', 'replayId', 'targetNs'].every(name => replaySeekRequired.includes(name)));
    assert.equal(((paramsFor('report').properties as HistoryRecord).figureRequestIds as HistoryRecord).type, 'array');
    assert.equal(((paramsFor('open_plot').properties as HistoryRecord).capturePng as HistoryRecord).type, 'boolean');
    assert.equal(((paramsFor('investigate').properties as HistoryRecord).openPlot as HistoryRecord).type, 'boolean');
    assert.equal(((paramsFor('investigate').properties as HistoryRecord).startReplay as HistoryRecord).type, 'boolean');
    assert.equal(((paramsFor('investigate').properties as HistoryRecord).readOnlyOnly as HistoryRecord).type, 'boolean');
    const investigateProperties = (paramsFor('investigate').properties as HistoryRecord);
    assert.equal((investigateProperties.sampleAt as HistoryRecord).default, 'none');
    assert.equal((investigateProperties.packetAt as HistoryRecord).default, 'none');
    assert.equal((investigateProperties.minDurationNs as HistoryRecord).default, '0');
    assert.equal((investigateProperties.intervalLimit as HistoryRecord).default, 2000);
    assert.equal((investigateProperties.openPlot as HistoryRecord).default, false);
    assert.equal((investigateProperties.startReplay as HistoryRecord).default, false);
    assert.equal((((paramsFor('sample').properties as HistoryRecord).valueMode as HistoryRecord).default), undefined,
      'investigate-only defaults do not change existing sample value modes');
    assert.ok(((paramsFor('finish').required as string[]) ?? []).includes('queryId'));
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

    const investigateTool = registered.find(tool => tool.name === 'vtsuite_history_investigate')!;
    const investigateArgs = { modelId: model.id, sourceId: 'S1', variableIds: ['V1'], focusVariableId: 'V1',
      sampleAt: 'maximum', packetAt: 'maximum' };
    const fullReceipt = await (investigateTool.execute as (args: HistoryRecord, execution: HistoryRecord) => Promise<HistoryRecord>)(
      investigateArgs, { agent: { id: 'history-agent-session' }, signal },
    );
    const output = investigateTool.output as HistoryRecord;
    const rendered = (output.render as (args: HistoryRecord, value: HistoryRecord) => HistoryRecord[])(investigateArgs, fullReceipt);
    const modelText = String(rendered[0]?.text);
    const modelReceipt = JSON.parse(modelText) as HistoryRecord;
    assert.equal(modelReceipt.queryId, fullReceipt.queryId);
    assert.equal(modelReceipt.status, 'OK');
    assert.deepEqual(modelReceipt.completedSteps, fullReceipt.completedSteps,
      'the compact JSON content retains the exact steps required by malformed recovery');
    assert.deepEqual(modelReceipt.errors, fullReceipt.errors);
    assert.deepEqual((modelReceipt.frozenQuery as HistoryRecord).frozenBounds, [{ lastSampleNs: '1760000000000000001', upperSequence: '2' }]);
    const modelExtreme = (modelReceipt.extremes as HistoryRecord[]).find(extreme => extreme.kind === 'maximum')!;
    assert.equal((modelExtreme.sampleIdentity as HistoryRecord).sequence, '2');
    assert.equal(modelExtreme.packetHex, packetHex);
    assert.equal(modelExtreme.packetByteCount, 8);
    assert.ok(Buffer.byteLength(modelText) < Buffer.byteLength(JSON.stringify(fullReceipt)) * 0.75,
      'model-facing JSON removes repeated identity/context while retaining the requested packet');

    const metadata = (output.presentationMeta as (args: HistoryRecord, value: HistoryRecord) => HistoryRecord)(investigateArgs, fullReceipt);
    assert.deepEqual(metadata, fullReceipt, 'DSH presentation metadata retains the complete canonical audit receipt');
    const resultView = (investigateTool.presentResult as (args: HistoryRecord, result: HistoryRecord) => HistoryRecord | undefined)(
      investigateArgs, { content: rendered, isError: false, meta: metadata },
    );
    assert.equal(resultView?.card, 'generic');
    assert.deepEqual(JSON.parse(String((resultView?.content as HistoryRecord[])[0]?.text)), fullReceipt,
      'the UI result projection still exposes the complete receipt from presentation metadata');
  } finally {
    await toolService?.dispose();
    await service.dispose();
  }
});

test('Agent investigation bundles one frozen query and resumes its failed safe steps without reopening', async () => {
  const { service, signal, model, library, runtime, recordingDirectory, inputs, telemetryCalls } = await setup({ statisticsFailureOnce: true });
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'history-query-agent', signal);
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const first = await service.forAgent('query.investigate', {
      sourceId: 'S1', variableIds: ['V1', 'V2'], focusVariableId: 'V1',
      intervalCondition: { kind: 'numeric', operator: 'gt', value: '0' },
      sampleAt: 'both', packetAt: 'both',
    }, 'history-query-agent', signal);
    assert.equal(first.status, 'PARTIAL');
    assert.ok(typeof first.queryId === 'string');
    assert.ok((first.errors as HistoryRecord[]).some(error => error.step === 'statistics' && error.code === 'FIXTURE_RETRY'));
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1);
    assert.equal(inputs.filter(input => input.method === 'tm.history.describe').length, 1,
      'investigate returns frozen metadata from the same query in its first response');
    assert.equal(inputs.filter(input => input.method === 'tm.history.variables').length, 0,
      'explicit variable IDs are validated by freezing the query; a separate variable catalogue call is unnecessary');
    assert.equal((first.recording as HistoryRecord).displayName, '测试录制');
    assert.equal((first.recording as HistoryRecord).minReceiveNs, '1760000000000000000');
    const frozenQuery = first.frozenQuery as HistoryRecord;
    assert.equal(frozenQuery.status, 'OK');
    assert.equal(frozenQuery.totalRowsKnown, true);
    assert.equal(frozenQuery.totalRows, '2');
    assert.equal(frozenQuery.timeBasis, 'receive');
    assert.equal(frozenQuery.sampling, 'raw');
    assert.deepEqual(frozenQuery.variableIds, ['V1', 'V2']);
    assert.deepEqual((frozenQuery.columns as HistoryRecord[]).map(column => column.id), ['V1', 'V2']);
    assert.deepEqual((frozenQuery.frozenBounds as HistoryRecord[])[0], {
      recordingId: 'S1', fromNs: '1760000000000000000', lastSampleNs: '1760000000000000001', upperSequence: '2',
    });
    assert.equal(inputs.some(input => input.method === 'tm.history.replay.open' || input.method === 'tm.history.open_plot'), false,
      'query-only requests do not change the UI');

    const continued = await service.forAgent('query.investigate', {
      queryId: first.queryId, focusVariableId: 'V1',
      intervalCondition: { kind: 'numeric', operator: 'gt', value: '0' },
    }, 'history-query-agent', signal);
    assert.equal(continued.status, 'OK');
    assert.equal(continued.queryId, first.queryId);
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1,
      'a retry continues the original frozen query');
    assert.equal(inputs.filter(input => input.method === 'tm.history.describe').length, 1,
      'continuing a query reuses its frozen metadata instead of describing it again');
    assert.deepEqual((continued.extremes as HistoryRecord[]).map(item => item.value), ['1', '2']);
    assert.ok((continued.extremes as HistoryRecord[]).every(item => typeof item.packetHex === 'string'));
    assert.ok((continued.extremes as HistoryRecord[]).every(item => item.packetByteCount === 50 * 1024));
    assert.equal((continued.intervals as HistoryRecord[]).length, 1);

    const recovery = await service.getInvestigationRecoveryContext({
      agentId: 'history-query-agent', modelId: model.id, sessionId: 'history-query-agent',
      queryId: String(first.queryId), completedSteps: ['vtsuite_history_open', 'vtsuite_history_statistics'],
    }, signal);
    assert.equal(recovery?.queryId, first.queryId);
    assert.ok(Array.isArray(recovery?.completedSteps));
    assert.equal(recovery?.summaryOnly, true, 'a completed investigation is summarized rather than repeated');
    assert.equal(recovery?.safeToContinue, false, 'completed safe steps are not repeated');
    assert.deepEqual((recovery?.completedSteps as string[]).filter(step => ['statistics', 'sample.minimum', 'packet.minimum', 'sample.maximum', 'packet.maximum', 'intervals'].includes(step)).sort(),
      ['intervals', 'packet.maximum', 'packet.minimum', 'sample.maximum', 'sample.minimum', 'statistics']);
    assert.equal(await service.getInvestigationRecoveryContext({
      agentId: 'history-query-agent', modelId: model.id, sessionId: 'a-different-session',
      queryId: String(first.queryId), completedSteps: [],
    }, signal), undefined, 'a recovery reader cannot find another DSH session query');
    await library.catalog.bindSession(model.id, 'second-agent-on-same-model', signal);
    await assert.rejects(service.forAgent('query.investigate', {
      modelId: model.id, queryId: first.queryId, focusVariableId: 'V1',
    }, 'second-agent-on-same-model', signal), { code: 'QUERY_NOT_FOUND' },
    'another DSH agent bound to the same model cannot reuse the investigation state');
    await assert.rejects(service.forAgent('query.finish', {
      modelId: model.id, queryId: first.queryId, filename: 'wrong-agent.docx',
    }, 'second-agent-on-same-model', signal), { code: 'QUERY_NOT_FOUND' },
    'another DSH agent cannot finish or export the investigation');

    const labels = first.localTimesByNs as Record<string, string>;
    assert.match(labels[String(first.fromNs)], /\.\d{9}[+-]\d{2}:\d{2}$/);
    assert.equal(Date.parse(labels[String(first.fromNs)]!), Number(BigInt(String(first.fromNs)) / 1_000_000n));
    const finished = await service.forAgent('query.finish', {
      queryId: first.queryId, filename: 'workflow-report.docx', liveVariableIds: ['V1'],
    }, 'history-query-agent', signal);
    assert.equal(finished.status, 'OK');
    assert.equal(finished.queryId, first.queryId);
    assert.equal(finished.liveRestored, false, 'reading current values without a replay is not a UI restore acknowledgement');
    assert.equal(path.basename(String((finished.report as HistoryRecord).path)), 'workflow-report.docx');
    assert.ok(existsSync(String((finished.report as HistoryRecord).path)));
    assert.deepEqual(telemetryCalls.at(-1)?.args.variableIds, ['V1']);
    assert.equal(inputs.some(input => input.method === 'tm.history.close'), false,
      'finish leaves the operator-confirmed frozen query available');
    const pageReadsAfterReport = inputs.filter(input => input.method === 'tm.history.page').length;
    await assert.rejects(service.forAgent('query.finish', {
      queryId: first.queryId, filename: 'different-report.docx', liveVariableIds: ['V1'],
    }, 'history-query-agent', signal), { code: 'REPORT_ALREADY_CREATED' },
    'a completed report is never silently reused for different report settings');
    assert.equal(inputs.filter(input => input.method === 'tm.history.page').length, pageReadsAfterReport);
    const summaryOnly = await service.getInvestigationRecoveryContext({
      agentId: 'history-query-agent', modelId: model.id, sessionId: 'history-query-agent',
      queryId: String(first.queryId), completedSteps: ['vtsuite_history_report'],
    }, signal);
    assert.equal(summaryOnly?.summaryOnly, true, 'a completed DOCX is summarized without generating a duplicate');
    assert.equal(summaryOnly?.remainingSafeSteps instanceof Array && summaryOnly.remainingSafeSteps.length, 0);
  } finally { await service.dispose(); }
});

test('a failed frozen metadata read keeps its queryId and retries describe on the same query', async () => {
  const { service, signal, model, library, recordingDirectory, inputs } = await setup({ describeFailureOnce: true });
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'describe-retry-agent', signal);
    const first = await service.forAgent('query.investigate', {
      sourceId: 'S1', variableIds: ['V1'], focusVariableId: 'V1',
    }, 'describe-retry-agent', signal);
    assert.equal(first.status, 'PARTIAL');
    assert.ok(typeof first.queryId === 'string');
    assert.equal((first.frozenQuery as HistoryRecord | null), null);
    assert.ok((first.errors as HistoryRecord[]).some(error => error.step === 'query.describe'
      && error.code === 'FIXTURE_DESCRIBE_RETRY'));
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1);

    const continued = await service.forAgent('query.investigate', {
      queryId: first.queryId, focusVariableId: 'V1',
    }, 'describe-retry-agent', signal);
    assert.equal(continued.status, 'OK');
    assert.equal(continued.queryId, first.queryId);
    assert.equal((continued.frozenQuery as HistoryRecord).totalRowsKnown, true);
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1,
      'recovering metadata never opens a new frozen query');
    assert.equal(inputs.filter(input => input.method === 'tm.history.describe').length, 2,
      'the failed describe is retried exactly once on the original query');
  } finally { await service.dispose(); }
});

test('same-Q report FILE_EXISTS preserves the original file and allows a new name after replay restoration', async () => {
  const { service, signal, model, library, runtime, recordingDirectory, stateDirectory, inputs } = await setup();
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'workflow-agent', signal);
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const consumerId = 'workflow-window';
    const waitingForFigure = service.forUi('query.figure.pending', { modelId: model.id, consumerId }, signal);
    const waitingForOpen = service.forUi('query.replay.command.pending', { modelId: model.id, consumerId }, signal);
    const investigating = service.forAgent('query.investigate', {
      sourceId: 'S1', variableIds: ['V1'], focusVariableId: 'V1',
      intervalCondition: { kind: 'numeric', operator: 'gt', value: '0' },
      sampleAt: 'minimum', packetAt: 'minimum', openPlot: true, startReplay: true,
    }, 'workflow-agent', signal);
    const figureNotice = await waitingForFigure as HistoryRecord;
    const figure = figureNotice.request as HistoryRecord;
    const fromNs = String(figure.fromNs), toNs = String(figure.toNs);
    const queryId = String(figure.queryId);
    assert.ok(figure.requestId);
    const axes = { plotType: 'time', variableIds: ['V1'] };
    const tinyPng = Buffer.from('89504e470d0a1a0a0000000d494844520000000800000005', 'hex').toString('base64');
    await service.forUi('query.figure.ack', {
      modelId: model.id, requestId: figure.requestId, consumerId, status: 'rendered', queryId,
      plotType: 'time', fromNs, toNs, variableIds: ['V1'], axes, pointCount: 2, pngBase64: tinyPng,
    }, signal);
    const openNotice = await waitingForOpen as HistoryRecord;
    const openCommand = openNotice.command as HistoryRecord;
    const nativeOpen = await service.forUi('query.replay.open', {
      ...openCommand, modelId: model.id, agentRequestId: openCommand.requestId,
    }, signal);
    const replayId = String(nativeOpen.replayId);
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: openCommand.requestId, consumerId, queryId,
      command: 'open', status: 'completed',
      result: { queryId, replayId, currentNs: nativeOpen.timeNs, uiReady: true, displayLinked: true },
    }, signal);

    const waitingForSeek = service.forUi('query.replay.command.pending', { modelId: model.id, consumerId }, signal);
    const seekNotice = await waitingForSeek as HistoryRecord;
    const seekCommand = seekNotice.command as HistoryRecord;
    assert.equal(seekCommand.queryId, queryId);
    assert.equal(seekCommand.targetNs, '1760000000000000001');
    const nativeSeek = await service.forUi('query.replay.seek', {
      ...seekCommand, modelId: model.id, agentRequestId: seekCommand.requestId,
    }, signal);
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: seekCommand.requestId, consumerId, queryId,
      command: 'seek', status: 'completed',
      result: { queryId, replayId, currentNs: nativeSeek.timeNs, uiReady: true, displayLinked: true },
    }, signal);
    const investigation = await investigating as HistoryRecord;
    assert.equal(investigation.status, 'OK');
    assert.equal(investigation.queryId, queryId);
    assert.equal((investigation.plot as HistoryRecord).requestId, figure.requestId);
    assert.equal((investigation.replay as HistoryRecord).replayId, replayId);

    const loadedCatalog = await library.catalog.load(signal);
    const catalogModel = loadedCatalog.models.find(item => item.id === model.id);
    const reportDirectory = catalogModel?.rootPath
      ? path.join(catalogModel.rootPath, '历史查询')
      : path.join(stateDirectory, 'history-exports');
    await mkdir(reportDirectory, { recursive: true });
    const blockedFilename = 'existing-report.docx';
    const blockedPath = path.join(reportDirectory, blockedFilename);
    const originalBytes = Buffer.from('pre-existing operator report bytes');
    await writeFile(blockedPath, originalBytes);
    const uiFilename = 'ui-confirmed-overwrite.docx';
    const uiPath = path.join(reportDirectory, uiFilename);
    const uiOriginalBytes = Buffer.from('pre-existing UI report bytes');
    await writeFile(uiPath, uiOriginalBytes);
    await assert.rejects(service.forUi('query.report', {
      modelId: model.id, queryId, filename: uiFilename,
    }, signal), /目标文件已存在，请确认覆盖后重新导出。/);
    assert.deepEqual(await readFile(uiPath), uiOriginalBytes, 'UI collision refusal also leaves the old file intact');
    const uiOverwrite = await service.forUi('query.report', {
      modelId: model.id, queryId, filename: uiFilename, replaceExisting: true,
    }, signal);
    assert.equal(uiOverwrite.status, 'OK', 'the existing explicit UI overwrite confirmation remains available');
    assert.notDeepEqual(await readFile(uiPath), uiOriginalBytes);

    const waitingForClose = service.forUi('query.replay.command.pending', { modelId: model.id, consumerId }, signal);
    const finishing = service.forAgent('query.finish', { queryId, filename: blockedFilename }, 'workflow-agent', signal);
    const closeNotice = await waitingForClose as HistoryRecord;
    const closeCommand = closeNotice.command as HistoryRecord;
    await service.forUi('query.replay.close', {
      ...closeCommand, modelId: model.id, agentRequestId: closeCommand.requestId,
    }, signal);
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: closeCommand.requestId, consumerId, queryId,
      command: 'close', status: 'completed', result: { queryId, replayId, liveRestored: true, displayLinked: true },
    }, signal);
    const conflict = await finishing as HistoryRecord;
    assert.equal(conflict.status, 'PARTIAL');
    assert.equal(conflict.queryId, queryId);
    assert.equal(conflict.liveRestored, true, 'report publication failure does not undo replay exit or live restoration');
    assert.equal((conflict.replay as HistoryRecord).status, 'OK');
    const conflictReport = conflict.report as HistoryRecord;
    assert.equal(conflictReport.status, 'ERROR');
    assert.equal(conflictReport.code, 'FILE_EXISTS');
    assert.match(String(conflictReport.message), /选择新文件名/);
    assert.match(String(conflictReport.message), /不要删除、移动或覆盖/);
    assert.deepEqual(await readFile(blockedPath), originalBytes, 'an existing report is not modified or removed');

    const recovery = await service.getInvestigationRecoveryContext({
      agentId: 'workflow-agent', modelId: model.id, sessionId: 'workflow-agent', queryId, completedSteps: [],
    }, signal);
    const completed = recovery?.completedSteps as string[];
    assert.ok(completed.includes('replay_close'));
    assert.ok(completed.includes('live_snapshot'));
    assert.equal(completed.includes('report'), false, 'a filename conflict leaves report generation retryable');

    const finished = await service.forAgent('query.finish', {
      queryId, filename: 'workflow-with-plot-retry.docx',
    }, 'workflow-agent', signal) as HistoryRecord;
    assert.equal(finished.status, 'OK');
    assert.equal(finished.queryId, queryId);
    assert.equal(finished.liveRestored, true);
    assert.deepEqual((finished.report as HistoryRecord).figureRequestIds, [figure.requestId]);
    const reportPath = String((finished.report as HistoryRecord).path);
    assert.equal(path.basename(reportPath), 'workflow-with-plot-retry.docx');
    assert.ok(existsSync(reportPath));
    assert.deepEqual(await readFile(blockedPath), originalBytes, 'publishing a new report leaves the old file byte-for-byte intact');
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1);
    assert.equal(inputs.filter(input => input.method === 'tm.history.replay.open').length, 1);
    assert.equal(inputs.filter(input => input.method === 'tm.history.replay.seek').length, 1);
    assert.equal(inputs.filter(input => input.method === 'tm.history.replay.close').length, 1,
      'retry reuses completed replay restoration instead of reopening or closing the replay again');
    assert.equal(inputs.some(input => input.method === 'tm.history.close'), false);
    const pageReadsAfterSuccess = inputs.filter(input => input.method === 'tm.history.page').length;
    const reused = await service.forAgent('query.finish', {
      queryId, filename: 'workflow-with-plot-retry.docx',
    }, 'workflow-agent', signal) as HistoryRecord;
    assert.equal(reused.status, 'OK');
    assert.equal(reused.reportReused, true);
    assert.equal(inputs.filter(input => input.method === 'tm.history.page').length, pageReadsAfterSuccess,
      'retrying the successful signature reuses its DOCX without rereading history');
    await assert.rejects(service.forAgent('query.finish', {
      queryId, filename: 'another-after-success.docx',
    }, 'workflow-agent', signal), { code: 'REPORT_ALREADY_CREATED' },
    'successful report generation remains idempotent and pins its signature');
    assert.equal(inputs.filter(input => input.method === 'tm.history.page').length, pageReadsAfterSuccess);
  } finally { await service.dispose(); }
});

test('concurrent finish calls cannot race different report names on one frozen query', async () => {
  let startedPage!: () => void;
  let releasePage!: () => void;
  const pageStarted = new Promise<void>(resolve => { startedPage = resolve; });
  const pageGate = new Promise<void>(resolve => { releasePage = resolve; });
  const { service, signal, model, library, recordingDirectory } = await setup({
    beforeHistoryPage: async () => { startedPage(); await pageGate; },
  });
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'concurrent-report-agent', signal);
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const investigation = await service.forAgent('query.investigate', {
      sourceId: 'S1', variableIds: ['V1'], focusVariableId: 'V1',
    }, 'concurrent-report-agent', signal);
    const queryId = String(investigation.queryId);

    const first = service.forAgent('query.finish', {
      queryId, filename: 'first-concurrent-report.docx',
    }, 'concurrent-report-agent', signal);
    await pageStarted;
    await assert.rejects(service.forAgent('query.finish', {
      queryId, filename: 'second-concurrent-report.docx',
    }, 'concurrent-report-agent', signal), { code: 'REPORT_IN_PROGRESS' },
    'a different signature cannot join the in-flight report step');
    releasePage();
    const completed = await first;
    assert.equal(completed.status, 'OK');
    assert.equal(completed.queryId, queryId);
    assert.equal(path.basename(String((completed.report as HistoryRecord).path)), 'first-concurrent-report.docx');
  } finally { releasePage(); await service.dispose(); }
});

test('an exact recording lookup resolves registered sources before any operator directory selection', async () => {
  const { service, signal, model, library, recordingDirectory } = await setup();
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'known-recording-agent', signal);
    const variables = await service.forAgent('variables.list', { sourceId: 'S1' }, 'known-recording-agent', signal);
    assert.equal(variables.status, 'OK');
    const sources = await service.forAgent('sources.list', { keyword: 'S1' }, 'known-recording-agent', signal);
    assert.equal(sources.status, 'OK');
    assert.equal(sources.directory, recordingDirectory);
  } finally { await service.dispose(); }
});

test('Agent investigation pins the matching registered recording directory without changing the session selection', async () => {
  const registrationRoot = path.resolve('.local/tests/history-host');
  await mkdir(registrationRoot, { recursive: true });
  const secondDirectory = await mkdtemp(path.join(registrationRoot, 'registered-second-'));
  const { service, signal, model, library, stateDirectory, inputs } = await setup({ matchedRecordingDirectory: secondDirectory });
  const firstDirectory = await mkdtemp(path.join(registrationRoot, 'registered-first-'));
  try {
    await library.catalog.register({ modelId: model.id, path: firstDirectory, category: '试验数据' }, signal);
    await library.catalog.register({ modelId: model.id, path: secondDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'directory-agent', signal);
    await service.forUi('sources.list', { modelId: model.id, directory: firstDirectory }, signal);
    const result = await service.forAgent('query.investigate', {
      sourceId: 'S1', variableIds: ['V1'], focusVariableId: 'V1',
    }, 'directory-agent', signal);
    assert.equal(result.status, 'OK');
    const open = inputs.find(input => input.method === 'tm.history.open')!;
    assert.equal(open.args.directory, secondDirectory,
      'query.open uses the registered directory that actually contained the selected recording');
    const saved = JSON.parse(await readFile(path.join(stateDirectory, 'history-source-directories.json'), 'utf8'));
    assert.equal(saved['model:' + model.id], firstDirectory, 'a composed lookup never overwrites the operator directory preference');
  } finally { await service.dispose(); }
});

test('Agent investigation opt-in plot and replay share one Q, then finish closes replay, snapshots live and writes DOCX', async () => {
  const { service, signal, model, library, runtime, recordingDirectory, inputs, telemetryCalls } = await setup();
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, 'workflow-agent', signal);
    await service.forUi('sources.list', { modelId: model.id, directory: recordingDirectory }, signal);
    const consumerId = 'workflow-window';
    const waitingForFigure = service.forUi('query.figure.pending', { modelId: model.id, consumerId }, signal);
    const waitingForOpen = service.forUi('query.replay.command.pending', { modelId: model.id, consumerId }, signal);
    const investigating = service.forAgent('query.investigate', {
      sourceId: 'S1', variableIds: ['V1'], focusVariableId: 'V1',
      intervalCondition: { kind: 'numeric', operator: 'gt', value: '0' },
      sampleAt: 'minimum', packetAt: 'minimum', openPlot: true, startReplay: true,
    }, 'workflow-agent', signal);
    const figureNotice = await waitingForFigure as HistoryRecord;
    const figure = figureNotice.request as HistoryRecord;
    assert.ok(figure.requestId);
    const axes = { plotType: 'time', variableIds: ['V1'] };
    const tinyPng = Buffer.from('89504e470d0a1a0a0000000d494844520000000800000005', 'hex').toString('base64');
    await service.forUi('query.figure.ack', {
      modelId: model.id, requestId: figure.requestId, consumerId, status: 'rendered', queryId: figure.queryId,
      plotType: 'time', fromNs: figure.fromNs, toNs: figure.toNs, variableIds: ['V1'], axes,
      pointCount: 2, pngBase64: tinyPng,
    }, signal);

    const openNotice = await waitingForOpen as HistoryRecord;
    const openCommand = openNotice.command as HistoryRecord;
    const nativeOpen = await service.forUi('query.replay.open', {
      ...openCommand, modelId: model.id, agentRequestId: openCommand.requestId,
    }, signal);
    const replayId = String(nativeOpen.replayId);
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: openCommand.requestId, consumerId, queryId: figure.queryId,
      command: 'open', status: 'completed', result: { queryId: figure.queryId, replayId: nativeOpen.replayId,
        currentNs: nativeOpen.timeNs, uiReady: true, displayLinked: true },
    }, signal);

    const waitingForSeek = service.forUi('query.replay.command.pending', { modelId: model.id, consumerId }, signal);
    const seekNotice = await waitingForSeek as HistoryRecord;
    const seekCommand = seekNotice.command as HistoryRecord;
    assert.equal(seekCommand.queryId, figure.queryId);
    assert.equal(seekCommand.targetNs, '1760000000000000001');
    const nativeSeek = await service.forUi('query.replay.seek', {
      ...seekCommand, modelId: model.id, agentRequestId: seekCommand.requestId,
    }, signal);
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: seekCommand.requestId, consumerId, queryId: figure.queryId,
      command: 'seek', status: 'completed', result: { queryId: figure.queryId, replayId,
        currentNs: nativeSeek.timeNs, uiReady: true, displayLinked: true },
    }, signal);
    const investigation = await investigating as HistoryRecord;
    assert.equal(investigation.status, 'OK');
    assert.equal(investigation.queryId, figure.queryId);
    assert.equal((investigation.plot as HistoryRecord).requestId, figure.requestId);
    assert.equal(replayId, 'fixture-replay-1');

    const waitingForClose = service.forUi('query.replay.command.pending', { modelId: model.id, consumerId }, signal);
    const finishing = service.forAgent('query.finish', {
      queryId: figure.queryId, filename: 'workflow-with-plot.docx',
    }, 'workflow-agent', signal);
    const closeNotice = await waitingForClose as HistoryRecord;
    const closeCommand = closeNotice.command as HistoryRecord;
    const nativeClose = await service.forUi('query.replay.close', {
      ...closeCommand, modelId: model.id, agentRequestId: closeCommand.requestId,
    }, signal);
    await service.forUi('query.replay.command.ack', {
      modelId: model.id, requestId: closeCommand.requestId, consumerId, queryId: figure.queryId,
      command: 'close', status: 'completed', result: { queryId: figure.queryId, replayId,
        liveRestored: true, displayLinked: true },
    }, signal);
    const finished = await finishing as HistoryRecord;
    assert.equal(finished.status, 'OK');
    assert.equal(finished.queryId, figure.queryId);
    assert.equal(finished.liveRestored, true);
    assert.equal(telemetryCalls.at(-1)?.method, 'tm.live.snapshot');
    assert.deepEqual((finished.report as HistoryRecord).figureRequestIds, [figure.requestId]);
    assert.ok(existsSync(String((finished.report as HistoryRecord).path)));
    assert.equal(inputs.filter(input => input.method === 'tm.history.open').length, 1);
    assert.equal(inputs.some(input => input.method === 'tm.history.close'), false, 'finish preserves the frozen query');
    assert.ok(!(nativeClose as HistoryRecord).status || nativeClose.status === 'OK');
  } finally { await service.dispose(); }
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

test('Agent plots keep per-variable XY modes and per-trajectory XYZ modes with legacy defaults', async () => {
  const { service, signal, model, library, recordingDirectory, inputs } = await setup();
  const session = 'plot-modes-session';
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    await library.catalog.bindSession(model.id, session, signal);
    await service.forAgent('sources.list', { directory: recordingDirectory }, session, signal);
    const { queryId } = await service.forAgent('query.open', {
      sourceIds: ['S1'], variableIds: ['V1', 'V2', 'V3'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, session, signal) as HistoryRecord;
    const plot = async (args: HistoryRecord) => {
      const start = inputs.length;
      await service.forAgent('query.plot', { queryId, ...args }, session, signal);
      const sent = inputs.slice(start).find(input => input.method === 'tm.history.plot');
      assert.ok(sent);
      return sent.args;
    };
    const xy = await plot({ plotType: 'xy', xTelemetryId: 'V2', yTelemetryIds: ['V1', 'V3'],
      valueModes: { V2: 'raw', V1: 'decoded' }, yValueMode: 'raw' });
    assert.equal(xy.xValueMode, 'raw');
    assert.deepEqual(xy.valueModes, { V1: 'decoded', V2: 'raw', V3: 'raw' });
    const mixed = await plot({ plotType: 'xy', valueModes: { V2: 'raw' } });
    assert.deepEqual(mixed.valueModes, { V1: 'decoded', V2: 'raw', V3: 'decoded' });
    const legacy = await plot({ plotType: 'xy', xValueMode: 'decoded', yValueMode: 'raw' });
    assert.deepEqual(legacy.valueModes, { V1: 'decoded', V2: 'raw', V3: 'raw' });

    const axes = { xTelemetryId: 'V1', yTelemetryId: 'V2', zTelemetryId: 'V3' };
    const xyz = await plot({ plotType: 'xyz', valueMode: 'raw', valueModes: { V1: 'decoded', V3: 'decoded' },
      trajectories: [axes, { ...axes, xValueMode: 'raw', yValueMode: 'decoded', zValueMode: 'raw' }] });
    assert.deepEqual((xyz.trajectories as HistoryRecord[]).map(t => [t.xValueMode, t.yValueMode, t.zValueMode]),
      [['decoded', 'raw', 'decoded'], ['raw', 'decoded', 'raw']]);
  } finally {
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
      valueMode: 'raw', valueModes: { V2: 'decoded' },
    }, 'plot-agent-session', signal);
    const delivered = await waitingUi as HistoryRecord;
    const request = delivered.request as HistoryRecord;
    assert.equal(request.queryId, queryId);
    assert.equal(request.plotType, 'xy');
    assert.deepEqual(request.valueModes, { V1: 'raw', V2: 'decoded' });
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

test('automatic history discovery follows the new database, including cached legacy roots, without overriding explicit choices', async () => {
  const { service, signal, model, library, stateDirectory, recordingDirectory } = await setup();
  try {
    await library.catalog.register({ modelId: model.id, path: recordingDirectory, category: '试验数据' }, signal);
    const database = path.join(recordingDirectory, 'database');
    await mkdir(database);
    const list = (directory?: string) => service.forUi('sources.list', { modelId: model.id, directory }, signal);
    assert.equal((await list()).directory, database);
    await writeFile(path.join(stateDirectory, 'history-source-directories.json'), JSON.stringify({ ['model:' + model.id]: recordingDirectory }));
    assert.equal((await list()).directory, database);
    assert.equal((await list(recordingDirectory)).directory, recordingDirectory);
    assert.equal((await list()).directory, recordingDirectory);
  } finally { await service.dispose(); }
});

test('opening history before the first recording does not pin the managed data root', async () => {
  const { service, signal, model, library, recordingDirectory } = await setup();
  try {
    const data = path.join(recordingDirectory, '数据');
    await mkdir(data);
    await library.catalog.change(signal, catalog => { catalog.models.find(item => item.id === model.id)!.rootPath = recordingDirectory; });
    await library.catalog.register({ modelId: model.id, path: data, category: '试验数据' }, signal);
    const list = () => service.forUi('sources.list', { modelId: model.id }, signal);
    assert.equal((await list()).directory, data);
    const database = path.join(data, 'database');
    await mkdir(database);
    assert.equal((await list()).directory, database);
  } finally { await service.dispose(); }
});

test('a saved managed data root follows migrated recordings while a populated legacy folder remains selectable', async () => {
  const { service, signal, model, library, recordingDirectory, inputs } = await setup();
  try {
    const data = path.join(recordingDirectory, '数据');
    const database = path.join(data, 'database');
    await mkdir(database, { recursive: true });
    await library.catalog.change(signal, catalog => { catalog.models.find(item => item.id === model.id)!.rootPath = recordingDirectory; });
    await library.catalog.register({ modelId: model.id, path: data, category: '试验数据' }, signal);
    const list = (directory?: string) => service.forUi('sources.list', { modelId: model.id, directory }, signal);
    assert.equal((await list(data)).directory, data);
    assert.equal((await list()).directory, database);
    assert.equal((inputs.at(-1)!.args.scope as HistoryRecord).rootPath, recordingDirectory);
    await writeFile(path.join(data, 'unmoved.sqlite'), '');
    assert.equal((await list()).directory, data);
  } finally { await service.dispose(); }
});

test('history window handoff keeps only live UI handles from the model and rejects late writes', async () => {
  const { service, signal, model, otherModel, recordingDirectory } = await setup();
  const ui = (operation: string, args: HistoryRecord = {}) => service.forUi(operation, { modelId: model.id, ...args }, signal);
  try {
    await ui('sources.list', { directory: recordingDirectory });
    const { queryId } = await ui('query.open', {
      sourceIds: ['S1'], variableIds: ['V1'], fromNs: '1760000000000000000', toNs: '1760000001000000000',
    });
    assert.ok(queryId);
    const { epoch } = await ui('window.claim');
    const state = { tabs: [{ queryId, title: '图一' }, { queryId: 'gone' }], templates: [{ name: '样例' }] };
    assert.equal((await ui('window.publish', { epoch, version: 2, state })).status, 'OK');
    assert.equal((await ui('window.publish', { epoch, version: 1, state })).status, 'STALE');
    assert.equal((await ui('window.claim', { modelId: otherModel.id })).state, undefined);
    const next = await ui('window.claim');
    assert.deepEqual(next.state, { tabs: [{ queryId, title: '图一' }], templates: state.templates });
    assert.equal((await ui('window.publish', { epoch, version: 3, state })).status, 'STALE');
    await ui('window.publish', { epoch: next.epoch, version: 1, state });
    await ui('query.close', { queryId });
    assert.deepEqual((await ui('window.claim')).state, { tabs: [], templates: state.templates });
  } finally { await service.dispose(); }
});

test('report calculations are bound to one UI query and coalesce timestamps across raw pages', async () => {
  const {service,signal,recordingDirectory,model,otherModel,runtime} = await setup();
  const base = 1760000000000000000n;
  const call = runtime.call.bind(runtime);
  const pages = [
    [[0,8,3],[1,10,4]], [[1,11,2],[2,5,4]], [[3,1,7]],
  ];
  runtime.call = async (method,args) => {
    if (method !== 'tm.history.page') return call(method,args);
    assert.equal(args.sampling,'raw');
    const i = Number(args.afterCursor || 0);
    const rows = pages[i].map(([ms,a,b])=>({timeNs:String(base+BigInt(ms)*1000000n),recordingId:'S1',
      source:'source',streamEpoch:'epoch',clockDomain:'clock',timeSegment:ms < 2 ? 1 : 2,
      values:{V1:{engineering:a,quality:'VALID'},V2:{engineering:b,quality:'VALID'}}}));
    return {status:'OK',queryId:args.queryId,rows,hasMore:i+1<pages.length,nextCursor:String(i+1)} as any;
  };
  try {
    const modelId = model.id;
    const {queryId} = await service.forUi('query.open',{modelId,directory:recordingDirectory,
      variableIds:['V1','V2'],sourceIds:['S1'],fromNs:String(base),toNs:String(base+120000000000n)},signal);
    assert.equal((await service.forUi('query.describe',{modelId,queryId},signal)).reportCalculations,true);
    const args = {queryId,modelId,breaks:[],jobs:[{columns:[['A','V1'],['B','V2']],
      criterion:{calculation:{method:'DIFFERENCE',telemetry_ids:['A','B']}}}]};
    const result = await service.forUi('query.calculations',args,signal);
    const [curve] = result.curves as {points:{t:number;value:number;gap:boolean}[];contextIncomplete:boolean}[];
    assert.deepEqual(curve.points.map(p=>[p.t,p.value,p.gap]),[[0,5,false],[1,9,false],[2,1,true],[3,-6,false]]);
    assert.equal(curve.contextIncomplete,false);
    await assert.rejects(service.forUi('query.calculations',{...args,modelId:otherModel.id},signal),{code:'QUERY_NOT_FOUND'});
    await assert.rejects(service.forAgent('query.calculations',args,undefined,signal),{code:'METHOD_DENIED'});
    await service.forUi('query.close',{modelId,queryId},signal);
    await assert.rejects(service.forUi('query.calculations',args,signal),{code:'QUERY_NOT_FOUND'});
  } finally { await service.dispose(); }
});
