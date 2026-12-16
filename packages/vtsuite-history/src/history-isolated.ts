import type { HistoricalPlotPoint } from './history-plot.js';

/** A VTM segment containing just one observation has a marker and no connecting stroke. */
export interface IsolatedHistoryPoints {
  count: number;
  originNs: bigint;
  timeOffsetsNs: Float64Array;
  raw: Float64Array;
  engineering: Float64Array;
  pointAt(index: number): HistoricalPlotPoint;
}

export function nearestIsolatedIndex(points: IsolatedHistoryPoints, timeNs: bigint): number {
  const offsets = points.timeOffsetsNs;
  const target = Number(timeNs - points.originNs);
  let low = 0, high = offsets.length;
  while (low < high) {
    const mid = low + ((high - low) >> 1);
    if (offsets[mid]! < target) low = mid + 1;
    else high = mid;
  }
  if (low === 0) return 0;
  if (low === offsets.length) return low - 1;
  return target - offsets[low - 1]! <= offsets[low]! - target ? low - 1 : low;
}

export function isolatedHistoryImage(layers: Array<{ samples: IsolatedHistoryPoints; color: string; mode?: 'raw' | 'engineering' }>,
  fromNs: bigint, toNs: bigint, yBounds: readonly number[], width: number, height: number,
  mode: 'raw' | 'engineering' | 'decoded'): string {
  if (!layers.length || toNs <= fromNs || width < 1 || height < 1 || typeof document === 'undefined') return '';
  const scale = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const context = canvas.getContext('2d');
  if (!context) return '';
  const frame = context.createImageData(w, h);
  const pixels = new Uint32Array(frame.data.buffer);
  const dx = (w - 1) / Number(toNs - fromNs), dy = (h - 1) / (yBounds[1]! - yBounds[0]! || 1);
  const radius = Math.max(0, Math.round(scale * .8));
  for (const { samples, color, mode: layerMode } of layers) {
    context.fillStyle = color;
    const rgb = parseInt(String(context.fillStyle).slice(1), 16);
    const rgba = (0xff000000 | ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >>> 16)) >>> 0;
    const origin = Number(samples.originNs - fromNs);
    const values = (layerMode ?? mode) === 'raw' ? samples.raw : samples.engineering;
    for (let i = 0; i < samples.count; ++i) {
      const value = values[i]!;
      if (!Number.isFinite(value)) continue;
      const x = Math.round((origin + samples.timeOffsetsNs[i]!) * dx);
      const y = h - 1 - Math.round((value - yBounds[0]!) * dy);
      if (x < 0 || x >= w || y < 0 || y >= h) continue;
      for (let d = -radius; d <= radius; ++d) {
        if (x+d >= 0 && x+d < w) pixels[y*w+x+d]=rgba;
        if (y+d >= 0 && y+d < h) pixels[(y+d)*w+x]=rgba;
      }
    }
  }
  context.putImageData(frame, 0, 0);
  return canvas.toDataURL('image/png');
}
