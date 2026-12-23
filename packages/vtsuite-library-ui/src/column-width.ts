// One divider transfers pixels only between the two visible columns it separates.
// Never snap an already narrow column to a minimum just because dragging began.
export function widthTransfer(left: number, right: number, delta: number, leftMin: number, rightMin: number,
  leftMax = Infinity, rightMax = Infinity): number {
  if (![left, right, delta, leftMin, rightMin].every(Number.isFinite) || left <= 0 || right <= 0) return 0;
  const shrink = Math.max(0, Math.min(left - leftMin, rightMax - right));
  const grow = Math.max(0, Math.min(right - rightMin, leftMax - left));
  return Math.min(grow, Math.max(-shrink, Math.round(delta))) || 0;
}
