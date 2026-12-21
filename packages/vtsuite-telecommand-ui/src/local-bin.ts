import { constants } from 'node:fs';
import { copyFile, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { inspectSourcePath, type CatalogService } from '../../vtsuite-library/src/catalog/catalog.js';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { suggestBinIdentity } from './bin-identity.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelecommandService } from '../../vtsuite-telecommand/src/service.js';

type BinService = Pick<TelecommandService, 'forModel'>;

function ownerOf(scope: NativeModelScope, location: string) {
  return scope.sources.filter(source => {
    const rel = path.relative(source.absolutePath, location);
    return !rel || (source.type === 'directory' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
  }).sort((a, b) => b.absolutePath.length - a.absolutePath.length)[0];
}

function commandId(source: NativeModelScope['sources'][number], file: string) {
  return resourceId(source.id, path.relative(source.absolutePath, file).split(path.sep).join('/'));
}

async function ensureOrdinaryFolder(directory: string) {
  for (let current = directory; ; current = path.dirname(current)) {
    const indexed = await stat(path.join(current, 'bin-settings.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (indexed || /^VTC-SW-[0-9a-f]{12}$/i.test(path.basename(current)))
      throw new RuntimeFailure('VTC_INDEX_INVALID', '此目录由主控索引管理，请选择普通指令子目录，或通过「导入指令库」导入完整目录。');
    if (current === path.dirname(current)) return;
  }
}

/** A picked file is still external until the operator chooses a destination or a reference. */
export async function inspectLocalBin(scope: NativeModelScope, input: unknown, signal: AbortSignal) {
  const selected = await inspectSourcePath(input, signal);
  if (selected.type !== 'file' || path.extname(selected.absolutePath).toLowerCase() !== '.bin')
    throw new RuntimeFailure('BIN_EXTENSION_REQUIRED', '请选择一个 .bin 文件。');
  const file = await realpath(selected.absolutePath);
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    const header = Buffer.alloc(8);
    await handle.read(header, 0, header.length, 0);
    const owner = ownerOf(scope, file);
    return { status: 'OK', path: file, filename: path.basename(file), size: info.size,
      modifiedMs: info.mtimeMs, container: header.equals(Buffer.from('VTCBIN01')),
      registered: owner?.resourceKind === 'command_library' };
  } finally { await handle.close(); }
}

export async function importLocalBin(scope: NativeModelScope, args: Record<string, unknown>,
  catalog: CatalogService, service: BinService, signal: AbortSignal) {
  const selected = await inspectLocalBin(scope, args.path, signal);
  if (selected.size !== args.size || selected.modifiedMs !== args.modifiedMs)
    throw new RuntimeFailure('RESOURCE_CHANGED', '所选 BIN 已变化，请重新选择。');
  const modelId = scope.modelId;
  let file = selected.path;
  let copied = false;
  if (args.mode === 'copy') {
    if (selected.container) throw new RuntimeFailure('BIN_CONTAINER', '请先登记容器，再核对拆分导入计划。');
    const destination = await inspectSourcePath(args.destinationDirectory, signal);
    if (destination.type !== 'directory') throw new RuntimeFailure('INVALID_ARGUMENT', '请选择目标文件夹。');
    const directory = await realpath(destination.absolutePath);
    const name = String(args.filename ?? '').trim();
    if (!/^[^<>:"/\\|?*\x00-\x1f]+\.bin$/i.test(name))
      throw new RuntimeFailure('INVALID_ARGUMENT', '请填写不含目录的 .bin 文件名。');
    const target = path.join(directory, name);
    if (path.relative(file, target)) {
      await ensureOrdinaryFolder(directory);
      signal.throwIfAborted();
      try { await copyFile(file, target, constants.COPYFILE_EXCL); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new RuntimeFailure('FILE_EXISTS', '目标文件已存在，请修改文件名或选择其他目录。');
        throw error;
      }
      copied = true;
    }
    file = target;
  } else if (args.mode !== 'reference') throw new RuntimeFailure('INVALID_ARGUMENT', '请选择复制导入或原地登记。');

  // A destination outside a library registers only this file, never its siblings.
  try {
    const owner = ownerOf(scope, file);
    const id = owner?.resourceKind === 'command_library' ? commandId(owner, file)
      : resourceId((await catalog.register({ modelId, path: file, resourceKind: 'command_library', category: '指令' }, signal)).id, '');
    if (selected.container) return { status: 'OK', container: true, resourceId: id, path: file };
    const opened = await service.forModel('tc.bin.workset.openFile', { modelId, resourceId: id, assignImportCode: true,
      suggestedCode: suggestBinIdentity(path.basename(file))?.commandCode ?? '' }, signal);
    if (opened.status !== 'OK') throw new Error(String(opened.message ?? opened.status));
    return { status: 'OK', resourceId: id, path: file, copied, size: selected.size, commandCode: opened.commandCode };
  } catch (error) {
    if (!copied) throw error;
    throw new RuntimeFailure('BIN_OPEN_FAILED', `已复制到 ${file}，加载失败，请在该位置刷新或原地登记。\n${(error as Error).message}`);
  }
}
