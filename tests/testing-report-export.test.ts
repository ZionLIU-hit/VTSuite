import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { unzipSync, strFromU8 } from 'fflate';
import type { ReportExport, ReportRun } from '../packages/vtsuite-library-ui/src/report-types.js';
import { ReportService } from '../packages/vtsuite-testing/src/report-service.js';
import { exportReport } from '../packages/vtsuite-testing-ui/src/report-upload.js';

const exe = path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const run: ReportRun = {
  name: '测试一', kind: 'testing', modelId: 'model', runId: 'run1', status: 'PASS', commands: [], anomalies: [],
  startedAtUtc: '2026-12-05T08:00:00Z', items: [
    { id: '1', name: '实测温度', verdict: 'PASS', requirement: '小于 20', actual: '18 °C', plot: true,
      selected: true, png, variables: [] },
    { id: '2', name: '未勾选项', verdict: 'FAIL', requirement: '小于 30', actual: '32', plot: false, selected: false, variables: [] },
  ],
};

async function fixture(t: TestContext) {
  const rootPath = await mkdtemp(path.join(tmpdir(), 'report-'));
  const service = new ReportService(exe, path.join(rootPath, 'cache'));
  t.after(async () => { await service.dispose(); await rm(rootPath, { recursive: true, force: true }); });
  const receipts: unknown[] = [];
  const request = (method: string, args: Record<string, unknown>) => service.request({
    modelId: 'model', actor: { kind: 'ui' }, rootPath, sources: [],
  }, method, args, new AbortController().signal, async (operation, data) => {
    if (operation === 'test.report.receipt') receipts.push(data);
    else assert.equal(operation, 'test.record.get');
    return { status: 'OK', evidenceSha256: 'a'.repeat(64) };
  });
  return { rootPath, receipts, request, render: (options: Partial<ReportExport>) => exportReport(request,
    { runs: [run], filename: '报告.docx', ...options }) };
}

test('report upload rejects traversal, wrong model, corrupt evidence and missing chunks', async t => {
  const f = await fixture(t);
  await assert.rejects(f.render({ relativePath: '../parent' }), /目录/);
  await assert.rejects(f.render({ filename: 'bad\\path' }), /目录/);
  await assert.rejects(f.render({ sourceId: 'unknown' }), /目录/);
  await assert.rejects(f.render({ runs: [{ ...run, modelId: 'other' }] }), /型号/);
  await assert.rejects(f.render({ runs: [{ ...run, evidenceSha256: 'changed' }] }), /校验/);
  const { uploadId } = await f.request('test.report.begin', {});
  await assert.rejects(f.request('test.report.chunk', { uploadId, sequence: 2, file: 0, data: 'failed' }), /分片/);
  await f.request('test.report.cancel', { uploadId });
  assert.deepEqual(await readdir(path.join(f.rootPath, 'cache')), []);
  assert.equal(f.receipts.length, 0);
});

test('Word and Excel list unstarted reasons separately, outside the pass-rate denominator', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f = await fixture(t);
  const extras = (['NOT_RUN', 'SKIPPED_BY_SELECTION', 'SKIPPED'] as const)
    .map((verdict, i) => ({ ...run.items[1], id: 'extra-' + i, selected: true, verdict }));
  const result = await f.render({ xlsx: true, runs: [{ ...run, items: [...run.items, ...extras] }] });
  const word = unzipSync(await readFile(result.path));
  const excel = unzipSync(await readFile(result.xlsxPath!));
  for (const xml of [word['word/document.xml'], excel['xl/worksheets/sheet1.xml'], excel['xl/worksheets/sheet2.xml']]) {
    const body = strFromU8(xml);
    assert.match(body, /未执行.*未选择.*已跳过/s);
    if (xml !== excel['xl/worksheets/sheet2.xml']) assert.match(body, /50.00%/);
  }
});

test('plot-only Word figures have no verdict, change total or detail row and do not count in Excel', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f=await fixture(t);
  const chart={...run.items[0],id:'plot',name:'着陆高度和阶段',plotOnly:true,verdict:'INFO' as const,actual:''};
  const result=await f.render({xlsx:true,runs:[{...run,items:[chart]}]});
  const doc=unzipSync(await readFile(result.path));
  const body=strFromU8(doc['word/document.xml']);
  assert.ok(doc['word/media/image1.png']);
  assert.match(body,/图 1  着陆高度和阶段/);
  assert.doesNotMatch(body,/变化次数|正常|通过率|测试结论|测试结果说明/);
  const excel=unzipSync(await readFile(result.xlsxPath!));
  assert.doesNotMatch(strFromU8(excel['xl/worksheets/sheet2.xml']),/着陆高度和阶段/);
  const mixed=await f.render({filename:'组合测试.docx',runs:[{...run,items:[...run.items,chart]}]});
  const xml=strFromU8(unzipSync(await readFile(mixed.path))['word/document.xml']);
  assert.equal(xml.match(/着陆高度和阶段/g)?.length,1);
  assert.match(xml,/50.00%/);
  const missing=await f.render({filename:'无观测.docx',runs:[{...run,items:[{...chart,png:undefined}]}]});
  assert.match(strFromU8(unzipSync(await readFile(missing.path))['word/document.xml']),/历史数据/);
  await assert.rejects(f.render({runs:[{...run,items:[{...chart,verdict:'FAIL'}]}]}),/不能带判读结论/);
});

test('combined report, sidecars, append, refusal and rollback with private Python', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f = await fixture(t);
  const result = await f.render({ xlsx: true, images: true,
    runs: [run, { ...run, kind: 'monitoring', runId: 'monitor', name: '监视结果', items: [] }] });
  const orig = await readFile(result.path);
  const parts = unzipSync(orig);
  const body = strFromU8(parts['word/document.xml']);
  assert.match(body, /实测温度/);
  assert.match(body, /监视结果/);
  assert.match(body, /50.00%/);
  assert.doesNotMatch(body, /未勾选项/);
  assert.ok(parts['word/media/image1.png']);
  assert.ok(unzipSync(await readFile(result.xlsxPath!))['xl/worksheets/sheet2.xml']);
  assert.equal((await readFile(path.join(result.imagesPath!, '图1.png'))).toString('base64'), png);
  await assert.rejects(f.render({}), /已存在/);
  assert.deepEqual(orig, await readFile(result.path));
  const appended = await f.render({ append: true, notes: '补充结果' });
  assert.deepEqual(orig, await readFile(appended.backupPath!));
  const changed = unzipSync(await readFile(appended.path));
  assert.deepEqual(changed['word/header1.xml'], parts['word/header1.xml']);
  const updated = strFromU8(changed['word/document.xml']);
  assert.match(updated, /补充结果/);
  assert.match(updated, /监视结果/);
  assert.equal(f.receipts.length, 2);
  await writeFile(result.path, 'invalid');
  await assert.rejects(f.render({ append: true }), /生成失败/);
  assert.equal(await readFile(result.path, 'utf8'), 'invalid');
  assert.equal(f.receipts.length, 2);
});

test('monitoring report links the published Word and hash to a native event', {
  skip: !existsSync(exe) || !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const { RuntimeManager } = await import('../packages/vtsuite-runtime-host/src/manager.js');
  const { createServices } = await import('../packages/vtsuite-library/src/tools/index.js');
  const { TestingService } = await import('../packages/vtsuite-testing/src/service.js');
  const root = await mkdtemp(path.join(tmpdir(), 'vt-report-native-'));
  const signal = new AbortController().signal;
  const runtime = new RuntimeManager({ executable: exe, stateDirectory: path.join(root, 'runtime') });
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const testing = new TestingService(runtime, library);
  t.after(async () => { await testing.dispose(); await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  const { id } = await library.catalog.create({ name: '报告测试' }, signal);
  await library.catalog.change(signal, data => { data.models[0].rootPath = root; });
  const result = await exportReport((method, args) => testing.forModel(id, method, args, signal), {
    filename: '监视测试', runs: [{ ...run, kind: 'monitoring', modelId: id }],
  });
  if (result.warnings?.some(message => message.includes('IPC_LISTEN_FAILED'))) {
    assert.ok(unzipSync(await readFile(result.path))['word/document.xml']);
    t.skip('Native IPC_LISTEN_FAILED, report still saved. Verify the event on an unrestricted host.');
    return;
  }
  assert.deepEqual(result.warnings, []);
  const events = await runtime.call('event.query', { modelId: id, scope: { modelId: id } }, signal);
  const stored = (events.events as Array<{ type: string; runId: string; details: { path: string; sha256: string } }>)
    .find(event => event.type === 'report.exported');
  assert.equal(stored?.runId, run.runId);
  assert.equal(stored?.details.path, result.path);
  assert.equal(stored?.details.sha256, result.sha256);
});

test('Word report uses landscape test record template with 宋体/Times New Roman fonts and Option A figures', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f = await fixture(t);
  const templateRun: ReportRun = {
    ...run,
    name: '自主入轨测试',
    items: [
      { id: 'auto-1', name: '模式切换判读', verdict: 'PASS', requirement: 'mode 等于 3', actual: 'mode=3',
        trigger: 'T0 后 10 s', plot: true, selected: true, png, variables: [] },
      { id: 'auto-2', name: '姿态稳定判读', verdict: 'FAIL', requirement: 'roll 约等于 0', actual: 'roll=0.5',
        trigger: '条件：flag 等于 1', warning: '超出容差', plot: false, selected: true, variables: [] },
    ],
  };
  const result = await f.render({ xlsx: true, runs: [templateRun] });
  const parts = unzipSync(await readFile(result.path));
  const body = strFromU8(parts['word/document.xml']);
  const styles = strFromU8(parts['word/styles.xml']);
  assert.match(body, /w:orient="landscape"/);
  assert.match(body, /w:eastAsia="宋体"/);
  assert.match(body, /w:ascii="Times New Roman"/);
  assert.match(styles, /w:eastAsia="宋体"/);
  assert.match(styles, /w:ascii="Times New Roman"/);
  assert.match(body, /测试用例执行结果记录表/);
  assert.match(body, /用例编号.*应用软件版本.*测试平台.*被测功能.*设置初始状态/s);
  assert.match(body, /序号.*触发条件.*测试步骤.*测试结果.*测试结果说明/s);
  const cells = [...body.matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)].map(m => m[1].replace(/<[^>]+>/g,''));
  assert.equal(cells[cells.indexOf('模式切换判读') + 1], 'mode=3');
  assert.equal(cells[cells.indexOf('姿态稳定判读') + 1], 'roll=0.5');
  assert.match(body, /T0 后 10 s.*模式切换判读.*正常.*曲线见图 1/s);
  const sheet = strFromU8(unzipSync(await readFile(result.xlsxPath!))['xl/worksheets/sheet2.xml']);
  assert.match(sheet, /判读项.*测试结果.*结论/s);
  assert.equal(sheet.match(/<c r="E2"[^>]*>(.*?)<\/c>/s)?.[1].replace(/<[^>]+>/g,''), 'mode=3');
  for (const xml of [body,sheet]) assert.doesNotMatch(xml,/预期：|实测：|mode 等于 3|roll 约等于 0|判读采样|>要求<|>实测</);
  assert.match(body, /条件：flag 等于 1.*姿态稳定判读.*异常.*超出容差/s);
  assert.match(body, /测试结论.*异常（通过 1\/2 项，失败 1 项，通过率 50\.00%）.*测试日期.*测试人员/s);
  assert.match(body, /附图（遥测实测曲线）.*图 1\s+模式切换判读/s);
  assert.ok(parts['word/media/image1.png']);
});
