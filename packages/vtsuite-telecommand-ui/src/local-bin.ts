import { constants } from 'node:fs';
import { copyFile, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { inspectSourcePath, type CatalogService } from '../../vtsuite-library/src/catalog/catalog.js';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelecommandService } from '../../vtsuite-telecommand/src/service.js';
import { listBinFolders } from './bin-directory.js';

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

async function ensureOrdinaryFolder(root: string, directory: string) {
  const parts = path.relative(root, directory).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of ['', ...parts]) {
    current = path.join(current, part);
    const indexed = await stat(path.join(current, 'bin-settings.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (indexed || /^VTC-SW-[0-9a-f]{12}$/i.test(path.basename(current)))
      throw new RuntimeFailure('VTC_INDEX_INVALID', '此目录由主控索引管理，请选择普通指令子目录，或通过「导入指令库」导入完整目录。');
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
  const source = ownerOf(scope, file);
  let id: string;
  let copied = false;
  if (args.mode === 'copy') {
    if (selected.container) throw new RuntimeFailure('BIN_CONTAINER', '请先登记容器，再核对拆分导入计划。');
    const folder = String(args.folder ?? '');
    const destination = await listBinFolders(scope, String(args.sourceId ?? ''), folder, signal);
    const name = String(args.filename ?? '').trim();
    if (!/^[^<>:"/\\|?*\x00-\x1f]+\.bin$/i.test(name))
      throw new RuntimeFailure('INVALID_ARGUMENT', '请填写不含目录的 .bin 文件名。');
    const target = path.join(destination.path, name);
    const owner = ownerOf(scope, target);
    if (!owner || owner.resourceKind !== 'command_library')
      throw new RuntimeFailure('RESOURCE_KIND_MISMATCH', '请选择当前型号的指令库目录。');
    if (path.relative(file, target)) {
      if (owner.type !== 'directory') throw new RuntimeFailure('FILE_EXISTS', '此名称已有文件登记，请换一个文件名。');
      const targetRoot = scope.sources.find(item => item.id === args.sourceId)!;
      await ensureOrdinaryFolder(targetRoot.absolutePath, destination.path);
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
    id = commandId(owner, file);
  } else if (args.mode === 'reference') {
    if (source?.resourceKind === 'command_library') id = commandId(source, file);
    else {
      const registered = await catalog.register({ modelId, path: file, resourceKind: 'command_library', category: '指令' }, signal);
      id = resourceId(registered.id, '');
    }
  } else throw new RuntimeFailure('INVALID_ARGUMENT', '请选择复制导入或原地登记。');

  if (selected.container) return { status: 'OK', container: true, resourceId: id, path: file };
  // A failed workset open must not replace or delete either file. The user can
  // retry the opening step from the destination even after a lost RPC reply.
  try {
    const opened = await service.forModel('tc.bin.workset.openFile', { modelId, resourceId: id }, signal);
    if (opened.status !== 'OK') throw new Error(String(opened.message ?? opened.status));
  } catch (error) {
    if (!copied) throw error;
    throw new RuntimeFailure('BIN_OPEN_FAILED', `已复制到 ${file}，加载失败，请在该位置刷新或原地登记。\n${(error as Error).message}`);
  }
  return { status: 'OK', resourceId: id, path: file, copied, size: selected.size };
}
