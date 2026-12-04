import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { once } from 'node:events';
import { strToU8, zipSync } from 'fflate';
import ExcelJS from 'exceljs';

import { defaultReportTemplate, type HistoryReportTemplate, type ReportSection } from './report-template.js';

export type HistoryExportFormat = 'csv' | 'xlsx';
export type HistoryExportValueMode = 'raw' | 'engineering' | 'both';

export interface HistoryExportColumn {
  id: string;
  name: string;
  unit?: string;
}

export interface HistoryExportValue {
  raw?: string;
  raw_value?: string;
  engineering?: string;
  engineering_value?: string;
  display?: string;
  display_value?: string;
  quality?: string | number;
  qualityText?: string;
  quality_text?: string;
  rawHex?: string;
}

export interface HistoryExportRow {
  timeNs: string;
  source?: string;
  channel?: string;
  session?: string;
  sequence?: string;
  frame?: number;
  values: Record<string, HistoryExportValue | undefined>;
}

export interface HistoryExportPage {
  columns: HistoryExportColumn[];
  rows: HistoryExportRow[];
  nextCursor?: string | null;
  hasMore?: boolean;
}

export interface HistoryExportOptions {
  format: HistoryExportFormat;
  mode: HistoryExportValueMode;
  columns: HistoryExportColumn[];
  pages: AsyncIterable<HistoryExportPage>;
  destination: string;
  replaceExisting?: boolean;
  signal?: AbortSignal;
  onProgress?(progress: { rows: number; bytes: number }): void;
}

export interface HistoryExportResult {
  path: string;
  rows: number;
  bytes: number;
}

export interface HistoryReportOptions {
  destination: string;
  replaceExisting?: boolean;
  title: string;
  sourceLabel: string;
  queryId: string;
  fromNs: string;
  toNs: string;
  displayFrom?: string;
  displayTo?: string;
  columns: HistoryExportColumn[];
  pages: AsyncIterable<HistoryExportPage>;
  valueMode: HistoryExportValueMode;
  plotPng?: Uint8Array;
  plotImages?: Uint8Array[];
  template?: HistoryReportTemplate;
  signal?: AbortSignal;
  onProgress?(progress: { rows: number }): void;
}

function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('历史导出已取消。', 'AbortError');
}

function cellValue(value: HistoryExportValue | undefined, mode: HistoryExportValueMode) {
  if (!value) return mode === 'both' ? ['', ''] : '';
  const raw = value.raw ?? value.raw_value ?? value.rawHex ?? '';
  const engineering = value.engineering ?? value.engineering_value ?? value.display ?? value.display_value ?? '';
  if (mode === 'raw') return raw;
  if (mode === 'engineering') return engineering;
  return [raw, engineering];
}

function qualityText(value: HistoryExportValue | undefined): string {
  const quality = value?.quality_text ?? value?.qualityText ?? value?.quality;
  return quality === undefined || quality === null ? '' : String(quality);
}

function headers(columns: HistoryExportColumn[], mode: HistoryExportValueMode) {
  const result = ['接收时间（纳秒）', '数据来源', '通道', '会话', '物理序号', '逻辑帧'];
  for (const column of columns) {
    const name = [column.name || column.id, column.id, column.unit].filter(Boolean).join(' · ');
    if (mode === 'both') result.push(`${name} · 源码`, `${name} · 工程值`);
    else result.push(`${name} · ${mode === 'raw' ? '源码' : '工程值'}`);
    result.push(`${name} · 质量`);
  }
  return result;
}

function rowValues(row: HistoryExportRow, columns: HistoryExportColumn[], mode: HistoryExportValueMode) {
  const values: string[] = [row.timeNs, row.source ?? '', row.channel ?? '', row.session ?? '',
    row.sequence ?? '', row.frame === undefined ? '' : String(row.frame)];
  for (const column of columns) {
    const value = cellValue(row.values[column.id], mode);
    if (Array.isArray(value)) values.push(...value);
    else values.push(value);
    values.push(qualityText(row.values[column.id]));
  }
  return values;
}

function csvCell(value: string) {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

async function writeChunk(stream: ReturnType<typeof createWriteStream>, content: string) {
  if (stream.write(content, 'utf8')) return;
  await once(stream, 'drain');
}

async function publishFile(temporary: string, destination: string, replaceExisting: boolean) {
  let existing: Awaited<ReturnType<typeof stat>> | undefined;
  try { existing = await stat(destination); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (existing && !existing.isFile()) throw new Error('导出目标已存在且不是普通文件。');
  if (existing && !replaceExisting) throw new Error('目标文件已存在，请确认覆盖后重新导出。');
  if (!existing) return rename(temporary, destination);
  const backup = destination + '.' + randomUUID() + '.bak';
  await rename(destination, backup);
  try {
    await rename(temporary, destination);
  } catch (error) {
    await rename(backup, destination).catch(() => {});
    throw error;
  }
  await rm(backup, { force: true });
}

export async function exportHistory(options: HistoryExportOptions): Promise<HistoryExportResult> {
  const { destination, signal, pages, columns, format, mode } = options;
  if (!path.isAbsolute(destination)) throw new Error('导出位置必须是已授权的绝对路径。');
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = destination + '.' + randomUUID() + '.tmp';
  let rows = 0;
  const outputColumns = headers(columns, mode);
  try {
    if (format === 'csv') {
      const stream = createWriteStream(temporary, { flags: 'wx', encoding: 'utf8' });
      const failure = new Promise<never>((_, reject) => stream.once('error', reject));
      void failure.catch(() => {});
      try {
        await Promise.race([once(stream, 'open'), failure]);
        await Promise.race([writeChunk(stream, '\uFEFF' + outputColumns.map(csvCell).join(',') + '\r\n'), failure]);
        for await (const page of pages) {
          checkSignal(signal);
          for (const row of page.rows) {
            checkSignal(signal);
            await Promise.race([writeChunk(stream, rowValues(row, columns, mode).map(csvCell).join(',') + '\r\n'), failure]);
            rows++;
          }
          options.onProgress?.({ rows, bytes: 0 });
        }
        stream.end();
        await Promise.race([once(stream, 'finish'), failure]);
      } catch (error) {
        stream.destroy();
        await once(stream, 'close').catch(() => {});
        throw error;
      }
    } else {
      const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
        filename: temporary,
        useStyles: false,
        useSharedStrings: false,
      });
      const sheet = workbook.addWorksheet('历史数据', { views: [{ state: 'frozen', ySplit: 1 }] });
      sheet.columns = outputColumns.map((header, index) => ({
        header,
        key: `c${index}`,
        width: index === 0 ? 28 : Math.min(34, Math.max(14, header.length + 2)),
      }));
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: outputColumns.length } };
      sheet.getRow(1).commit();
      try {
        for await (const page of pages) {
          checkSignal(signal);
          for (const row of page.rows) {
            checkSignal(signal);
            // Store decimal timestamps and 64-bit telemetry values as text to retain exact precision.
            sheet.addRow(rowValues(row, columns, mode)).commit();
            rows++;
          }
          options.onProgress?.({ rows, bytes: 0 });
        }
        await workbook.commit();
      } catch (error) {
        await workbook.commit().catch(() => {});
        throw error;
      }
    }
    const bytes = (await stat(temporary)).size;
    await publishFile(temporary, destination, options.replaceExisting === true);
    options.onProgress?.({ rows, bytes });
    return { path: destination, rows, bytes };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function paragraph(value: string, style = '') {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${xml(value)}</w:t></w:r></w:p>`;
}

function imageDrawing(index: number) {
  return '<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="5791200" cy="3257550"/><wp:docPr id="@imageId" name="历史查询图"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="history.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="@relation" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5791200" cy="3257550"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'.replace('@imageId', String(index + 1)).replace('@relation', 'rId' + (index + 2));
}

function reportTable(headersRow: string[], rows: string[][]) {
  const cell = (value: string) => `<w:tc><w:tcPr><w:tcW w:w="2100" w:type="dxa"/></w:tcPr>${paragraph(value)}</w:tc>`;
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr><w:tblGrid>${headersRow.map(() => '<w:gridCol w:w="2100"/>').join('')}</w:tblGrid><w:tr>${headersRow.map(cell).join('')}</w:tr>${rows.map(row => `<w:tr>${row.map(cell).join('')}</w:tr>`).join('')}</w:tbl>`;
}

/** Build a portable DOCX summary from the same frozen query pages used by the result view. */
export async function buildHistoryReport(options: HistoryReportOptions): Promise<HistoryExportResult> {
  const { destination, pages, columns, signal } = options;
  if (!path.isAbsolute(destination)) throw new Error('报告位置必须是已授权的绝对路径。');
  let rowCount = 0;
  const temporary = destination + '.' + randomUUID() + '.tmp';
  const preview: string[][] = [];
  const template = options.template ?? defaultReportTemplate;
  const images = options.plotImages?.length ? options.plotImages : options.plotPng?.length ? [options.plotPng] : [];
  const previewLimit = template.sections.includes('table') ? template.previewRows : 0;
  const headSize = Math.ceil(previewLimit / 2);
  let firstTime = '', lastTime = '';
  try {
    for await (const page of pages) {
      checkSignal(signal);
      for (const row of page.rows) {
        checkSignal(signal);
        if (!firstTime) firstTime = row.timeNs;
        lastTime = row.timeNs;
        rowCount++;
        if (previewLimit) {
          preview.push([row.timeNs, row.source ?? '', row.channel ?? '', ...columns.slice(0, 6).flatMap(column => {
            const value = row.values[column.id];
            const contents = cellValue(value, options.valueMode);
            return [...(Array.isArray(contents) ? contents : [contents]), qualityText(value)];
          })]);
          if (preview.length > previewLimit) preview.splice(headSize === previewLimit ? 0 : headSize, 1);
        }
      }
      options.onProgress?.({ rows: rowCount });
    }
    const sampleColumns = ['接收时间（纳秒）', '来源', '通道', ...columns.slice(0, 6).flatMap(column => {
      const name = [column.name || column.id, column.id, column.unit].filter(Boolean).join(' · ');
      return [
        [name, options.valueMode === 'both' ? '源码 / 工程值' : options.valueMode === 'raw' ? '源码' : '工程值'].join(' · '),
        `${name} · 质量`,
      ];
    })];
    const blocks: Record<ReportSection, string[]> = {
      overview: [
        paragraph('查询概况', 'Heading1'),
        paragraph(`数据来源：${options.sourceLabel}`),
        paragraph(`查询标识：${options.queryId}`),
        paragraph(`接收时间范围：${options.displayFrom ?? options.fromNs} 至 ${options.displayTo ?? options.toNs}`),
        paragraph(`结果逻辑帧数：${rowCount}`),
        paragraph(`首个样本：${firstTime || '无数据'} · 末个样本：${lastTime || '无数据'}`),
        paragraph(`选取变量：${columns.map(column => `${column.name || column.id} [${column.id}]`).join('、') || '无'}`),
      ],
      figures: images.length ? [paragraph('绘图', 'Heading1'), ...images.map((_, index) => imageDrawing(index))] : [],
      table: [paragraph('结果样本预览', 'Heading1'), reportTable(sampleColumns, preview)],
      notes: template.notes ? [paragraph('说明', 'Heading1'), ...template.notes.split(/\r?\n/).map(line => paragraph(line))] : [],
    };
    const body = [
      paragraph(options.title || template.title, 'Title'),
      ...template.sections.flatMap(section => blocks[section]),
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000" w:header="500" w:footer="500" w:gutter="0"/></w:sectPr>',
    ].join('');
    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
    const files: Record<string, Uint8Array> = {
      '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'),
      '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
      'word/document.xml': strToU8(documentXml),
      'word/styles.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:eastAsia="Microsoft YaHei" w:hAnsi="Arial"/><w:sz w:val="20"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr/></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style></w:styles>'),
      'word/_rels/document.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'),
    };
    if (template.sections.includes('figures') && images.length) {
      const relationships = images.map((image, index) => {
        const filename = index === 0 ? 'history.png' : `history-${index + 1}.png`;
        files['word/media/' + filename] = new Uint8Array(image);
        return `<Relationship Id="rId${index + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${filename}"/>`;
      }).join('');
      const relationshipPath = 'word/_rels/document.xml.rels';
      files[relationshipPath] = strToU8(new TextDecoder().decode(files[relationshipPath]).replace('</Relationships>', relationships + '</Relationships>'));
    }
    await mkdir(path.dirname(destination), { recursive: true });
    checkSignal(signal);
    await import('node:fs/promises').then(({ writeFile }) => writeFile(temporary, zipSync(files), { flag: 'wx' }));
    const bytes = (await stat(temporary)).size;
    await publishFile(temporary, destination, options.replaceExisting === true);
    return { path: destination, rows: rowCount, bytes };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export function historyReportPreviewRows(page: HistoryExportPage, columns: HistoryExportColumn[], mode: HistoryExportValueMode) {
  return page.rows.map(row => rowValues(row, columns, mode));
}
