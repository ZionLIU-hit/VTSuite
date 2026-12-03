import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeFailure, type RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { HistoryService, type HistoryRecord } from '../packages/vtsuite-history/src/service.js';
import { unzipSync } from 'fflate';

async function setup() {
  const root = path.resolve('.local/tests/history-host');
  await mkdir(root, { recursive: true });
  const stateDirectory = await mkdtemp(path.join(root, 'fixture-'));
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(stateDirectory, 'catalog.json') });
  const model = await library.catalog.create({ name: '历史测试型号' }, signal);
  const inputs: { method: string; args: HistoryRecord }[] = [];
  let nextQuery = 0;
  let leases = 0;
  const runtime = {
    options: { stateDirectory },
    status: () => ({ state: 'READY' }),
    async acquire() { leases++; return async () => { leases--; }; },
    async call(method: string, args: HistoryRecord) {
      inputs.push({ method, args });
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
      if (method === 'tm.history.diagnose' && (args.connection as HistoryRecord).dsn === 'FakeWithError') {
        throw new RuntimeFailure('ORACLE_LOGIN_FAILED', 'sensitive: ' + String((args.connection as HistoryRecord).password));
      }
      return { status: 'OK' };
    },
  };
  const service = new HistoryService(runtime as unknown as RuntimeManager, library);
  return { service, inputs, signal, model, stateDirectory, activeLeases: () => leases };
}

test('Oracle setup persists only the named DSN, account and zone, and sanitizes login errors', async () => {
  const { service, signal, stateDirectory, inputs, activeLeases } = await setup();
  const password = 'local-test-secret-not-a-real-credential';
  try {
    const result = await service.forUi('settings.save', { dsn: 'FixtureODBC', user: 'readonly', password, timeZone: 'Asia/Shanghai' }, signal);
    assert.equal(result.hasPassword, true);
    assert.equal(JSON.stringify(result).includes(password), false);
    const file = await readFile(path.join(stateDirectory, 'history-settings.json'), 'utf8');
    assert.equal(file.includes(password), false);
    assert.deepEqual(JSON.parse(file).workstation, { dsn: 'FixtureODBC', user: 'readonly', timeZone: 'Asia/Shanghai' });
    await service.forUi('settings.diagnose', {}, signal);
    assert.equal((inputs.at(-1)?.args.connection as HistoryRecord).password, password);
    await service.forUi('settings.save', { password: '', timeZone: 'UTC' }, signal);
    assert.equal((await service.forUi('settings.get', {}, signal)).hasPassword, true);
    await assert.rejects(service.forUi('settings.diagnose', { dsn: 'FakeWithError', password }, signal), error => {
      assert.equal((error as RuntimeFailure).code, 'ORACLE_LOGIN_FAILED');
      assert.equal((error as Error).message.includes(password), false);
      return true;
    });
    await service.forUi('settings.save', { dsn: 'SeparateDSN' }, signal);
    assert.equal((await service.forUi('settings.get', {}, signal)).hasPassword, false);
    await assert.rejects(service.forUi('settings.save', { dsn: 'DSN=Unsafe;PWD=No' }, signal), { code: 'INVALID_DSN' });
    assert.equal(activeLeases(), 1);
  } finally { await service.dispose(); }
  assert.equal(activeLeases(), 0);
});

test('query handles use the saved connection and cannot cross a model boundary', async () => {
  const { service, model, inputs, signal } = await setup();
  const settings = { dsn: 'FixtureODBC', user: 'read', timeZone: 'UTC' };
  try {
    await service.forUi('settings.save', settings, signal);
    await service.forUi('settings.save', { ...settings, modelId: model.id }, signal);
    const { queryId } = await service.forUi('query.open', {
      sourceType: 'native', sourceIds: ['S1'], variableIds: ['V1'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, signal);
    assert.equal(queryId, 'fixture-query-1');
    await assert.rejects(service.forUi('query.page', { modelId: model.id, queryId }, signal), { code: 'QUERY_NOT_FOUND' });
    await service.forUi('query.page', { queryId, connection: { dsn: 'override' }, scopeId: 'other' }, signal);
    assert.equal(inputs.at(-1)?.args.scopeId, 'workstation');
    assert.equal((inputs.at(-1)?.args.connection as HistoryRecord).dsn, 'FixtureODBC');
    await service.forUi('settings.save', { dsn: 'ChangedDSN' }, signal);
    await assert.rejects(service.forUi('query.page', { queryId }, signal), { code: 'QUERY_CONNECTION_CHANGED' });
    await assert.rejects(service.forAgent('settings.get', {}, undefined, signal), { code: 'METHOD_DENIED' });
  } finally { await service.dispose(); }
});

test('exports the immutable raw query across pages and reads a 50 KiB packet by exact identity', async () => {
  const { service, inputs, stateDirectory, signal } = await setup();
  try {
    await service.forUi('settings.save', { dsn: 'FixtureODBC', user: 'read', timeZone: 'UTC' }, signal);
    const { queryId } = await service.forUi('query.open', {
      sourceType: 'native', sourceIds: ['S1', 'S2'], variableIds: ['V1', 'V2'],
      fromNs: '1760000000000000000', toNs: '1760000001000000000',
    }, signal);
    const packet = await service.forUi('query.packet', { queryId, sessionId: 'S2', sequence: '9007199254740993' }, signal);
    assert.equal(String((packet.packet as HistoryRecord).datagram_hex).length, 102400);
    assert.equal(inputs.at(-1)?.args.sequence, '9007199254740993');
    const result = await service.forUi('query.export', {
      queryId, filename: '同名异源', format: 'csv', valueMode: 'both', sampling: 'second',
    }, signal);
    assert.equal(result.rows, 2);
    assert.equal(result.path, path.join(stateDirectory, 'history-exports', '同名异源.csv'));
    const csv = await readFile(String(result.path), 'utf8');
    assert.match(csv, /18446744073709551615/);
    assert.match(csv, /1760000000000000001/);
    const pages = inputs.filter(input => input.method === 'tm.history.page');
    assert.deepEqual(pages.map(input => [input.args.afterCursor, input.args.sampling]), [[undefined, 'raw'], ['1', 'raw']]);
    await assert.rejects(service.forUi('query.export', { queryId, filename: '../越界', format: 'csv' }, signal), { code: 'INVALID_FILENAME' });
  } finally { await service.dispose(); }
});

test('viewport export and change search keep the frozen query, and scoped report templates render ordered sections and all figures', async () => {
  const { service, model, inputs, signal } = await setup();
  const fromNs = '1760000000000000000', toNs = '1760000001000000000';
  try {
    const template = {
      id: '', name: '双图模板', title: '归档报告', notes: '阶段说明', sections: ['notes','figures','overview'], previewRows: 8,
    };
    const result = await service.forUi('report.templates.save', {template}, signal);
    const { id } = (result.templates as { id: string }[])[0]!;
    assert.deepEqual((await service.forUi('report.templates.list', {modelId:model.id}, signal)).templates, []);
    await service.forUi('settings.save', {dsn:'FixtureODBC',user:'read',timeZone:'UTC'}, signal);
    const { queryId } = await service.forUi('query.open', {sourceType:'native',sourceIds:['S1','S2'],variableIds:['V1','V2'],fromNs,toNs}, signal);
    const anchorSample = {session:'S1',sequence:'9007199254740993',logical_frame:1,ordinal:2};
    await service.forUi('query.change', {queryId,variableId:'V2',anchorNs:fromNs,anchorSample,direction:'next',threshold:'0.25'}, signal);
    assert.equal(inputs.at(-1)?.method, 'tm.history.change');
    assert.deepEqual(inputs.at(-1)?.args.anchorSample, anchorSample);
    assert.equal(inputs.at(-1)?.args.queryId, queryId);
    await service.forUi('query.export', {queryId,format:'csv',filename:'视窗',fromNs,toNs,variableIds:['V2']}, signal);
    assert.deepEqual(inputs.filter(item => item.method === 'tm.history.page').map(item => [item.args.fromNs,item.args.toNs,item.args.variableIds]),
      [[fromNs,toNs,['V2']],[fromNs,toNs,['V2']]]);
    const image = Buffer.from('89504e470d0a1a0a0001','hex').toString('base64');
    const report = await service.forUi('query.report', {queryId,templateId:id,filename:'报告',plotImages:[image,image]}, signal);
    const files = unzipSync(await readFile(String(report.path)));
    const body = new TextDecoder().decode(files['word/document.xml']);
    assert.match(body,/归档报告/);
    assert.ok(body.indexOf('阶段说明') < body.indexOf('查询概况'));
    assert.doesNotMatch(body,/结果样本预览/);
    assert.ok(files['word/media/history.png'] && files['word/media/history-2.png']);
    assert.match(body,/r:embed="rId3"/);
  } finally { await service.dispose(); }
});
