import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import type { ReportExport, ReportRun } from '../packages/vtsuite-library-ui/src/report-types.js';
import { ReportService } from '../packages/vtsuite-testing/src/report-service.js';
import { exportReport } from '../packages/vtsuite-testing-ui/src/report-upload.js';

const exe = path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const widePng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNgYPgPBAAJ/QP95gUUCAAAAABJRU5ErkJggg==';

function wordRows(xml: string) {
  return [...xml.matchAll(/<w:tr>([\s\S]*?)<\/w:tr>/g)].map(row =>
    [...row[1].matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)].map(cell =>
      cell[1].replace(/<w:br\/>/g, '\n').replace(/<[^>]+>/g, '')));
}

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
  const result=await f.render({xlsx:true,notes:'绘图注记',runs:[{...run,notes:'绘图注记\n仅观察',items:[chart]}]});
  const doc=unzipSync(await readFile(result.path));
  const body=strFromU8(doc['word/document.xml']);
  assert.ok(doc['word/media/image1.png']);
  assert.match(body,/图 1  着陆高度和阶段/);
  assert.match(body,/备注：绘图注记.*<w:br\/>.*仅观察/s);
  assert.equal(body.match(/绘图注记/g)?.length,1);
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

test('chapter notes belong to the conclusion and selected steps and process checks restart numbering', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f = await fixture(t);
  const base = { ...run.items[0], plot: false, png: undefined };
  const result = await f.render({ xlsx: true, notes: '全局第一行\r\n全局第二行', runs: [
    { ...run, notes: '全局第二行\n第一章补充', anomalies: ['保留异常说明'], items: [
      { ...base, id: 'cycle', name: '压力判读', ruleId: 'rule', ruleGroup: '阀门组' },
      { ...base, id: 'first', name: '第一步', trigger: '立即' },
      { ...base, id: 'monitor-old', name: '旧版判读' },
      { ...base, id: 'second', name: '第二步' },
      run.items[1],
    ] },
    { ...run, runId: 'run2', kind: 'monitoring', name: '第二章独立监视', notes: '全局第一行\n全局第二行',
      items: [{ ...base, name: '无分组判读' }] },
  ] });
  const body = strFromU8(unzipSync(await readFile(result.path))['word/document.xml']);
  const tables = [...body.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)].map(table => wordRows(table[1]));
  assert.equal(tables.length, 2);
  const [first, second] = tables;
  assert.deepEqual(first.slice(4, 10).map(row => row.slice(0, 3)), [
    ['序号', '触发条件', '测试步骤'], ['1', '立即', '第一步'], ['2', '—', '第二步'],
    ['序号', '判读分组', '过程判读'], ['1', '阀门组', '压力判读'], ['2', '—', '旧版判读'],
  ]);
  assert.deepEqual(first[7].slice(3), ['判读结果', '判读结果说明']);
  assert.deepEqual(second[4].slice(0, 3), ['序号', '判读分组', '过程判读']);
  assert.deepEqual(second[5].slice(0, 3), ['1', '—', '无分组判读']);
  assert.equal(first[10][0], '测试结论');
  assert.match(first[10][1], /通过 4\/5 项，失败 1 项，通过率 80\.00%.*异常说明：保留异常说明.*备注：全局第一行\n全局第二行\n第一章补充$/);
  assert.equal(second[6][0], '测试结论');
  assert.match(second[6][1], /备注：全局第一行\n全局第二行$/);
  assert.equal(body.match(/全局第一行/g)?.length, 2);
  assert.equal(body.match(/全局第二行/g)?.length, 2);
  assert.equal(body.match(/第一章补充/g)?.length, 1);
  assert.doesNotMatch(body, /未勾选项/);
  const workbook = unzipSync(await readFile(result.xlsxPath!));
  const summary = strFromU8(workbook['xl/worksheets/sheet1.xml']);
  assert.match(summary, /备注.*80\.00%.*全局第一行\n全局第二行\n第一章补充/s);
  const detail = strFromU8(workbook['xl/worksheets/sheet2.xml']);
  const rows = [...detail.matchAll(/<row [^>]*>([\s\S]*?)<\/row>/g)].map(row => row[1].replace(/<[^>]+>/g, ''));
  assert.match(rows[0], /类别判读分组所属阶段$/);
  assert.match(rows[1], /压力判读.*是过程判读阀门组$/);
  assert.match(rows[2], /第一步.*是测试步骤$/);
  assert.match(rows[3], /旧版判读.*是过程判读$/);
  assert.match(rows[5], /未勾选项.*否测试步骤$/);
  assert.match(rows[6], /无分组判读.*是过程判读$/);
  assert.match(strFromU8(workbook['xl/worksheets/sheet3.xml']), /保留异常说明/);
});

test('one step with several figures has one row, full-width plots, attached titles and matching image files', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f = await fixture(t);
  const multi = { ...run.items[0], png: widePng, options: { title: '温度第一组' }, caption: '第一组注释',
    extraFigures: [{ png: widePng, title: '温度第二组', caption: '第二组注释' },
      { png: widePng, title: '温度第三组', caption: '第三组注释' }] };
  const result = await f.render({ images: true, runs: [{ ...run, items: [
    multi, { ...run.items[0], name: '单图步骤', id: 'last' },
  ] }] });
  const body = strFromU8(unzipSync(await readFile(result.path))['word/document.xml']);
  const rows = wordRows(body);
  assert.match(rows[5][4], /曲线见图 1–3$/);
  assert.match(rows[6][4], /曲线见图 4$/);
  assert.match(rows[7][1], /通过 2\/2 项/);
  assert.equal(body.match(/<w:drawing>/g)?.length, 4);
  const paragraphs = [...body.matchAll(/<w:p>([\s\S]*?)<\/w:p>/g)].map(p => p[1]);
  for (const [i, group] of ['第一组', '第二组', '第三组'].entries()) {
    const position = paragraphs.findIndex(p => p.includes('图 ' + (i + 1) + '  温度' + group));
    assert.ok(position >= 0);
    assert.match(paragraphs[position], /<w:keepNext\/>/);
    assert.match(paragraphs[position], /<w:keepLines\/>/);
    const extent = paragraphs[position + 1].match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
    assert.ok(extent && +extent[1] > 9_300_000 && +extent[1] === 2 * +extent[2]);
    assert.ok(paragraphs[position + 2].includes(group + '注释'));
  }
  for (let i = 1; i <= 4; i++) {
    const data = await readFile(path.join(result.imagesPath!, '图' + i + '.png'));
    assert.equal(data.toString('base64'), i === 4 ? png : widePng);
  }
});

test('multi-panel plots use whole landscape pages without changing portrait source or later record tables', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f = await fixture(t);
  // Same aspect ratios as the two- and four-axis telemetry canvases.
  const two = 'iVBORw0KGgoAAAANSUhEUgAAAUYAAADFAQAAAAAA/2afAAAAH0lEQVR4nO3BMQEAAADCoPVP7W8GoAAAAAAAAAAA3gAgUgABhDHpEQAAAABJRU5ErkJggg==';
  const four = 'iVBORw0KGgoAAAANSUhEUgAABeYAAANnAQAAAAB8QrW0AAAAt0lEQVR4nO3BMQEAAADCoPVPbQsvoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD4GoaQAAGAmNc2AAAAAElFTkSuQmCC';
  const item = {...run.items[0], png:two, caption:'双子图说明',
    extraFigures:[{png:four, title:'四个子图', caption:'四子图说明'}]};
  const entry = {...run, items:[item]};
  const first = await f.render({runs:[entry]});
  const parts = unzipSync(await readFile(first.path));
  const body = strFromU8(parts['word/document.xml']);
  const extents = [...body.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"/g)];
  assert.equal(extents.length, 2);
  const last = body.slice(body.lastIndexOf('<w:sectPr'));
  const paper = Number(last.match(/w:pgSz w:w="(\d+)"/)?.[1]);
  const margins = ['left','right'].map(side => Number(last.match(new RegExp('w:' + side + '="([0-9]+)"'))?.[1]));
  const usable = (paper - margins[0] - margins[1]) * 635;
  assert.ok(usable > 27 * 360000);
  for (const [i, [,width,height]] of extents.entries()) {
    assert.ok(Math.abs(+width-usable) <= 635);
    assert.ok(Math.abs(+height - +width * [197/326, 871/1510][i]) <= 1);
    assert.equal(Buffer.from(parts['word/media/image'+(i+1)+'.png']).toString('base64'), i ? four : two);
  }
  assert.match(body, /<w:pageBreakBefore\/>.*图 2  四个子图/s);

  const original = await f.render({filename:'纵向.docx', runs:[{...run,items:[]}]});
  const base = unzipSync(await readFile(original.path));
  base['word/document.xml'] = strToU8(strFromU8(base['word/document.xml'])
    .replace(/<w:pgSz [^>]+\/>/, '<w:pgSz w:w="11906" w:h="16838" w:orient="portrait"/>'));
  const portrait = zipSync(base);
  await writeFile(original.path, portrait);
  const appended = await f.render({filename:'纵向.docx', append:true, runs:[entry,entry]});
  assert.deepEqual(await readFile(appended.backupPath!), Buffer.from(portrait));
  const xml = strFromU8(unzipSync(await readFile(appended.path))['word/document.xml']);
  assert.deepEqual([...xml.matchAll(/<w:pgSz [^>]*w:orient="(\w+)"/g)].map(m=>m[1]),
    ['portrait','landscape','portrait','landscape']);
  assert.equal(xml.match(/<w:drawing>/g)?.length, 4);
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
  assert.equal(updated.match(/补充结果/g)?.length, 1);
  const conclusions = wordRows(updated).filter(row => row[0] === '测试结论');
  assert.equal(conclusions.length, 3);
  assert.match(conclusions[2][1], /备注：补充结果$/);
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

test('Word keeps manual stop, interrupted execution and missing data separate', {
  skip: !existsSync(path.join(path.dirname(exe), 'python/python.exe')),
}, async t => {
  const f = await fixture(t);
  const states = ['STOPPED', 'ABORTED', 'INCOMPLETE'];
  const result = await f.render({runs:states.map(status => ({
    ...run,runId:status,status,items:[{...run.items[1],verdict:'INCOMPLETE',selected:true,actual:'无有效判读数据'}],
  }))});
  const xml = strFromU8(unzipSync(await readFile(result.path))['word/document.xml']);
  const conclusions = [...xml.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)]
    .map(table => wordRows(table[1]).find(row=>row[0]==='测试结论')?.[1]);
  assert.match(conclusions[0]!,/^未完成（人工停止/);
  assert.match(conclusions[1]!,/^未完成（异常中断/);
  assert.match(conclusions[2]!,/^未完成（未完成 1 项/);
});
