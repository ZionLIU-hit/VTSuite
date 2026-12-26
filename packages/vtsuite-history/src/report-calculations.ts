import { criterionCurves, type CriterionCurve, type CurvePoint, type CurveState } from '../../vtsuite-core/src/report/criterion-curves.js';
import type { Request } from './recorded-column.js';

export type CalculationJob = {
  criterion: Record<string,any>;
  columns: [string,string][];
  maximumDataAgeMs?: number;
};

// Only reduce *computed display values*. Retain endpoints, extrema and breaks.
// Never run the calculation on viewport points or reuse this as verdict evidence.
class DisplayBuckets {
  private index = -1;
  private bucket: CurvePoint[] = [];
  readonly points: CurvePoint[] = [];
  constructor(private start:number, private span:number) {}

  add(p:CurvePoint) {
    const index = Math.floor((p.t - this.start) * 1600 / this.span);
    if (p.gap || p.value == null || index !== this.index) this.flush();
    this.index = index;
    if (p.value == null) {
      if (!this.points.length || this.points.at(-1)?.value != null) this.points.push(p);
    } else if (!this.bucket.length) this.bucket = [p,p,p,p];
    else {
      if (p.value < this.bucket[1].value!) this.bucket[1] = p;
      if (p.value > this.bucket[2].value!) this.bucket[2] = p;
      this.bucket[3] = p;
    }
  }

  flush() {
    if (this.bucket.length) this.points.push(...[...new Set(this.bucket)].sort((a,b)=>a.t-b.t));
    this.bucket = [];
  }
}

export async function frozenCalculations(request:Request, queryId:string, recordingId:string,
    window:{from:bigint;to:bigint}, jobs:CalculationJob[], breaks:Map<string,Set<string>>,
    warnings:Set<string>, streaming:boolean) {
  const samples = new Map<string,CurvePoint[]>();
  for (const job of jobs) for (const [,id] of job.columns) samples.set(id,[]);
  let latest:bigint|undefined;
  const results:(CriterionCurve|null)[] = jobs.map(()=>null);
  const states = jobs.map(()=>new Map<string,CurveState>());
  function consume(batch:Map<string,CurvePoint[]>) {
    for (const [i,job] of jobs.entries()) {
      const inputs = new Map(job.columns.map(([id,column]) => [id,batch.get(column)!]));
      const [curve] = criterionCurves([job.criterion], inputs, job.maximumDataAgeMs, states[i]);
      if (!curve) continue;
      curve.contextIncomplete ||= !!results[i]?.contextIncomplete;
      if (streaming) {
        for (const point of curve.points) buckets[i].add(point);
        curve.points = buckets[i].points;
      }
      results[i] = curve;
    }
    return !streaming || buckets.reduce((n,b)=>n+b.points.length,0) <= 32000;
  }
  // Keep the epoch out of floating-point arithmetic while retaining whole-ms age tests.
  const origin = window.from / 1000000n * 1000000n;
  const buckets = jobs.map(()=>new DisplayBuckets(Number(window.from-origin)/1e6,Number(window.to-window.from)/1e6));
  const cursors = new Set<string>();
  let cursor = '';
  for (;;) {
    const page = await request('query.page', {queryId, sampling:'raw', valueMode:'decoded', limit:500,
      deferTotal:true, afterCursor:cursor});
    if (page.queryId !== queryId || !Array.isArray(page.rows)) throw new Error('计算曲线的历史分页与冻结查询不符。');
    for (const row of page.rows) {
      if (!/^\d+$/.test(row.timeNs) || (row.recordingId || row.session) && (row.recordingId || row.session) !== recordingId)
        throw new Error('计算曲线的历史样本与录制来源不符。');
      const ns = BigInt(row.timeNs);
      if (ns < window.from || ns >= window.to) throw new Error('计算曲线的样本超出冻结区间。');
      if (streaming && latest != null && ns < latest) return undefined;
      latest = ns;
      for (const id of Object.keys(row.values ?? {})) {
        const points = samples.get(id), cell = row.values[id];
        if (!points || !cell) continue;
        if ((cell.recordingId || cell.session) && (cell.recordingId || cell.session) !== recordingId)
          throw new Error('计算曲线的遥测样本与录制来源不符。');
        const eng = cell.engineering ?? cell.engineering_value;
        const valid = (cell.quality ?? cell.quality_text) === 'VALID' &&
          (typeof eng === 'number' || typeof eng === 'string' && !!eng.trim()) && Number.isFinite(Number(eng));
        if (!valid) warnings.add('无效或缺少工程值的样本已断开计算曲线');
        points.push({t:Number(ns - origin) / 1e6, value:valid ? Number(eng) : undefined,
          gap:!valid || !!cell.breakBefore || !!row.breakBefore || !!breaks.get(id)?.has(String(row.timeNs)),
          source:cell.source ?? row.source, channel:cell.channel ?? row.channel,
          timeSegment:cell.timeSegment ?? cell.time_segment ?? cell.segment ?? row.timeSegment ?? row.time_segment ?? row.segment,
          streamEpoch:cell.streamEpoch ?? cell.stream_epoch ?? row.streamEpoch ?? row.stream_epoch,
          clockDomain:cell.clockDomain ?? cell.clock_domain ?? row.clockDomain ?? row.clock_domain});
      }
    }
    if (!page.hasMore) break;
    if (streaming && latest != null) {
      // A timestamp can be split across pages. Defer its entire observation.
      const pending = Number(latest - origin) / 1e6;
      const ready = new Map<string,CurvePoint[]>();
      for (const [id,points] of samples) {
        const index = points.findIndex(p => p.t === pending);
        ready.set(id,index < 0 ? points : points.slice(0,index));
        samples.set(id,index < 0 ? [] : points.slice(index));
        if (samples.get(id)!.length > 4096) return undefined;
      }
      if (!consume(ready)) return undefined;
    }
    cursor = String(page.nextCursor ?? '');
    if (!cursor || cursors.has(cursor) || !page.rows.length) throw new Error('计算曲线的历史分页游标无效。');
    cursors.add(cursor);
  }
  if (!consume(samples)) return undefined;
  for (const bucket of buckets) bucket.flush();
  return results;
}
