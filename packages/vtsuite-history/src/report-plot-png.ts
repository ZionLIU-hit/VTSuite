import type { ReportRun, ReportItem } from '../../vtsuite-core/src/report/report-types.js';
import type { HistoricalPlotPoint } from './history-plot.js';
import type { readReportPlot } from './report-plot.js';

type Data = Awaited<ReturnType<typeof readReportPlot>>;
type Series = Data['series'][number];
type Point = {time: bigint; value: number; cut: boolean; range?: [number, number]};
const colors = ['#1267b4', '#008477', '#7048aa', '#b05a24', '#bb2862', '#4b7919', '#83583d', '#216b88'];
const ink = '#162f48', muted = '#465d75', threshold = '#aa5812', violation = '#b52234';
const numeric = (value?: string | number) => value == null || value === '' ? NaN : Number(value);
const label = (value: number) => Number(value.toPrecision(8)).toString();

function ticksFor(low: number, high: number, preferred: number) {
  if (low === high) return [low];
  const target = (high - low) / preferred;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const spacing = [1, 2, 2.5, 5, 10].map(n => n * magnitude).find(n => n >= target);
  if (!spacing || !Number.isFinite(spacing)) return [low, high];
  const start = Math.ceil(low / spacing);
  const ticks: number[] = [];
  for (let i = 0; i <= preferred; i++) {
    const tick = (start + i) * spacing;
    if (tick > high) break;
    ticks.push(tick);
  }
  return ticks;
}

// For integer flight phases prefer actual recorded codes, skipping crowded labels.
export function phaseTicks(points: Point[], low: number, high: number, height: number) {
  if (!Number.isInteger(low) || !Number.isInteger(high) || points.some(p => !Number.isInteger(p.value)))
    return ticksFor(low, high, 4);
  const ticks = [low];
  if (low === high) return ticks;
  const minGap = (high - low) / Math.min(5, Math.max(1, Math.floor(height / 22)));
  for (const value of [...new Set(points.map(p => p.value))].sort((a,b) => a-b)) {
    if (value - ticks[ticks.length - 1] >= minGap && high - value >= minGap) ticks.push(value);
  }
  return [...ticks, high];
}

export function reportDate(ns: bigint) {
  // Match the Word report and preview even on a workstation configured for UTC.
  const d = new Date(Number(ns / 1_000_000n) + 8 * 3600_000);
  const pad = (v: number, width = 2) => String(v).padStart(width, '0');
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' +
    pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + '.' + pad(d.getUTCMilliseconds(), 3);
}

/** Render using the same breaks, state transitions and compact isolated data as the history viewer. */
export function reportSamples(series: Series, {from, to, start, end}: Data['window'], warnings: Set<string>) {
  const points: Point[] = [], states = new Map<number, string>();
  let low = Infinity, high = -Infinity, inside = false;
  const add = (time: bigint, value: number, cut: boolean, range?: [number, number]) => {
    if (time < from || time >= to || !Number.isFinite(value)) return;
    if (time >= start && time <= end) inside = true;
    low = Math.min(low, value, range?.[0] ?? value);
    high = Math.max(high, value, range?.[1] ?? value);
    points.push({time, value, cut, range});
  };
  const isolated = series.isolatedSamples;
  if (isolated) {
    // Isolated points have no connecting line. Keep the vertical envelope for each output pixel.
    const buckets = new Map<number, [number, number]>();
    const readings = series.rawOnly ? isolated.raw : isolated.engineering;
    for (let i = 0; i < isolated.count; i++) {
      const value = readings[i];
      if (!Number.isFinite(value)) continue;
      const offset = Number(isolated.originNs - from) + isolated.timeOffsetsNs[i];
      const column = Math.floor(offset * 1600 / Number(to - from));
      const pair = buckets.get(column);
      if (!pair) buckets.set(column, [i, i]);
      else if (value < readings[pair[0]]) pair[0] = i;
      else if (value > readings[pair[1]]) pair[1] = i;
    }
    for (const pair of buckets.values()) for (const i of new Set(pair)) {
      const point = isolated.pointAt(i);
      if (point.quality === 'VALID') add(BigInt(point.receiveNs), readings[i], true);
    }
  } else {
    let previous: HistoricalPlotPoint | undefined;
    for (const p of series.points as HistoricalPlotPoint[]) {
      const value = series.rawOnly || series.isState && Number.isFinite(numeric(p.raw)) ? numeric(p.raw) : numeric(p.engineering);
      if ((p.quality && p.quality !== 'VALID') || !Number.isFinite(value)) {
        previous = undefined;
        warnings.add('无效样本已断开');
        continue;
      }
      const time = BigInt(p.receiveNs);
      const cut = !previous || p.breakBefore === true || p.source !== previous.source || p.channel !== previous.channel ||
        p.timeSegment !== previous.timeSegment || time < BigInt(previous.receiveNs) || !!previous.denseStateActivity;
      if (series.isState && p.display) states.set(value, p.display);
      let range: Point['range'];
      if (p.denseStateActivity) {
        const min = numeric(p.stateActivityMinimum), max = numeric(p.stateActivityMaximum);
        if (Number.isFinite(min) && Number.isFinite(max)) range = [min, max];
        warnings.add('密集状态变化以范围标示');
      }
      add(time, value, cut || !!p.denseStateActivity, range);
      previous = p;
    }
  }
  if (!points.length) warnings.add(series.name + ' 无有效样本');
  else if (!inside) warnings.add(series.name + ' 仅在指定区间外有样本');
  return {points, low, high, states};
}

// Freeze the grouping before drawing. States have independent label maps and
// raw codes are not engineering units, so neither shares a numeric scale.
export function reportAxes(data:Data, item:ReportItem) {
  const axes = new Map<string, Array<ReturnType<typeof reportSamples> & {series:Series; color:string}>>();
  data.series.forEach((s, index) => {
    const samples = reportSamples(s, data.window, data.warnings);
    // A small residual must remain legible beside large, same-unit inputs.
    const key = item.plotOnly ? (item.options?.plotLayout === 'overlay' ? 'overlay' : 'single:' + index)
      : item.directVariables && !s.isState && !s.rawOnly
      ? (s.computed ? 'result:' : 'input:') + (s.unit ?? '').trim() : 'single:' + index;
    const rows = axes.get(key) ?? [];
    rows.push({series:s, ...samples, color:colors[index % colors.length]});
    axes.set(key, rows);
  });
  return [...axes.values()];
}

export function shortReportCommandName(name?: string, maxChars = 6): string {
  const clean = (name ?? '').trim();
  if (!clean) return '发令';
  const chars = [...clean];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') + '…' : clean;
}

// Round only the extrema in the figure header. Threshold and axis precision are independent.
export function reportExtremum(value:number) {
  return String(Number(value.toFixed(3)));
}

export function paintReportPng(data: Data, run: ReportRun, item: ReportItem) {
  const {window: {from, to, start, end}} = data;
  const axes = reportAxes(data,item);
  if (!axes.some(rows => rows.some(row => row.points.length))) throw new Error('指定的时间窗内没有有效样本。');
  const canvas = document.createElement('canvas');
  // Use the landscape report's printable aspect ratio for stacked panels.
  const width = axes.length >= 4 ? 1510 : axes.length === 3 ? 1210 : 978;
  const fontScale = width >= 1500 ? 1.28 : width >= 1200 ? 1.15 : 1;
  const left = Math.round(115 * fontScale), right = width - 32, plotWidth = right - left;
  const rowHeight = axes.length === 1 ? 325 : axes.length === 2 ? 232 : 186;
  const commands = item.options?.showCommands === false ? [] : run.commands
    .filter(c => /^\d+$/.test(c.timeNs) && BigInt(c.timeNs) >= from && BigInt(c.timeNs) < to)
    .sort((a, b) => Number(BigInt(a.timeNs) - BigInt(b.timeNs)));
  const markers = (run.phases??[]).filter(p=>p.startNs&&BigInt(p.startNs)>=from&&BigInt(p.startNs)<to);
  const annotations = markers.length || commands.length ? Math.ceil(20*fontScale)*2+5 : 0;
  const firstTop = 69 + annotations;
  const height = firstTop + 34 + axes.reduce((size, rows) => size + rowHeight + (rows.length - 1) * 22, 0);
  const scale = Math.min(2, 8192 / height);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建离屏绘图画布。');
  ctx.scale(scale, scale);
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = 'middle';
  const text = (value: string, x: number, y: number, color = muted, size = 15,
    align: CanvasTextAlign = 'left', maxWidth = width, bold = false) => {
    ctx.font = (bold ? '600 ' : '') + Math.round(fontScale * size) + 'px "Microsoft YaHei", "Segoe UI", sans-serif';
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(value, x, y, maxWidth);
  };
  const line = (x1: number, y1: number, x2: number, y2: number, color: string, dash: number[] = []) => {
    ctx.strokeStyle = color; ctx.lineWidth = dash.length ? 1.45 : 1; ctx.setLineDash(dash);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); ctx.setLineDash([]);
  };
  const x = (ns: bigint) => left + plotWidth * Number(ns - from) / Number(to - from);
  const options = item.options ?? {};
  const levels = item.plotOnly || options.showThresholds === false ? [] : [...new Set(item.thresholds?.filter(Number.isFinite) ?? [])];
  const problem = !item.plotOnly && item.violationNs && /^\d+$/.test(item.violationNs) ? BigInt(item.violationNs) : undefined;
  const legend = width - 978;
  text(options.title || item.name, 18, 24, ink, 21, 'left', 535 + legend, true);
  if (options.showWindow !== false) {
    ctx.fillStyle = '#d4e9ff'; ctx.fillRect(legend + 568, 17, 18, 14);
    text(item.plotOnly ? '绘图区间' : '判读区间', legend + 591, 24);
  }
  if (levels.length) { line(legend + 675, 24, legend + 702, 24, threshold, [6, 3]); text('阈值', legend + 707, 24); }
  if (problem != null) { line(legend + 765, 24, legend + 792, 24, violation, [3, 2]); text('越界', legend + 797, 24); }
  if (commands.length) { line(legend + 855, 24, legend + 882, 24, '#7352a3', [4, 4]); text('发令', legend + 887, 24); }
  // Reserve space below the variable legend. Use a separate baseline when labels coincide.
  const markerHeight=Math.ceil(20*fontScale);
  const annotate = (top:number) => {
    const labels=[
      ...markers.map(p=>({at:x(BigInt(p.startNs!)),name:p.name,phase:true})),
      ...commands.map(c=>({at:x(BigInt(c.timeNs)),name:shortReportCommandName(c.name,6),phase:false})),
    ].sort((a,b)=>a.at-b.at);
    const ends=[-Infinity,-Infinity];
    for(const marker of labels){
      ctx.font=(marker.phase?'600 ':'')+Math.round(fontScale*14)+'px "Microsoft YaHei", "Segoe UI", sans-serif';
      const span=Math.min(180*fontScale,Math.ceil(ctx.measureText(marker.name).width)+2);
      const pos=Math.min(marker.at+3,right-span);
      const lane=ends.findIndex(last=>pos>=last+6);
      if(lane<0)continue;
      const color=marker.phase?'#116e68':'#694998';
      const y=top-3-markerHeight*(lane+.5);
      text(marker.name,pos,y,color,14,'left',span,marker.phase);
      if(lane===0)line(marker.at,top-5,marker.at,top,color);
      ends[lane]=pos+span;
    }
  }
  const timeTicks = ticksFor(Number(from - start) / 1e9, Number(to - 1n - start) / 1e9, 7);
  const tickX = (seconds: number) => x(start + BigInt(Math.round(seconds * 1e9)));
  let nextTop = firstTop;
  axes.forEach((rows, i) => {
    const top = nextTop + (rows.length - 1) * 22, bottom = top + rowHeight - 49;
    nextTop = top + rowHeight;
    const thresholds = i === 0 ? levels : [];
    rows.forEach(({series:s, low, high, points, color}, j) => {
      const y = top - (i===0?annotations:0) - 19 - (rows.length - 1 - j) * 22;
      const name = (s.contextIncomplete ? '仅供显示 · ' : '') + s.name + (s.unit ? ' (' + s.unit + ')' : '');
      line(left, y, left + 20, y, color);
      text(name, left + 28, y, color, 17, 'left', plotWidth * .50 - 32, true);
      const rangeText = points.length ? '窗内最小 ' + reportExtremum(low) + '    最大 ' + reportExtremum(high) : '无有效样本';
      text(rangeText + (j === 0 && thresholds.length ? '     阈值 ' + thresholds.map(label).join(' / ') : ''),
        right, y, muted, 15, 'right', plotWidth * .49);
    });
    if(i===0 && annotations) annotate(top);
    const low = Math.min(...rows.map(r => r.low)), high = Math.max(...rows.map(r => r.high));
    if (!Number.isFinite(low)) return;
    const states = rows[0].states;
    const lo = Math.min(low, ...thresholds), hi = Math.max(high, ...thresholds);
    const pad = (hi - lo) * .1 || Math.abs(lo) * .05 || 1;
    const y = (v: number) => bottom - (v - lo + pad) * (bottom - top) / (hi - lo + 2 * pad);
    if (options.showWindow !== false) {
      ctx.fillStyle = '#eaf4ff';
      ctx.fillRect(x(start), top, Math.max(1, x(end) - x(start)), bottom - top);
    }
    for (const tick of timeTicks) {
      const cx = tickX(tick);
      line(cx, top, cx, bottom, '#d9e2ec');
    }
    const stateTicks = [...states.keys()].sort((a,b) => a - b);
    const useStates = rows.length === 1 && !rows[0].series.stepped && stateTicks.length > 0 && stateTicks.length <= 6 &&
      stateTicks.every((v, j) => !j || y(stateTicks[j-1]) - y(v) >= 17);
    const ticks = useStates ? stateTicks : rows.length === 1 && (rows[0].series.stepped || rows[0].series.isState)
      ? phaseTicks(rows[0].points, lo, hi, bottom - top) : ticksFor(lo, hi, 4);
    for (const tick of ticks) {
      const py = y(tick);
      line(left, py, right, py, '#d9e2ec');
      text((useStates && states.get(tick)) || label(tick), left - 10, py, muted, 15, 'right', left - 20);
    }
    line(left, top, left, bottom, '#91a4b9');
    line(left, bottom, right, bottom, '#91a4b9');
    for (const phase of run.phases??[]) {
      for (const bound of [phase.startNs,phase.endNs]) if (bound&&BigInt(bound)>=from&&BigInt(bound)<to) {
        const px=x(BigInt(bound));line(px,top,px,bottom,'#21847b',[3,4]);
      }
    }
    for (const level of thresholds) line(x(start), y(level), x(end), y(level), threshold, [7, 4]);
    for (const cmd of commands) {
      const cx = x(BigInt(cmd.timeNs));
      line(cx, top, cx, bottom, '#7352a3', [4, 4]);
    }
    if (problem != null && problem >= from && problem < to)
      line(x(problem), top, x(problem), bottom, violation, [3, 2]);
    for (const {series:s, points, color} of rows) {
      ctx.beginPath();
      ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineJoin = 'round';
      let lastY = 0;
      points.forEach((p, n) => {
        const px = x(p.time), py = y(p.value);
        if (!n || p.cut) ctx.moveTo(px, py);
        else if (s.isState || s.stepped) ctx.lineTo(px, lastY);
        ctx.lineTo(px, py);
        if (p.range) {ctx.moveTo(px, y(p.range[0])); ctx.lineTo(px, y(p.range[1]));}
        if ((!n || p.cut) && (n === points.length - 1 || points[n+1].cut)) {
          ctx.fillStyle = color; ctx.fillRect(px - 1.75, py - 1.75, 3.5, 3.5);
        }
        lastY = py;
      });
      ctx.stroke();
    }
  });
  for (const tick of timeTicks) {
    const cx = tickX(tick);
    text(label(tick), cx, height - 33, muted, 15, cx > right - 32 ? 'right' : 'center', 106);
  }
  text(item.plotOnly ? '相对绘图开始时间 (s)' : '相对判读开始时间 (s)', (left + right) / 2, height - 12, ink, 15, 'center');
  const result = canvas.toDataURL('image/png');
  if (!result.startsWith('data:image/png;base64,')) throw new Error('生成 PNG 失败，请减少单张图中的变量数。');
  return result.slice('data:image/png;base64,'.length);
}
