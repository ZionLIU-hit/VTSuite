import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { combineProtocols } from './batch-exchange.js';
import { workbookBatchName } from './protocol-exchange.js';
import type { Definition } from './controller.js';

type Service = Pick<TelemetryService, 'request' | 'importPickedProtocol'>;

export async function importWorkbookFolder(service: Service, scope: NativeModelScope, directory: string, signal: AbortSignal) {
  const source = await inspectSourcePath(directory, signal);
  if (source.type !== 'directory') throw new RuntimeFailure('INVALID_ARGUMENT', '请选择包含 XLSX 分包的文件夹。');
  const entries = await readdir(source.absolutePath, { withFileTypes: true });
  signal.throwIfAborted();
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  const paths = entries
    .filter(entry => entry.isFile() && !entry.name.startsWith('~$') && /\.xlsx$/i.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0))
    .map(name => path.join(source.absolutePath, name));
  if (!paths.length)
    throw new RuntimeFailure('NO_WORKBOOKS', '所选文件夹中没有可导入的 XLSX 文件。请直接选择存放分包的文件夹。');
  return importProtocolBatch(service, scope, paths, signal, path.basename(source.absolutePath) || '合并协议');
}

export async function importProtocolBatch(service: Service, scope: NativeModelScope, paths: string[], signal: AbortSignal, batchName = '合并协议') {
  if (paths.some(file => !/\.(xlsx|xml)$/i.test(file)))
    throw new RuntimeFailure('FORMAT_UNSUPPORTED', '多选合并仅支持 XLSX、XML。其他格式请单独导入。');
  const inputs = [];
  let draftId: string | undefined;
  // The native runtime keeps one import draft per model. Drain all pages of
  // each source before selecting another, then validate the combined draft.
  for (const file of paths) {
    signal.throwIfAborted();
    const sourceName = path.basename(file);
    try {
      const source = await inspectSourcePath(file, signal);
      if (source.type !== 'file') throw Error('请选择普通文件。');
      const draft = await service.importPickedProtocol(scope, source.absolutePath, signal);
      if ((draft.status && draft.status !== 'OK') || !draft.draftId || draft.errorTotal > 0)
        throw Error(draft.issues?.find((i: Definition) => i.severity === 'error')?.message ?? draft.message ?? '请单独导入此文件并修正错误。');
      draftId = draft.draftId;
      const protocol = draft.protocol ?? draft.draft?.protocol ?? {};
      const telemetry = [...(draft.definitions ?? protocol.telemetry ?? [])];
      while (telemetry.length < draft.total) {
        const page = await service.request('tm.protocol.importPage', { draftId, offset: telemetry.length, limit: 500 }, scope, signal);
        if (page.status && page.status !== 'OK') throw Error(page.message || '导入草稿分页读取失败。');
        const rows = page.definitions ?? page.protocol?.telemetry;
        if (!rows?.length) throw Error('导入草稿分页不完整。');
        telemetry.push(...rows);
      }
      if (!telemetry.length) throw Error('没有可导入的遥测。');
      if (draft.total != null && telemetry.length !== Number(draft.total)) throw Error('导入草稿行数不一致。');
      inputs.push({ sourceName, protocol: { ...protocol, telemetry } });
    } catch (e) {
      signal.throwIfAborted();
      throw new RuntimeFailure('PROTOCOL_IMPORT_FAILED', sourceName + ' · ' + (e as Error).message);
    }
  }
  signal.throwIfAborted();
  const protocol = combineProtocols(inputs);
  protocol.protocolName = batchName;
  const result = await service.request('tm.protocol.importValidate', { draftId, protocol, offset: 0, limit: 200 }, scope, signal);
  return { ...result, tableCount: 0, sourceNames: inputs.map(i => i.sourceName), sourceName: batchName };
}

function workbookNames(packets: Definition[]) {
  const used = new Set<string>(), ids = new Set<string>();
  return packets.map(packet => {
    if (typeof packet?.id !== 'string' || !packet.id || ids.has(packet.id))
      throw new RuntimeFailure('PACKET_NOT_FOUND', '分包 ID 缺失或重复。');
    ids.add(packet.id);
    let stem = String(packet.name || packet.id).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100).replace(/[. ]+$/, '') || '分包';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)) stem = '_' + stem;
    let filename = stem + '.xlsx';
    for (let suffix = 2; used.has(filename.toLowerCase()); suffix++) filename = stem + '-' + suffix + '.xlsx';
    used.add(filename.toLowerCase());
    return { packetId: packet.id, filename };
  });
}

async function exists(file: string) {
  try { await lstat(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

export async function exportPacketWorkbooks(service: Service, scope: NativeModelScope, args: Record<string, unknown>, signal: AbortSignal) {
  const source = scope.sources.find(s => s.id === args.sourceId && isProtocolDirectory(s, 'tm_protocol'));
  if (!source) throw new RuntimeFailure('MODEL_LIBRARY_REQUIRED', '请选择当前型号已登记的遥测协议目录。');
  if (!args.resourceId) throw new RuntimeFailure('SOURCE_REQUIRED', '请选择已保存的遥测协议。');
  const input = { resourceId: args.resourceId, saved: true, ...(args.protocolSourceId ? { protocolSourceId: args.protocolSourceId } : {}) };
  // The dialog already read the saved packet list. Keep that exact selection and
  // let native validate its version, source and packet ID on each write.
  let version = args.version, packets = args.packetSelection;
  if (packets == null) {
    const saved = await service.request('tm.protocol.describe', { ...input, limit: 1 }, scope, signal);
    if (version && version !== saved.version)
      throw new RuntimeFailure('VERSION_CONFLICT', '协议已改变，请重新选择导出内容。');
    version = saved.version;
    packets = saved.protocol?.telemetryModel?.packets;
  }
  if (typeof version !== 'string' || !version)
    throw new RuntimeFailure('VERSION_CONFLICT', '请重新选择要导出的协议版本。');
  if (!Array.isArray(packets) || !packets.length)
    throw new RuntimeFailure('PACKET_NOT_FOUND', '当前协议来源没有已定义的分包。');
  const plan = workbookNames(packets);
  const relative = String(args.relativeDirectory ?? '').replaceAll('\\', '/');
  const segments = relative ? relative.split('/') : [];
  let directory = await sourceRoot(source, signal);
  for (const segment of segments) {
    if (!segment || /[<>:"|?*\x00-\x1f]|[. ]$/.test(segment))
      throw new RuntimeFailure('INVALID_DESTINATION', '请选择已登记目录下的有效子目录。');
    directory = path.join(directory, segment);
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new RuntimeFailure('INVALID_DESTINATION', '导出目录不能是链接。');
  }
  // A same-parent rename publishes all workbooks together. Avoid per-file
  // copies, and never let an incomplete export appear as a finished batch.
  const sha = /^[0-9a-f]{64}$/i.test(version) ? version : createHash('sha256').update(version).digest('hex');
  const batch = workbookBatchName(sha);
  const stage = await mkdtemp(path.join(directory, 'tm-export-'));
  let published = false;
  try {
    for (const { filename, packetId } of plan) {
      signal.throwIfAborted();
      const relativePath = path.posix.join(relative, path.basename(stage), filename);
      const result = await service.request('tm.protocol.export', { ...input, version, packetId,
        ...(args.exportByteDelta != null ? { exportByteDelta: args.exportByteDelta } : {}),
        ...(args.exportEdsByteOffset != null ? { exportEdsByteOffset: args.exportEdsByteOffset } : {}),
        saveTo: { sourceId: source.id, relativePath }, overwrite: false }, scope, signal);
      if (result.status !== 'OK') throw new RuntimeFailure(result.status, filename + ' · ' + result.message);
    }
    const expected = new Set(plan.map(item => item.filename));
    const output = await readdir(stage, { withFileTypes: true });
    if (output.length !== expected.size || output.some(file => !file.isFile() || !expected.has(file.name)))
      throw new RuntimeFailure('EXPORT_FAILED', '导出的分包文件不完整。');
    for (let seq = 1; ; seq++) {
      signal.throwIfAborted();
      const folder = seq === 1 ? batch : batch + '-' + seq;
      const target = path.join(directory, folder);
      if (await exists(target)) continue;
      signal.throwIfAborted();
      try { await rename(stage, target); }
      catch (error) {
        if (await exists(target)) continue; // simultaneous export in the same second
        throw error;
      }
      published = true;
      const relativeDirectory = path.posix.join(relative, folder);
      const files = plan.map(({ filename }) => path.posix.join(relativeDirectory, filename));
      return { status: 'OK', relativeDirectory, files };
    }
  } finally {
    if (!published) {
      await Promise.all(plan.map(({ filename }) => unlink(path.join(stage, filename)).catch(() => {})));
      await rmdir(stage).catch(() => {});
    }
  }
}
