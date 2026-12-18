export type DynamicsSceneKind = 'dynamics' | 'obd';

// Sunwise SzHelper / ZlqCodec::mainControlDatagrams use 1024-byte frames.
// The OBD scene uses PackageDataSendKZ once, with the OBD file prefix
// already removed by its workbook encoder. Neither route adds the TC wrapper.
const header = 26, trailer = 4;
export const dynamicsChunkBytes = 1024 - header - trailer;
export const maxObdPayloadBytes = 65507 - header - trailer;

/** Pure offline encoding. The result consists of complete, independent datagrams. */
export function dynamicsFrames(payload: Uint8Array, kind: DynamicsSceneKind = 'dynamics'): Uint8Array<ArrayBuffer>[] {
  if (kind !== 'dynamics' && kind !== 'obd') throw Error('未知动力学场景类型。');
  if (kind === 'obd' && payload.length > maxObdPayloadBytes)
    throw Error('模拟源场景超过单个报文的长度上限，无法按主控格式封装。');
  if (!payload.length) return [];
  const width = kind === 'dynamics' ? dynamicsChunkBytes : payload.length;
  const count = Math.ceil(payload.length / width);
  const frames: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < count; i++) {
    const chunk = payload.subarray(i * width, (i + 1) * width);
    const frame = new Uint8Array(header + chunk.length + trailer);
    const view = new DataView(frame.buffer);
    view.setUint32(0, 0xeb90eb90);
    view.setUint32(4, frame.length - 8, true);
    frame[8] = 0xaa;
    view.setUint32(10, count, true);
    view.setUint32(14, i + 1, true);
    frame[20] = 0xdd;
    frame[22] = kind === 'dynamics' ? 21 : 37;
    frame.set(chunk, header);
    let sum = 0;
    for (let j = 0; j < frame.length - trailer; j++) sum += frame[j];
    view.setUint32(frame.length - trailer, sum, true);
    frames.push(frame);
  }
  return frames;
}
