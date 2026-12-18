import type { TelecommandController } from './controller.js';
import { asHex, fileChunkBytes, type SplitPlan } from './zlq-split.js';

// Keep each JSON request below 512 KiB. One ordered queue update follows all batches.
export const maxSplitBatch = 1024;
type Queue = Pick<TelecommandController, 'request' | 'getSnapshot' | 'enqueueBins'>;

export async function transferSplitRange(controller: Queue, modelId: string, source: string, plan: SplitPlan,
  first: number, last: number, signal: AbortSignal, onProgress?: (saved: number) => void,
  output?: { parentId?: string }) {
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > plan.count)
    throw new Error('请选择有效切包范围。');
  const check = () => {
    signal.throwIfAborted();
    if (controller.getSnapshot().modelId !== modelId) throw new Error('当前型号已切换，未加入待发区。');
  };
  const ids: string[] = [], hashes: string[] = [];
  let folderId: string | undefined, directory = '', firstId = '';
  for (let n = first; n <= last; n += maxSplitBatch) {
    check();
    const end = Math.min(n + maxSplitBatch - 1, last);
    const from = (n - 1) * fileChunkBytes;
    const to = Math.min(end * fileChunkBytes, plan.source.size);
    const bytes = new Uint8Array(await plan.source.slice(from, to).arrayBuffer());
    check();
    if (bytes.length !== to - from) throw new Error('源文件读取不完整，请重新选择文件。');
    const result = await controller.request('split_store', {
      source, first: n, address: plan.address, destination: plan.destination,
      ...(output && { output: folderId ? { folderId } : output }),
      data: Array.from(bytes, byte => asHex(byte, 2)).join(''),
    }, modelId, signal);
    check();
    if (result.status !== 'OK' || !Array.isArray(result.resourceIds) || result.resourceIds.length !== end - n + 1 ||
        !Array.isArray(result.hashes) || result.hashes.length !== result.resourceIds.length ||
        result.hashes.some((hash: unknown) => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) ||
        result.resourceIds.some((id: unknown) => typeof id !== 'string' || !id)) {
      throw new Error('切包保存回执不完整，未加入待发区。');
    }
    if (output) {
      if (typeof result.folderId !== 'string' || !result.folderId || typeof result.directory !== 'string' ||
          !result.directory || (folderId && folderId !== result.folderId)) throw new Error('切包输出目录回执无效。');
      folderId = result.folderId;
      directory = result.directory;
      firstId ||= result.resourceIds[0];
    } else {
      ids.push(...result.resourceIds);
      hashes.push(...result.hashes);
    }
    onProgress?.(end - first + 1);
  }
  check();
  if (output) return { firstId, directory, count: last - first + 1 };
  if (!await controller.enqueueBins(ids, modelId, hashes)) throw new Error('切包已保存，未加入待发区。请在发送管理中核对。');
  return undefined;
}
