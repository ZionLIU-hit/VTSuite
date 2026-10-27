import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { ResourceResolver } from '../search/resources.js';
import { checkSignal, fail, integer, LibraryError } from '../types.js';

export const TEXT_FORMATS = new Set(['txt', 'md', 'json', 'xml', 'csv', 'log', 'yaml', 'yml']);
export const DOCUMENT_FORMATS = new Set([...TEXT_FORMATS, 'docx', 'pdf', 'xlsx']);
interface Extracted { text: string; warning: string; extractionTruncated: boolean }
export function decodeText(bytes: Uint8Array): Extracted {
  let encoding = 'utf-8', start = 0, warning = '';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) { encoding = 'utf-16le'; start = 2; }
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) { encoding = 'utf-16be'; start = 2; }
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(start)); }
  catch {
    if (encoding !== 'utf-8') fail('READ_FAILED', '文本编码损坏，无法正确解析。');
    try { text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); warning = 'UTF-8 解码失败，按 GB18030 解码；请核对编码。'; }
    catch { return fail('READ_FAILED', '文本不是有效 UTF-8 或 GB18030，请转换编码后再试。'); }
  }
  if (text.includes('\0')) fail('UNSUPPORTED_FORMAT', '文件包含二进制内容，不能作为普通文本读取。');
  const extractionTruncated = text.length > 2_000_000;
  return { text: text.slice(0, 2_000_000), warning, extractionTruncated };
}
export function extractDocument(bytes: Uint8Array, format: string, signal: AbortSignal): Promise<Extracted> {
  checkSignal(signal);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./reader-worker.cjs', import.meta.url), { workerData: { bytes, format }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    let done = false;
    const settle = async (error?: unknown, value?: Extracted) => {
      if (done) return; done = true;
      clearTimeout(timer); signal.removeEventListener('abort', onAbort);
      await worker.terminate();
      if (error) reject(error); else resolve(value!);
    };
    const onAbort = () => void settle(new LibraryError('CANCELLED', '正文读取已取消。'));
    const timer = setTimeout(() => void settle(new LibraryError('READ_FAILED', '文档解析超过 15 秒，请缩小文档。')), 15000);
    signal.addEventListener('abort', onAbort, { once: true });
    worker.once('message', value => void settle(value.error ? new LibraryError('READ_FAILED', `文档解析失败：${value.error}`) : undefined, value));
    worker.once('error', error => void settle(error));
    worker.once('exit', code => { if (!done) void settle(new LibraryError('READ_FAILED', `文档解析进程退出（${code}）。`)); });
    if (signal.aborted) onAbort();
  });
}
export class ResourceReaderService {
  constructor(readonly resolver: ResourceResolver) {}
  async read(id: string, offsetValue: unknown, lengthValue: unknown, signal: AbortSignal) {
    const offset = integer(offsetValue, 0, 0, 2_000_000, 'offset');
    const maxChars = integer(lengthValue, 8000, 1, 32000, 'maxChars');
    const resource = await this.resolver.resolve(id, signal);
    if (!DOCUMENT_FORMATS.has(resource.extension)) fail('UNSUPPORTED_FORMAT', `不支持 .${resource.extension} 正文提取；支持文本、DOCX、文本 PDF 和 XLSX。`);
    if (resource.size > 32 * 1024 * 1024) fail('FILE_TOO_LARGE', '单个文件超过 32 MiB，请先缩小文件。');
    const buffer = await readFile(resource.absolutePath, { signal });
    if (buffer.length > 32 * 1024 * 1024) fail('FILE_TOO_LARGE', '文件在读取期间变大，已停止解析。');
    checkSignal(signal);
    const result = TEXT_FORMATS.has(resource.extension) ? decodeText(buffer) : await extractDocument(buffer, resource.extension, signal);
    checkSignal(signal);
    if (offset > result.text.length) fail('INVALID_ARGUMENT', 'offset 超过当前提取正文长度；文件可能已修改，请从 0 重读。');
    const text = result.text.slice(offset, offset + maxChars);
    const hasMore = offset + text.length < result.text.length;
    return { status: 'OK', resourceId: id, filename: resource.filename, format: resource.extension, modifiedAt: resource.modifiedAt, text, offset,
      nextOffset: hasMore ? offset + text.length : null, truncated: hasMore || result.extractionTruncated,
      extractionTruncated: result.extractionTruncated, warning: [result.warning, result.extractionTruncated ? '已触发正文提取上限（2,000,000 字符或 PDF 500 页），后续内容未提取。' : ''].filter(Boolean).join(' ') };
  }
}
