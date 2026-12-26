/** Distances and the hit radius are in CSS pixels. Preserve the existing
 * left-first tie break for sorted traces and input order for XY tracks. */
export function nearestPoint<T extends { x: number; y: number }>(
  points: readonly T[], x: number, y: number, scaleX: number, scaleY: number,
  radius: number, monotonic: boolean,
  hit?: (dx: number, dy: number, radius: number) => boolean,
): {point: T; distance: number} | undefined {
  if (!points.length || radius < 0) return;
  let best: {point: T; distance: number} | undefined;
  const consider = (point: T) => {
    const dx = (point.x - x) * scaleX, dy = (point.y - y) * scaleY;
    const distance = Math.hypot(dx, dy);
    if (distance <= radius && (!best || distance < best.distance) && (!hit || hit(dx, dy, radius)))
      best = {point, distance};
  };
  if (!monotonic || scaleX === 0) {
    for (const point of points) consider(point);
    return best;
  }
  let low = 0, high = points.length;
  while (low < high) {
    const middle = low + ((high - low) >>> 1);
    if (points[middle].x < x) low = middle + 1;
    else high = middle;
  }
  for (const direction of [-1, 1]) {
    for (let i = direction < 0 ? low - 1 : low; i >= 0 && i < points.length; i += direction) {
      if (Math.abs((points[i].x - x) * scaleX) > radius) break;
      consider(points[i]);
    }
  }
  return best;
}
