import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { appendFile, copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { reportVerdictLabels } from '../../vtsuite-core/src/report/report-types.js';
import type { ReportExport, ReportRun } from '../../vtsuite-core/src/report/report-types.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/failure.js';

const runProcess = promisify(execFile);
const MiB = 1024 * 1024;
type Args = Record<string, unknown>;
type Upload = {
  modelId: string; dir: string; sequence: number; file: number; bytes: number; partBytes: number;
  timer: NodeJS.Timeout; busy: boolean;
};
type Snapshot = Omit<ReportExport, 'runs'> & {
  runs: (Omit<ReportRun, 'items'> & { items: (Omit<ReportRun['items'][number], 'png'|'extraFigures'> & {
    png?: number; extraFigures?: {png:number; title:string; caption?:string}[];
  })[] })[];
};
type Call = (method: string, args: Args, signal: AbortSignal) => Promise<Args>;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new RuntimeFailure('TEST_REPORT_FAILED', message);
}

function locations(scope: NativeModelScope) {
  const sources = scope.sources.filter(s => s.type === 'directory' && s.category === '试验数据')
    .map(s => ({ id: s.id, displayName: s.displayName, path: s.absolutePath }));
  return { sources, defaultRoot: sources[0]?.path || scope.rootPath || '' };
}

function checkName(name: string) {
  check(name.length > 0 && name.length <= 180 && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) && !name.startsWith('.'),
  '报告目录或文件名无效，请使用普通文件名。');
}

async function destination(scope: NativeModelScope, report: Snapshot) {
  const { sources, defaultRoot } = locations(scope);
  const root = report.sourceId ? sources.find(s => s.id === report.sourceId)?.path : defaultRoot;
  check(root && path.isAbsolute(root), '请为当前型号登记试验数据目录。');
  const relative = report.relativePath ?? '测试报告';
  check(typeof relative === 'string' && typeof report.filename === 'string', '报告路径无效。');
  let folder = await realpath(root);
  const checkDir = async (dir: string) => {
    const info = await lstat(dir);
    check(info.isDirectory() && !info.isSymbolicLink() && !path.relative(dir, await realpath(dir)),
      '报告目录不能是链接或目录联接。');
  };
  await checkDir(root);
  for (const part of relative === '' ? [] : relative.split(/[\\/]/)) {
    checkName(part);
    folder = path.join(folder, part);
    if (!report.append) await mkdir(folder).catch(e => { if (e.code !== 'EEXIST') throw e; });
    await checkDir(folder);
  }
  const file = report.filename.trim().replace(/\.docx$/i, '');
  checkName(file);
  return { folder, file, target: path.join(folder, file + '.docx') };
}

async function digest(file: string) {
  const info = await lstat(file);
  check(info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= 256 * MiB,
    '文档必须是 256 MB 以内的普通文件。');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Publish without ever replacing a file created by another export.
async function publishNew(from: string, to: string) {
  try { await link(from, to); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (['EPERM', 'ENOTSUP', 'EXDEV', 'EINVAL', 'EOPNOTSUPP'].includes(String(code))) {
      try { return await copyFile(from, to, constants.COPYFILE_EXCL); }
      catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code !== 'EEXIST') throw copyError;
      }
    } else if (code !== 'EEXIST') throw e;
    throw new Error('目标已存在，请更改报告名称或选择追加。');
  }
}

export class ReportService {
  private readonly uploads = new Map<string, Upload>();
  private readonly publishing = new Set<string>();
  constructor(private readonly executable: string, private readonly cache: string) {}

  private async cancel(id: string) {
    const upload = this.uploads.get(id);
    if (!upload || upload.busy) return;
    this.uploads.delete(id);
    clearTimeout(upload.timer);
    await rm(upload.dir, { recursive: true, force: true }).catch(() => {});
  }

  async dispose() { await Promise.all([...this.uploads.keys()].map(id => this.cancel(id))); }

  async request(scope: NativeModelScope, method: string, args: Args, signal: AbortSignal, call: Call): Promise<Args> {
    check(scope.actor.kind === 'ui', '仅支持工作台导出报告。');
    signal.throwIfAborted();
    if (method === 'test.report.locations') return { status: 'OK', ...locations(scope) };
    if (method === 'test.report.begin') {
      check(this.uploads.size < 8, '当前导出任务过多，请稍后重试。');
      const uploadId = randomUUID();
      await mkdir(this.cache, { recursive: true });
      const dir = await mkdtemp(path.join(this.cache, 'report-'));
      const timer = setTimeout(() => { void this.cancel(uploadId); }, 300_000);
      timer.unref();
      this.uploads.set(uploadId, { modelId: scope.modelId, dir, sequence: 0, file: 0, bytes: 0, partBytes: 0, timer, busy: false });
      return { status: 'OK', uploadId };
    }
    const id = String(args.uploadId);
    const upload = this.uploads.get(id);
    check(upload && upload.modelId === scope.modelId && !upload.busy, '报告任务已失效或正在处理。');
    if (method === 'test.report.cancel') {
      await this.cancel(id);
      return { status: 'OK' };
    }
    check(args.sequence === upload.sequence, '报告分片顺序有误，请重新导出。');
    upload.busy = true;
    try {
      if (method === 'test.report.chunk') {
        const { file, data } = args;
        check(typeof file === 'number' && (file === upload.file || file === upload.file + 1)
          && typeof data === 'string' && data.length && data.length <= (file ? 262144 : 65536),
        '报告分片无效。');
        const bytes = Buffer.from(data, file ? 'base64' : 'utf8');
        if (file) check(bytes.toString('base64') === data, '图片分片无效。');
        const partBytes = (file === upload.file ? upload.partBytes : 0) + bytes.length;
        check(partBytes <= (file ? 16 : 32) * MiB && upload.bytes + bytes.length <= 256 * MiB, '报告过大，请分批导出。');
        await appendFile(path.join(upload.dir, file ? file + '.png' : 'input.json'), bytes);
        upload.file = file;
        upload.partBytes = partBytes;
        upload.bytes += bytes.length;
        upload.sequence++;
        upload.timer.refresh();
        return { status: 'OK' };
      }
      check(method === 'test.report.finish', '未知报告操作。');
      return await this.finish(scope, upload, signal, call);
    } finally {
      upload.busy = false;
      if (method === 'test.report.finish') await this.cancel(id);
    }
  }
  private async finish(scope: NativeModelScope, upload: Upload, signal: AbortSignal, call: Call): Promise<Args> {
    const report: Snapshot = JSON.parse(await readFile(path.join(upload.dir, 'input.json'), 'utf8'));
    check(Array.isArray(report.runs) && report.runs.length && [report.append, report.images, report.xlsx]
      .every(option => option === undefined || typeof option === 'boolean'), '报告参数无效。');
    const warnings: string[] = [];
    let images = 0;
    for (const run of report.runs) {
      check(run.modelId === scope.modelId && typeof run.runId === 'string' && run.runId.length && run.runId.length <= 160
        && (run.kind === 'testing' || run.kind === 'monitoring') && Array.isArray(run.items), '报告数据不属于当前型号。');
      if (run.kind === 'testing') {
        const archive = await call('test.record.get', { runId: run.runId, limit: 1 }, signal);
        check(archive.status === 'OK' && typeof archive.evidenceSha256 === 'string'
          && (!run.evidenceSha256 || archive.evidenceSha256 === run.evidenceSha256), '测试档案校验失败，请重新打开报告。');
        run.evidenceSha256 = archive.evidenceSha256;
      }
      for (const item of run.items) {
        check(typeof item.verdict === 'string' && Object.hasOwn(reportVerdictLabels, item.verdict), '判读状态无效。');
        if (item.plotOnly !== undefined)
          check(typeof item.plotOnly === 'boolean' && (!item.plotOnly || item.verdict === 'INFO'), '仅绘图条目不能带判读结论。');
        if (item.png !== undefined) check(item.png === ++images && item.selected && item.plot, '图像与报告条目不匹配。');
        if (item.extraFigures !== undefined) {
          check(!!item.png && Array.isArray(item.extraFigures), '附图缺少对应的主图。');
          for (const fig of item.extraFigures) {
            check(fig && fig.png === ++images && typeof fig.title === 'string'
              && (fig.caption == null || typeof fig.caption === 'string'), '附图与报告条目不匹配。');
          }
        }
        if (item.selected && item.plot && !item.png && !item.warning) item.warning = item.plotOnly
          ? '未获取曲线，请检查区间内的历史数据。' : '未获取曲线，仅导出判读结果。';
      }
    }
    check(images === upload.file, '报告图片缺失。');
    if (report.images && !images) warnings.push('没有可另存的图片。');
    const { folder, file, target } = await destination(scope, report);
    const key = target.toLowerCase();
    check(!this.publishing.has(key), '该文件正在生成，请稍后重试。');
    this.publishing.add(key);
    const saved: string[] = [];
    let stage: string | undefined, published = false;
    try {
      stage = await mkdtemp(path.join(folder, '.vtsuite-report-'));
      const manifest = path.join(upload.dir, 'input.json');
      const generated = path.join(stage, 'report.docx');
      const source = path.join(stage, 'original.docx');
      const fingerprint = report.append ? await digest(target) : '';
      if (report.append) {
        await copyFile(target, source, constants.COPYFILE_EXCL);
        check(await digest(source) === fingerprint, '追加期间原文件已变化。');
      }
      await writeFile(manifest, JSON.stringify(report), { signal });
      const runtime = path.dirname(this.executable);
      try {
        await runProcess(path.join(runtime, 'python', 'python.exe'), ['-I', '-B', '-X', 'utf8',
          path.join(runtime, 'tools', 'testing', 'document_renderer.py'), 'report', manifest, generated],
        { signal, timeout: 180_000, maxBuffer: 128 * 1024, windowsHide: true, cwd: runtime });
      } catch (e) {
        signal.throwIfAborted();
        const detail = String((e as { stderr?: string }).stderr ?? '').trim().split(/\r?\n/).pop();
        throw new Error('报告生成失败，请检查文档格式和离线组件。' + (detail ?? '').slice(0, 250));
      }
      const sha256 = await digest(generated);
      const suffix = report.append ? '-' + randomUUID().slice(0, 8) : '';
      const stem = path.join(folder, file + suffix);
      const result: Args = { status: 'OK', path: target, sha256, warnings };
      if (report.xlsx) {
        const spreadsheet = path.join(stage, 'report.xlsx');
        await digest(spreadsheet);
        await publishNew(spreadsheet, stem + '.xlsx');
        saved.push(stem + '.xlsx');
        result.xlsxPath = stem + '.xlsx';
      }
      if (report.images && images) {
        const directory = stem + '-images';
        await mkdir(directory);
        saved.push(directory);
        for (let i = 1; i <= images; i++) {
          signal.throwIfAborted();
          const image = path.join(directory, '图' + i + '.png');
          await copyFile(path.join(upload.dir, i + '.png'), image, constants.COPYFILE_EXCL);
          saved.push(image);
        }
        result.imagesPath = directory;
      }
      signal.throwIfAborted();
      if (report.append) {
        const backup = stem + '.bak.docx';
        await publishNew(source, backup);
        saved.push(backup);
        check(await digest(target) === fingerprint, '原文件已被修改，本次追加已取消。');
        signal.throwIfAborted();
        await rename(generated, target);
        result.backupPath = backup;
      } else await publishNew(generated, target);
      published = true;
      // An event failure cannot invalidate a published file or trigger a second append.
      try {
        await call('test.report.receipt', { path: target, sha256, append: !!report.append,
          runs: report.runs.map(({ kind, runId, evidenceSha256 }) => ({ kind, runId, evidenceSha256 })) }, new AbortController().signal);
      } catch (error) { warnings.push('报告已保存，导出事件未完整登记。' + (error as Error).message); }
      return result;
    } finally {
      if (!published) for (const item of saved.reverse()) {
        if (item.endsWith('-images')) await rmdir(item).catch(() => {});
        else await rm(item, { force: true }).catch(() => {});
      }
      if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
      this.publishing.delete(key);
    }
  }
}
