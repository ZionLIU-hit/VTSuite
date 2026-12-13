import { captureHistoryPlotCanvas, historyCanvasBlob } from './history-plot.js';

type Context = CanvasRenderingContext2D;

function paintLabel(ctx: Context, node: HTMLElement, centered = false) {
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const style = getComputedStyle(node);
  if (node.classList.contains('vh-callout-swatch')) {
    ctx.fillStyle = style.backgroundColor;
    ctx.fillRect(box.left, box.top, box.width, box.height);
    return;
  }
  ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  ctx.fillStyle = style.color;
  ctx.textBaseline = 'middle';
  ctx.textAlign = centered ? 'center' : 'left';
  ctx.fillText(node.textContent ?? '', box.left + (centered ? box.width / 2 : 0), box.top + box.height / 2, box.width);
}

// Reference readouts are inside the chart SVG. Point cards and their leaders live above it.
function paintAnnotations(ctx: Context, panel: HTMLElement) {
  const title = panel.querySelector<HTMLElement>('.vh-figure-title');
  if (title) paintLabel(ctx, title, true);
  for (const leader of panel.querySelectorAll<SVGSVGElement>('.vh-callout-leader')) {
    const line = leader.querySelector('line'), dot = leader.querySelector('circle');
    if (!line || !dot) continue;
    const box = leader.getBoundingClientRect();
    ctx.strokeStyle = getComputedStyle(line).stroke;
    ctx.lineWidth = parseFloat(getComputedStyle(line).strokeWidth) || 1.25;
    ctx.beginPath();
    ctx.moveTo(box.left + line.x1.baseVal.value, box.top + line.y1.baseVal.value);
    ctx.lineTo(box.left + line.x2.baseVal.value, box.top + line.y2.baseVal.value);
    ctx.stroke();
    ctx.fillStyle = getComputedStyle(dot).fill;
    ctx.strokeStyle = getComputedStyle(dot).stroke;
    ctx.beginPath();
    ctx.arc(box.left + dot.cx.baseVal.value, box.top + dot.cy.baseVal.value, dot.r.baseVal.value, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  for (const card of panel.querySelectorAll<HTMLElement>('.vh-plot-callout, .vh-change-badge')) {
    const { left, top, width, height } = card.getBoundingClientRect();
    const style = getComputedStyle(card);
    ctx.fillStyle = style.backgroundColor;
    ctx.strokeStyle = style.borderTopColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(left, top, width, height, parseFloat(style.borderTopLeftRadius) || 0);
    ctx.fill();
    ctx.stroke();
    for (const label of card.querySelectorAll<HTMLElement>('span, small, strong, .vh-callout-time'))
      paintLabel(ctx, label);
  }
}

/** Compose one PNG in the grid's actual layout, including panel titles and empty slots. */
export async function captureHistoryFigurePng(grid: HTMLElement) {
  const bounds = grid.getBoundingClientRect();
  const width = Math.max(bounds.width, grid.scrollWidth);
  const height = Math.max(bounds.height, grid.scrollHeight);
  if (!bounds.width || !bounds.height || !grid.querySelector('svg.vh-plot-svg'))
    throw new Error('当前图窗尚未完成绘制，无法复制。');
  const canvas = document.createElement('canvas');
  const scale = 2;
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('当前浏览器无法复制历史图。');
  ctx.scale(scale, scale);
  ctx.translate(grid.scrollLeft - bounds.left, grid.scrollTop - bounds.top);
  // Snapshot labels synchronously, before SVG decoding can outlive a pointer move.
  const panels = Array.from(grid.querySelectorAll<HTMLElement>('.vh-figure-panel'), panel => {
    const box = panel.getBoundingClientRect();
    const svg = panel.querySelector<SVGSVGElement>('svg.vh-plot-svg');
    const chartBox = svg?.getBoundingClientRect();
    const style = getComputedStyle(panel);
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.left, box.top, box.width, box.height);
    ctx.clip();
    paintAnnotations(ctx, panel);
    ctx.strokeStyle = style.borderTopColor;
    ctx.strokeRect(box.left + .5, box.top + .5, box.width - 1, box.height - 1);
    ctx.restore();
    return { box, chartBox, background: style.backgroundColor,
      chart: svg && chartBox?.width && chartBox.height ? captureHistoryPlotCanvas(svg, scale) : undefined };
  });
  ctx.globalCompositeOperation = 'destination-over';
  await Promise.all(panels.map(async ({ box, chartBox, background, chart }) => {
    const image = await chart;
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.left, box.top, box.width, box.height);
    ctx.clip();
    if (image && chartBox) ctx.drawImage(image, chartBox.left, chartBox.top, chartBox.width, chartBox.height);
    ctx.fillStyle = background;
    ctx.fillRect(box.left, box.top, box.width, box.height);
    ctx.restore();
  }));
  ctx.resetTransform();
  ctx.fillStyle = getComputedStyle(grid).getPropertyValue('--vh-bg').trim() || '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return historyCanvasBlob(canvas);
}

export function copyHistoryFigure(grid: HTMLElement) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined')
    throw new Error('当前环境无法写入图片剪贴板。');
  // Submit under the original key or mouse gesture, even for large multi-panel images.
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': captureHistoryFigurePng(grid) })]);
}

export function isFigureCopyShortcut(event: KeyboardEvent, grid: HTMLElement) {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'c') return false;
  const target = event.target as HTMLElement | null;
  if (!target?.closest || target.isContentEditable || target.closest(
    'input, textarea, select, [role="textbox"], [role="grid"], table, .vh-table-wrap, [role="menu"]')) return false;
  if (grid.ownerDocument.getSelection()?.toString()) return false;
  const figure = grid.closest('.vh-figures');
  return grid.contains(target) || figure?.querySelector('.vh-figure-toolbar')?.contains(target) ||
    !!figure && target.closest('[role="tab"][aria-selected="true"]')?.getAttribute('data-history-tab-id')
      === figure.getAttribute('data-history-tab-id');
}
