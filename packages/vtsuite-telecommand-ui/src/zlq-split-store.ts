import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, open, readFile } from 'node:fs/promises';
import { z } from 'zod';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { prepareBinDirectory } from './bin-directory.js';
import { asHex, fileChunkBytes, planSplit, splitPage } from './zlq-split.js';
import { maxSplitBatch } from './zlq-split-transfer.js';

const input = z.strictObject({
  modelId: z.string().min(1),
  source: z.string().min(1).max(255).regex(/^[^\\/:*?"<>|\x00-\x1F]+$/),
  destination: z.int().min(0).max(0xffff),
  address: z.int().min(0).max(0xffffffff),
  first: z.int().min(1).max(Math.ceil(0x100000000 / fileChunkBytes)),
  data: z.string().min(2).max(maxSplitBatch * fileChunkBytes * 2).regex(/^[0-9a-f]+$/i),
});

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
  const day = new Intl.DateTimeFormat('sv-SE').format(new Date());
  const directory = await prepareBinDirectory(scope, path.join(scope.rootPath, '指令', '独立指令', day), signal);
  // The native default uses the literal token DYN to infer a dynamics BIN.
  const stem = Array.from(path.parse(source).name.replaceAll('DYN', 'dyn').replace(/[^\p{L}\p{N}_-]/gu, '_')).slice(0, 28).join('') || '文件';
  const ids: string[] = [], hashes: string[] = [];
  for (const packet of packets) {
    signal.throwIfAborted();
    const sequence = String(first + packet.number - 1).padStart(4, '0');
    const digest = createHash('sha256').update(packet.bytes).digest('hex');
    const name = '切包-' + stem + '-' + sequence + '-' + digest.slice(0, 12) + '.bin';
    const file = path.join(directory.path, name);
    const handle = await open(file, 'wx').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      return undefined;
    });
    if (handle) {
      try { await handle.writeFile(packet.bytes); }
      finally { await handle.close(); }
    } else {
      // Re-adding a range reuses only byte-identical, regular files.
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size !== packet.bytes.length || !(await readFile(file)).equals(packet.bytes))
        throw new RuntimeFailure('RESOURCE_CHANGED', '已有同名 BIN 内容不同，未覆盖。请核对文件 ' + name);
    }
    hashes.push(digest);
    ids.push(resourceId(directory.sourceId, directory.relativePath + '/' + name));
  }
  return { status: 'OK', resourceIds: ids, hashes };
}
