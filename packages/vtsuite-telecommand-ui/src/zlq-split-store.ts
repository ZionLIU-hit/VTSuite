import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { z } from 'zod';
import { decodeResourceId, resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { prepareBinDirectory } from './bin-directory.js';
import { asHex, fileChunkBytes, planSplit, splitPage } from './zlq-split.js';
import { maxSplitBatch } from './zlq-split-transfer.js';

const input = z.strictObject({
  modelId: z.string().min(1),
  source: z.string().min(1).max(255).regex(/^[^\\/:*?"<>|\x00-\x1F]+$/),
  destination: z.int().min(0).max(0xffff),
  output: z.strictObject({ parentId: z.string().min(1).optional(), folderId: z.string().min(1).optional() }).optional(),
  address: z.int().min(0).max(0xffffffff),
  first: z.int().min(1).max(Math.ceil(0x100000000 / fileChunkBytes)),
  data: z.string().min(2).max(maxSplitBatch * fileChunkBytes * 2).regex(/^[0-9a-f]+$/i),
});

// A folder export keeps VTC's numbered names. Revalidate the registered
// directory on every batch, including any intermediate subdirectories.
async function registeredFolder(scope: NativeModelScope, id: string, signal: AbortSignal) {
  const [sourceId, relativePath] = decodeResourceId(id);
  const source = scope.sources.find(s => s.id === sourceId && s.modelId === scope.modelId &&
    s.type === 'directory' && s.resourceKind === 'command_library');
  if (!source) throw new RuntimeFailure('RESOURCE_NOT_REGISTERED', '请选择当前型号已登记的指令目录或其中的子目录。');
  let current = await sourceRoot(source, signal);
  for (const part of relativePath.split('/').filter(Boolean)) {
    if (/[. ]$/.test(part)) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '输出目录名称无效。');
    const next = path.join(current, part);
    const actual = await sourceRoot({ type: 'directory', absolutePath: next }, signal);
    if (path.relative(next, actual)) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '输出目录不能重定向。');
    current = actual;
  }
  return { sourceId, relativePath, path: current };
}

async function outputDirectory(scope: NativeModelScope, output: z.infer<typeof input>['output'], stem: string, signal: AbortSignal) {
  if (output?.folderId) {
    const folder = await registeredFolder(scope, output.folderId, signal);
    const name = path.basename(folder.relativePath);
    if (!name.startsWith(stem + '-拆包') || !/^-拆包(?:-\d+)?$/.test(name.slice(stem.length)))
      throw new RuntimeFailure('INVALID_ARGUMENT', '切包输出目录与源文件不匹配。');
    return folder;
  }
  const day = new Intl.DateTimeFormat('sv-SE').format(new Date());
  const parent = output?.parentId ? await registeredFolder(scope, output.parentId, signal)
    : await prepareBinDirectory(scope, path.join(scope.rootPath!, '指令', '独立指令', day), signal);
  if (!output) return parent;
  for (let suffix = 1; suffix <= 9999; suffix++) {
    signal.throwIfAborted();
    const name = stem + '-拆包' + (suffix === 1 ? '' : '-' + suffix);
    const directory = path.join(parent.path, name);
    try { await mkdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error; }
    return { sourceId: parent.sourceId, relativePath: path.posix.join(parent.relativePath, name), path: directory };
  }
  throw new RuntimeFailure('RESOURCE_CHANGED', '重名目录过多，请更换输出目录。');
}

// Only raw source bytes cross the UI boundary. The host reconstructs the packets,
// derives all paths inside the registered model directory and never overwrites a BIN.
export async function storeSplitRange(scope: NativeModelScope, args: Record<string, unknown>, signal: AbortSignal) {
  signal.throwIfAborted();
  const result = input.safeParse(args);
  if (!result.success || result.data.data.length % 2 !== 0)
    throw new RuntimeFailure('INVALID_ARGUMENT', '切包数据、包号或文件名无效。');
  const { modelId, source, destination, address, first, data } = result.data;
  if (!scope.rootPath || scope.modelId !== modelId || scope.actor.kind !== 'ui')
    throw new RuntimeFailure('MODEL_SCOPE_DENIED', '请从当前型号的文件切包页保存。');
  const offset = (first - 1) * fileChunkBytes;
  const bytes = Uint8Array.from(Buffer.from(data, 'hex'));
  const plan = planSplit(new Blob([bytes]), asHex(destination, 4), asHex(address + offset));
  const packets = await splitPage(plan, 1, plan.count);
  const { output } = result.data;
  // Keep the historical filename normalization so re-splitting preserves resource paths.
  const stem = Array.from(path.parse(source).name.replaceAll('DYN', 'dyn').replace(/[^\p{L}\p{N}_-]/gu, '_')).slice(0, 28).join('') || '文件';
  const directory = await outputDirectory(scope, output, stem, signal);
  const ids: string[] = [], hashes: string[] = [];
  for (const packet of packets) {
    signal.throwIfAborted();
    const sequence = String(first + packet.number - 1).padStart(4, '0');
    const digest = createHash('sha256').update(packet.bytes).digest('hex');
    const name = output ? sequence + '.bin' : '切包-' + stem + '-' + sequence + '-' + digest.slice(0, 12) + '.bin';
    const file = path.join(directory.path, name);
    const handle = await open(file, 'wx').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      return undefined;
    });
    if (handle) {
      try { await handle.writeFile(packet.bytes); }
      finally { await handle.close(); }
    } else {
      if (output) throw new RuntimeFailure('RESOURCE_CHANGED', '输出文件已存在，未覆盖 ' + name);
      // Re-adding a range reuses only byte-identical, regular files.
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size !== packet.bytes.length || !(await readFile(file)).equals(packet.bytes))
        throw new RuntimeFailure('RESOURCE_CHANGED', '已有同名 BIN 内容不同，未覆盖。请核对文件 ' + name);
    }
    hashes.push(digest);
    ids.push(resourceId(directory.sourceId, directory.relativePath + '/' + name));
  }
  return { status: 'OK', resourceIds: ids, hashes,
    ...(output && { folderId: resourceId(directory.sourceId, directory.relativePath), directory: directory.path }) };
}
