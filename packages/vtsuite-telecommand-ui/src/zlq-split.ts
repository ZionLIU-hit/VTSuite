import { zipSync } from 'fflate';

// VTC ZLQ service.py split_file at 4285cc12. This format is a sequence
// of self-contained source packets, independent of any transport framing.
export const fileChunkBytes = 228;
export const maxZipEntries = 65535; // classic ZIP, no ZIP64
export interface SplitPlan {
  readonly source: Blob;
  readonly destination: number;
  readonly address: number;
  readonly count: number;
}
export interface SplitPacket {
  number: number;
  name: string;
  address: number;
  length: number;
  bytes: Uint8Array<ArrayBuffer>;
  checksum: string;
}

export const asHex = (value: number, width = 8) => value.toString(16).toUpperCase().padStart(width, '0');

function hexField(text: string, width: number, label: string): number {
  const value = text.trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]+$/i.test(value) || value.length > width) {
    throw new Error(`${label}应为 1～${width} 位十六进制数。`);
  }
  return Number.parseInt(value, 16);
}

export function planSplit(source: Blob, destinationText: string, addressText: string): SplitPlan {
  if (!source.size) throw new Error('待拆分文件为空。');
  const destination = hexField(destinationText, 4, '目的地址');
  const address = hexField(addressText, 8, '起始地址');
  if (address + source.size > 0x100000000) throw new Error('文件数据超出 32 位地址范围。');
  return { source, destination, address, count: Math.ceil(source.size / fileChunkBytes) };
}

function bounds(plan: SplitPlan, first: number, last: number) {
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || first > last || last > plan.count) {
    throw new Error(`请选择 1～${plan.count} 内的包号，起始包号不能大于结束包号。`);
  }
  return [(first - 1) * fileChunkBytes, Math.min(plan.source.size, last * fileChunkBytes)] as const;
}

function encodePacket(plan: SplitPlan, number: number, chunk: Uint8Array): SplitPacket {
  const address = plan.address + (number - 1) * fileChunkBytes;
  const bytes = new Uint8Array(256);
  const view = new DataView(bytes.buffer);
  bytes.set([0x1b, 0x18, 0xc0, 0, 0, 0xf9, 0x30, 0x84, 4]);
  view.setUint16(14, plan.destination);
  bytes[16] = 1;
  view.setUint32(17, address);
  view.setUint32(21, chunk.length);
  bytes.set(chunk, 25);
  bytes.fill(0xaa, 25 + chunk.length, 254);
  let c0 = 0, c1 = 0;
  for (let i = 0; i < 254; ++i) {
    c0 = (c0 + bytes[i]) % 255;
    c1 = (c1 + c0) % 255;
  }
  bytes[254] = 255 - (c0 + c1) % 255;
  bytes[255] = c1 || 255;
  return {
    number, name: String(number).padStart(4, '0') + '.bin', address,
    length: chunk.length, bytes, checksum: asHex(view.getUint16(254), 4),
  };
}

// Read the requested range only. Page navigation and checksum previews
// never allocate the entire packet collection.
async function read(source: Blob, start: number, end: number) {
  const bytes = new Uint8Array(await source.slice(start, end).arrayBuffer());
  if (bytes.byteLength !== end - start) throw new Error('源文件读取不完整，请重新选择文件。');
  return bytes;
}

export async function splitPage(plan: SplitPlan, first: number, last: number) {
  const [start, end] = bounds(plan, first, last);
  const data = await read(plan.source, start, end);
  return Array.from({ length: last - first + 1 }, (_, index) =>
    encodePacket(plan, first + index, data.subarray(index * fileChunkBytes, (index + 1) * fileChunkBytes)));
}

export async function splitRangeStats(plan: SplitPlan, first: number, last: number, signal?: AbortSignal) {
  const [start, end] = bounds(plan, first, last);
  let checksum = 0;
  const block = 1024 * 1024;
  for (let offset = start; offset < end; offset += block) {
    signal?.throwIfAborted();
    const data = await read(plan.source, offset, Math.min(end, offset + block));
    for (const byte of data) checksum = (checksum + byte) >>> 0;
  }
  return { length: end - start, checksum: asHex(checksum) };
}

export async function buildSplitZip(plan: SplitPlan, first: number, last: number, signal?: AbortSignal) {
  bounds(plan, first, last);
  if (last - first + 1 > maxZipEntries) throw new Error('单个 ZIP 最多包含 65,535 个 BIN，请分段导出。');
  const files: Record<string, Uint8Array> = {};
  for (let index = first; index <= last; index += 512) {
    signal?.throwIfAborted();
    for (const packet of await splitPage(plan, index, Math.min(index + 511, last))) {
      files[packet.name] = packet.bytes;
    }
  }
  signal?.throwIfAborted();
  return zipSync(files, { level: 0 });
}
