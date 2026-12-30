import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import ExcelJS from 'exceljs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { buildAgentHistoryReport, buildHistoryReport, exportHistory, type HistoryExportPage } from '../packages/vtsuite-history/src/history-export.js';
import { HistoryPlot } from '../packages/vtsuite-history/src/history-plot.js';
import { historyReplaySnapshot, replayDateTimeInput, replayFraction, replayNsFromDateTimeInput, replayTimeAt } from '../packages/vtsuite-history/src/history-replay.js';

const columns = [{ id: 'U64', name: '精确整数', unit: 'count' }, { id: 'A', name: '姿态,轴 A' }];
const firstPage: HistoryExportPage = {
  columns,
  rows: [{
    timeNs: '1700000000123456789',
    source: '归档, A',
    channel: '星上',
    session: 'session-1',
    sequence: '18446744073709551614',
    frame: 7,
    values: {
      U64: { raw: '18446744073709551614', engineering: '18446744073709551614.0', quality: 'VALID' },
      A: { raw: '0A,FF', engineering: '12.5', quality: 'STALE' },
    },
  }],
};
const secondPage: HistoryExportPage = {
  columns,
  rows: [{
    timeNs: '1700000001123456789', source: '归档, A', channel: '星上',
    session: 'session-1', sequence: '2', frame: 8,
    values: { U64: { raw: '9', engineering: '9', quality: 'VALID' }, A: { raw: '01', engineering: '1', quality: 'VALID' } },
  }],
};

function pngCrc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  Buffer.from(data).copy(chunk, 8);
  chunk.writeUInt32BE(pngCrc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function solidTestPng(width: number, height: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const start = y * (width * 4 + 1);
    rows[start] = 0;
    for (let x = 0; x < width; x++) rows.set([58, 80, 115, 255], start + 1 + x * 4);
  }
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([signature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))]);
}
async function* twoPages() {
  yield firstPage;
  yield secondPage;
}

test('history replay slider keeps nanosecond positions exact across a three-day range', () => {
  const fromNs = '1700000000123456789';
  const midpoint = (BigInt(fromNs) + 129_600_000_000_000n).toString();
  const toNs = (BigInt(fromNs) + 259_200_000_000_000n).toString();
  const snapshot = historyReplaySnapshot({
    status: 'OK', replayId: 'replay-1', fromNs, toNs, currentNs: midpoint,
    timelines: [{ id: 'receive', label: '接收时间', fromNs, toNs }],
    values: [{ variableId: 'TM001', telemetryId: 'TM001', referenceSourceId: 'source-A',
      packetId: 'packet-1', timeNs: midpoint, engineeringValue: '12.5', quality: 'VALID', stale: false, hasData: true }],
    gaps: [],
  });

  assert.equal(replayFraction(snapshot, 'receive'), 0.5);
  assert.equal(replayTimeAt(snapshot, 0.5, 'receive'), midpoint);
  assert.equal(snapshot.values[0]?.timeNs, midpoint);
  assert.equal(snapshot.values[0]?.packetId, 'packet-1');
  assert.equal(replayNsFromDateTimeInput(replayDateTimeInput(fromNs)), '1700000000123000000');
});

test('CSV export streams every page and preserves exact telemetry strings and sample identity', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-export-'));
  const destination = path.join(root, 'history.csv');
  try {
    const progress: number[] = [];
    const result = await exportHistory({
      format: 'csv', mode: 'both', columns, pages: twoPages(), destination,
      onProgress: update => progress.push(update.rows),
    });
    const contents = await readFile(destination, 'utf8');
    assert.equal(result.rows, 2);
    assert.ok(progress.includes(1) && progress.includes(2));
    assert.match(contents, /18446744073709551614/);
    assert.match(contents, /1700000000123456789/);
    assert.match(contents, /"归档, A"/);
    assert.match(contents, /精确整数 · U64 · count · 源码/);
    assert.match(contents, /18446744073709551614.0/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SQLite page value fields keep readable quality text in CSV and DOCX output', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-native-values-'));
  const csvPath = path.join(root, 'native.csv');
  const docxPath = path.join(root, 'native.docx');
  const nativePage: HistoryExportPage = {
    columns: [{ id: 'TM001', name: '温度' }],
    rows: [{ timeNs: '1700000000123456789', values: {
      TM001: { raw_value: '10', engineering_value: '20.5', display_value: '20.5', quality: 1, quality_text: 'VALID' },
    } }],
  };
  async function* pages() { yield nativePage; }
  try {
    await exportHistory({ format: 'csv', mode: 'both', columns: nativePage.columns, pages: pages(), destination: csvPath });
    const csv = await readFile(csvPath, 'utf8');
    assert.match(csv, /10/);
    assert.match(csv, /20\.5/);
    assert.match(csv, /VALID/);
    assert.doesNotMatch(csv, /,1\r\n/);

    await buildHistoryReport({
      destination: docxPath, title: '本地遥测历史', sourceLabel: 'recording-1', queryId: 'query-1',
      fromNs: '1700000000000000000', toNs: '1700000001000000000',
      columns: nativePage.columns, pages: pages(), valueMode: 'both',
    });
    const archive = unzipSync(await readFile(docxPath));
    const document = new TextDecoder().decode(archive['word/document.xml']);
    assert.match(document, /20\.5/);
    assert.match(document, /VALID/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('XLSX shows Beijing time and only selected telemetry, preserving raw 64-bit values', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-xlsx-'));
  const destination = path.join(root, 'history.xlsx');
  try {
    const result = await exportHistory({ format: 'xlsx', mode: 'raw', columns, pages: twoPages(), destination });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(destination);
    const sheet = workbook.getWorksheet('历史数据')!;
    assert.equal(result.rows, 2);
    assert.equal(sheet.columnCount,3);
    assert.equal(sheet.getCell('A1').value,'接收时刻（北京时间）');
    assert.equal(sheet.getCell('B1').value,'精确整数\nU64');
    assert.equal(sheet.getCell('C1').value,'姿态,轴 A\nA');
    assert.equal(sheet.getCell('A2').value,'2023-11-15 06:13:20.123');
    assert.equal(sheet.getCell('B2').value,'18446744073709551614');
    assert.equal(sheet.getCell('C2').value,'0A,FF');
    assert.equal(sheet.getCell('A3').value,'2023-11-15 06:13:21.123');
    assert.equal(sheet.getCell('B3').value,'9');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('DOCX report includes the frozen query summary, sample preview and captured chart image', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-report-'));
  const destination = path.join(root, 'report.docx');
  const chart = solidTestPng(1280, 821);
  try {
    const result = await buildHistoryReport({
      destination, title: '姿态历史查询', sourceLabel: 'VTM 共享录制 · session-1',
      queryId: 'query-1', fromNs: '1700000000000000000', toNs: '1700000002000000000',
      displayFrom: '2023-11-14 22:13:20', displayTo: '2023-11-14 22:13:22',
      columns, pages: twoPages(), valueMode: 'both', plotPng: chart,
    });
    assert.equal(result.rows, 2);
    assert.ok((await stat(destination)).size > 500);
    const archive = unzipSync(await readFile(destination));
    const document = new TextDecoder().decode(archive['word/document.xml']);
    assert.match(document, /姿态历史查询/);
    assert.match(document, /VTM 共享录制/);
    assert.match(document, /1700000000123456789/);
    assert.deepEqual([...archive['word/media/history.png']!], [...chart]);
    assert.match(new TextDecoder().decode(archive['word/_rels/document.xml.rels']), /history\.png/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('agent DOCX report keeps exact both-mode values in a width-bounded table and embeds only a matching captured figure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-agent-report-'));
  const destination = path.join(root, 'agent-report.docx');
  const png = solidTestPng(1280, 821);
  const fromNs = '1700000000000000000', toNs = '1700000003000000000';
  const figure = { requestId: 'figure-1', queryId: 'query-1', fromNs, toNs,
    variableIds: ['U64', 'A'], plotType: 'time' as const, png };
  const thirdPage: HistoryExportPage = { columns, rows: [{
    timeNs: '1700000002123456789', source: '归档, A', channel: '星上',
    values: { U64: { raw: '9007199254740993', engineering: '9007199254740993.5', quality: 'VALID' },
      A: { raw: '04', engineering: '4', quality: 'VALID' } },
  }] };
  async function* reportPages() { yield firstPage; yield secondPage; yield thirdPage; }
  try {
    const result = await buildAgentHistoryReport({
      destination, title: 'Agent 历史报告', sourceLabel: 'recording-1', queryId: 'query-1', fromNs, toNs,
      columns, pages: reportPages(), valueMode: 'both', figureRequestIds: ['figure-1'], capturedFigures: [figure],
      template: { id: 'template-1', name: '短预览', title: '模板标题', notes: '', sections: ['overview', 'figures', 'table'], previewRows: 2 },
    });
    assert.equal(result.rows, 3);
    const archive = unzipSync(await readFile(destination));
    const document = new TextDecoder().decode(archive['word/document.xml']);
    assert.match(document, /Agent 历史报告/);
    assert.match(document, /结果逻辑帧数：3/);
    assert.match(document, /报告预览行数：2（模板上限 2）/);
    assert.match(document, /18446744073709551614/);
    assert.match(document, /18446744073709551614\.0/);
    assert.match(document, /源码：0A,FF/);
    assert.match(document, /工程值：12\.5/);
    assert.match(document, /质量：STALE/);
    assert.match(document, /9007199254740993\.5/);
    assert.match(document, /图 1 · 时序图 · 接收时间 1700000000000000000 至 1700000003000000000 · 变量 U64、A/);
    const tables = [...document.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)];
    assert.equal(tables.length, 1);
    const table = tables[0]![1]!;
    assert.match(table, /<w:tblW w:w="9906" w:type="dxa"\/>/);
    const rows = [...table.matchAll(/<w:tr>([\s\S]*?)<\/w:tr>/g)];
    assert.equal(rows.length, 3, 'previewRows limits displayed samples while overview reports the full count');
    assert.equal((table.match(/<w:tblHeader\/>/g) ?? []).length, 1, 'repeat only the column headings on subsequent pages');
    assert.equal((table.match(/<w:cantSplit\/>/g) ?? []).length, rows.length, 'keep each observation with its time and channel');
    for (const row of rows) assert.equal([...row[1]!.matchAll(/<w:tc>/g)].length, 4,
      'table headings and data rows retain the same four physical cells');
    assert.match(table, /选取变量（源码 \/ 工程值 \/ 质量）/);
    const extent = document.match(/<wp:extent cx="(\d+)" cy="(\d+)"\/>/);
    assert.ok(extent);
    const renderedRatio = Number(extent[2]) / Number(extent[1]);
    const sourceRatio = png.readUInt32BE(20) / png.readUInt32BE(16);
    assert.ok(Math.abs(renderedRatio - sourceRatio) < 0.001, 'the report preserves the captured PNG aspect ratio');
    assert.deepEqual([...archive['word/media/history.png']!], [...png]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('agent DOCX report rejects missing captures and captures from another query or window', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-agent-report-scope-'));
  const destination = path.join(root, 'invalid-report.docx');
  const png = solidTestPng(1280, 821);
  const fromNs = '1700000000000000000', toNs = '1700000002000000000';
  const figure = { requestId: 'figure-1', queryId: 'query-1', fromNs, toNs,
    variableIds: ['U64'], plotType: 'time' as const, png };
  const options = { destination, title: '报告', sourceLabel: 'recording-1', queryId: 'query-1', fromNs, toNs,
    columns, pages: twoPages(), valueMode: 'both' as const, figureRequestIds: ['figure-1'] };
  try {
    await assert.rejects(buildAgentHistoryReport({ ...options, capturedFigures: [] }), /尚未成功捕获/);
    await assert.rejects(buildAgentHistoryReport({ ...options,
      capturedFigures: [{ ...figure, queryId: 'other-query' }] }), /同一冻结查询/);
    await assert.rejects(buildAgentHistoryReport({ ...options,
      capturedFigures: [{ ...figure, toNs: '1700000003000000000' }] }), /时间范围/);
    await assert.rejects(stat(destination), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancelled export removes its incomplete output file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-cancel-'));
  const destination = path.join(root, 'cancelled.csv');
  const controller = new AbortController();
  async function* pages() {
    yield firstPage;
    controller.abort(new Error('cancelled by test'));
    yield secondPage;
  }
  try {
    await assert.rejects(exportHistory({
      format: 'csv', mode: 'raw', columns, pages: pages(), destination, signal: controller.signal,
    }));
    await assert.rejects(stat(destination), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('existing export targets require explicit replacement and remain intact on failure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-history-overwrite-'));
  const destination = path.join(root, 'existing.csv');
  try {
    await writeFile(destination, 'prior report');
    await assert.rejects(exportHistory({ format: 'csv', mode: 'raw', columns, pages: twoPages(), destination }),
      /目标文件已存在/);
    assert.equal(await readFile(destination, 'utf8'), 'prior report');
    const result = await exportHistory({
      format: 'csv', mode: 'raw', columns, pages: twoPages(), destination, replaceExisting: true,
    });
    assert.equal(result.rows, 2);
    assert.notEqual(await readFile(destination, 'utf8'), 'prior report');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('historical time, step and XY plots preserve invalid gaps and sample pairing', () => {
  const points = [
    { receiveNs: '1700000000000000000', source: 'source-a', channel: 'main', session: 'one', sequence: '1', frame: 0, raw: '10', engineering: '1', quality: 'VALID' },
    { receiveNs: '1700000001000000000', source: 'source-a', channel: 'main', session: 'one', sequence: '2', frame: 0, raw: '', engineering: '', quality: 'INVALID' },
    { receiveNs: '1700000002000000000', source: 'source-a', channel: 'main', session: 'one', sequence: '3', frame: 0, raw: '30', engineering: '3', quality: 'VALID' },
  ];
  const time = renderToStaticMarkup(createElement(HistoryPlot, {
    data: { series: [{ variableId: 'A', name: '姿态 A', unit: 'deg', points }], generation: 1 },
    mode: 'time',
  }));
  const timePath = time.match(/<path[^>]*d="([^"]*)"/g)?.at(-1) ?? '';
  assert.equal((timePath.match(/M/g) ?? []).length, 2, 'invalid values split the time curve');
  const step = renderToStaticMarkup(createElement(HistoryPlot, {
    data: { series: [{ variableId: 'A', name: '姿态 A', points: points.map((point, index) =>
      index === 1 ? { ...point, raw: '20', engineering: '2', quality: 'VALID' } : point) }] }, mode: 'step',
  }));
  assert.match(step, /H[\d.]+V[\d.]+/, 'step plots use horizontal hold then transition');
  const paired = points.filter(point => point.quality === 'VALID');
  const xy = renderToStaticMarkup(createElement(HistoryPlot, {
    data: { series: [
      { variableId: 'X', name: '横轴', points: paired.map(point => ({ ...point, raw: String(Number(point.raw) * 2) })) },
      { variableId: 'Y', name: '纵轴', points: paired.map(point => ({ ...point, raw: String(Number(point.raw) + 1) })) },
    ] }, mode: 'xy', valueMode: 'raw',
  }));
  assert.match(xy, /横轴/);
  assert.match(xy, /纵轴/);
  assert.match(xy, /XY X 轴变量/);
  assert.match(xy, /接收时间|工程值|源码值/);
  const nativeShape = renderToStaticMarkup(createElement(HistoryPlot, {
    data: { series: [
      { variableId: 'X', name: '横轴', points: [
        { receive_ns: '1700000000000000000', source: 'source-a', channel: 'main', session: 'one', sequence: '1',
          logical_frame: 0, raw_value: '2', engineering_value: '2.5', quality: 1, is_valid: true },
      ] },
      { variableId: 'Y', name: '纵轴', points: [
        { receive_ns: '1700000000000000000', source: 'source-a', channel: 'main', session: 'one', sequence: '1',
          logical_frame: 0, raw_value: '3', engineering_value: '3.5', quality: 1, is_valid: true },
      ] },
    ] }, mode: 'xy', valueMode: 'engineering', showControls: false,
  }));
  assert.match(nativeShape, /M[\d.]+,[\d.]+/, 'raw Native query.plot rows are normalized and rendered');
});

test('export uses the table logical code even when native rawHex is empty', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'history-code-'));
  try {
    const destination = path.join(dir, 'codes.csv');
    const definitions = [{ id: 'i', name: 'integer', type: 2 }, { id: 'f', name: 'float', type: 8 }];
    const page = { columns: definitions, rows: [{ timeNs: '1', values: {
      i: { raw: '42', rawHex: '002A', engineering: '42' },
      f: { raw: '1.5', rawHex: '', engineering: '15' },
    } }] };
    await exportHistory({ destination, format: 'csv', mode: 'both', columns: definitions,
      pages: (async function* () { yield page; })() });
    assert.match(await readFile(destination, 'utf8'), /002A.*42.*3FC00000.*15/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('XLSX column labels use telemetry ID, not the recording column key, for engineering and combined values', async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'vtsuite-history-selected-'));
  try {
    for(const mode of ['engineering','both'] as const){
      const destination=path.join(root,mode+'.xlsx');
      const selected=[{id:'A',telemetryId:'TM_02',name:'姿态角',unit:'°'}];
      await exportHistory({format:'xlsx',mode,columns:selected,pages:twoPages(),destination});
      const workbook=new ExcelJS.Workbook();
      await workbook.xlsx.readFile(destination);
      const sheet=workbook.getWorksheet('历史数据')!;
      const both=mode==='both';
      assert.equal(sheet.columnCount,both?3:2);
      assert.deepEqual((sheet.getRow(1).values as string[]).slice(2),both
        ? ['姿态角\nTM_02 · 原码','姿态角\nTM_02 · 工程值'] : ['姿态角\nTM_02']);
      assert.deepEqual((sheet.getRow(2).values as string[]).slice(2),both?['0A,FF','12.5']:['12.5']);
    }
  } finally {await rm(root,{recursive:true,force:true});}
});
