import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { combineProtocols } from './batch-exchange.js';
import type { Definition } from './controller.js';

type Service = Pick<TelemetryService, 'request' | 'importPickedProtocol'>;

export async function importProtocolBatch(service: Service, scope: NativeModelScope, paths: string[], signal: AbortSignal) {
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
      if (!draft.draftId || draft.errorTotal > 0)
        throw Error(draft.issues?.find((i: Definition) => i.severity === 'error')?.message ?? draft.message ?? '请单独导入此文件并修正错误。');
      draftId = draft.draftId;
      const protocol = draft.protocol ?? draft.draft?.protocol ?? {};
      const telemetry = [...(draft.definitions ?? protocol.telemetry ?? [])];
      while (telemetry.length < draft.total) {
        const page = await service.request('tm.protocol.importPage', { draftId, offset: telemetry.length, limit: 500 }, scope, signal);
        const rows = page.definitions ?? page.protocol?.telemetry;
        if (!rows?.length) throw Error('导入草稿分页不完整。');
        telemetry.push(...rows);
      }
      inputs.push({ sourceName, protocol: { ...protocol, telemetry } });
    } catch (e) {
      signal.throwIfAborted();
      throw new RuntimeFailure('PROTOCOL_IMPORT_FAILED', sourceName + ' · ' + (e as Error).message);
    }
  }
  const protocol = combineProtocols(inputs);
  const result = await service.request('tm.protocol.importValidate', { draftId, protocol, offset: 0, limit: 200 }, scope, signal);
  return { ...result, tableCount: 0, sourceNames: inputs.map(i => i.sourceName), sourceName: '合并协议' };
}

function workbookNames(packets: Definition[]) {
  const used = new Set<string>();
  return packets.map(packet => {
    if (!packet.id) throw new RuntimeFailure('PACKET_NOT_FOUND', '分包缺少 ID。');
    let stem = String(packet.name || packet.id).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100).replace(/[. ]+$/, '') || '分包';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)) stem = '_' + stem;
    let filename = stem + '.xlsx';
    for (let suffix = 2; used.has(filename.toLowerCase()); suffix++) filename = stem + '-' + suffix + '.xlsx';
    used.add(filename.toLowerCase());
    return { packetId: packet.id, filename };
  });
}

export async function exportPacketWorkbooks(service: Service, scope: NativeModelScope, args: Record<string, unknown>, signal: AbortSignal) {
  const source = scope.sources.find(s => s.id === args.sourceId && isProtocolDirectory(s, 'tm_protocol'));
  if (!source) throw new RuntimeFailure('MODEL_LIBRARY_REQUIRED', '请选择当前型号已登记的遥测协议目录。');
  if (!args.resourceId) throw new RuntimeFailure('SOURCE_REQUIRED', '请选择已保存的遥测协议。');
  const input = { resourceId: args.resourceId, saved: true, ...(args.protocolSourceId ? { protocolSourceId: args.protocolSourceId } : {}) };
  const saved = await service.request('tm.protocol.describe', { ...input, limit: 1 }, scope, signal);
  if (!saved.version || (args.version && args.version !== saved.version))
    throw new RuntimeFailure('VERSION_CONFLICT', '协议已改变，请重新选择导出内容。');
  const packets = saved.protocol?.telemetryModel?.packets;
  if (!packets?.length) throw new RuntimeFailure('PACKET_NOT_FOUND', '当前协议来源没有已定义的分包。');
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
  for (const { filename } of plan) {
    try { await lstat(path.join(directory, filename)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
    throw new RuntimeFailure('FILE_EXISTS', filename + ' 已存在，请选择其他目录。');
  }
  // Prepare all packets before publishing any workbook. A formula dependency
  // or version conflict in a later packet must leave the destination untouched.
  const stage = await mkdtemp(path.join(directory, 'tm-export-'));
  const files: string[] = [];
  try {
    for (const { filename, packetId } of plan) {
      signal.throwIfAborted();
      const relativePath = path.posix.join(relative, path.basename(stage), filename);
      const result = await service.request('tm.protocol.export', { ...input, version: saved.version, packetId,
        ...(args.exportEdsByteOffset != null ? { exportEdsByteOffset: args.exportEdsByteOffset } : {}),
        saveTo: { sourceId: source.id, relativePath }, overwrite: false }, scope, signal);
      if (result.status !== 'OK') throw new RuntimeFailure(result.status, filename + ' · ' + result.message);
    }
    signal.throwIfAborted();
    for (const { filename } of plan) {
      try { await copyFile(path.join(stage, filename), path.join(directory, filename), constants.COPYFILE_EXCL); }
      catch (e) { throw new RuntimeFailure('EXPORT_FAILED', '已导出 ' + files.length + ' 个文件，写入 ' + filename + ' 失败。' + (e as Error).message); }
      files.push(path.posix.join(relative, filename));
    }
    return { status: 'OK', files };
  } finally {
    await Promise.all(plan.map(({ filename }) => unlink(path.join(stage, filename)).catch(() => {})));
    await rmdir(stage).catch(() => {});
  }
}
