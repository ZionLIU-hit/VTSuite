import { parentPort, workerData } from 'node:worker_threads';
import mammoth from 'mammoth';
import ExcelJS from 'exceljs';
// A fixed parser entry avoids pdf-parse's debug entry and dynamic version lookup.
// @ts-expect-error pdf-parse ships no types for the embedded PDF.js entry.
import PDFJS from 'pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js';
const MAX_TEXT = 2_000_000;
async function extract() {
  const { bytes, format } = workerData as { bytes: Uint8Array; format: string };
  const buffer = Buffer.from(bytes);
  let text = '', warning = '', omittedPages = false;
  if (format === 'docx') {
    const result = await mammoth.extractRawText({ buffer });
    text = result.value;
    warning = result.messages.map(m => m.message).slice(0, 10).join('; ');
  } else if (format === 'xlsx') {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    for (const sheet of workbook.worksheets) {
      text += `\n# ${sheet.name}\n`;
      sheet.eachRow((row, index) => {
        if (text.length >= MAX_TEXT) return;
        const cells: string[] = [];
        row.eachCell((cell, col) => { cells.push(`${col}=${cell.text}`); });
        text += `${index}: ${cells.join('\t')}\n`;
      });
      if (text.length >= MAX_TEXT) break;
    }
    warning = '公式只读取已保存的结果，不执行公式、宏或外部链接。';
  } else if (format === 'pdf') {
    PDFJS.disableWorker = true;
    const doc = await PDFJS.getDocument(new Uint8Array(buffer));
    try {
      for (let i = 1; i <= Math.min(doc.numPages, 500); i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        let lastY: number | undefined;
        text += `\n# Page ${i}\n`;
        for (const item of content.items) {
          text += (lastY === undefined || lastY === item.transform[5] ? ' ' : '\n') + item.str;
          lastY = item.transform[5];
        }
        if (text.length >= MAX_TEXT) break;
      }
      if (doc.numPages > 500) { warning = '只提取前 500 页。'; omittedPages = true; }
      if (!text.replace(/# Page \d+/g, '').trim()) warning = '未提取到可选择的文字；可能是扫描版 PDF，本版不支持 OCR。';
    } finally { await doc.destroy(); }
  }
  const extractionTruncated = text.length >= MAX_TEXT || omittedPages;
  parentPort!.postMessage({ text: text.slice(0, MAX_TEXT), warning, extractionTruncated });
}
extract().catch(error => parentPort!.postMessage({ error: error instanceof Error ? error.message : '格式解析失败' }));
