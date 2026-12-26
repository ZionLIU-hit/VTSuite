import type { ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';
import type { Json } from '../../vtsuite-monitoring/src/model.js';
import { criterionCurves, type CurveMode, type CurvePoint } from '../../vtsuite-library-ui/src/criterion-curves.js';
import type { ProcessRow } from './process-runtime.js';
import { variableKey } from './process-runtime.js';

export type Point = CurvePoint & {raw?:number};
export type Trace = {key:string; label:string; unit:string; points:Point[]; raw?:boolean; computed?:boolean; contextIncomplete?:boolean; id?:string};
export type SampleCall = (method:string,args:Json,signal?:AbortSignal)=>Promise<Json>;

export function sampleNumber(value:unknown) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
}

// One cursor for all rules sharing a batch of references. A wildcard never joins
// two packet identities into a single line. Gaps and invalid samples break paths.
export class SampleWindow {
  readonly series = new Map<string,Trace>();
  private breaks = new Set<string>();
  epoch = '';
  private previous = new Map<string,number>();
  // New subscriptions may replay old frames. Retain already displayed samples
  // and skip overlap until the cursor has caught up with the previous window.
  seed(other:SampleWindow) {
    this.epoch = other.epoch;
    for (const [key,trace] of other.series) {
      this.series.set(key,trace);
      this.previous.set(key,trace.points.at(-1)?.t ?? 0);
    }
  }
  cursor?: string;
  append(page:Json) {
    if (this.epoch && page.streamEpoch && this.epoch !== page.streamEpoch) {
      this.series.clear(); this.previous.clear(); this.breaks.clear(); this.cursor = undefined;
    }
    this.epoch = page.streamEpoch || this.epoch;
    const markGap = () => { for (const key of this.series.keys()) this.breaks.add(key); };
    if (page.gap) markGap();
    for (const batch of page.items ?? []) {
      if (batch.gap) markGap();
      for (const s of batch.samples ?? []) {
        const ref = s.identity ?? s.reference;
        if (!ref?.telemetryId) continue;
        const key = variableKey(ref);
        // Split UTC nanoseconds before conversion so a millisecond-aligned
        // frame cannot round to just before the start of the cycle.
        const ns = String(s.receiveTimeNs || batch.timestampNs);
        const t = /^\d{7,}$/.test(ns) ? Number(ns.slice(0,-6)) + Number(ns.slice(-6))/1e6 : Number(ns)/1e6;
        if (!Number.isFinite(t) || t <= 0) { this.breaks.add(key); continue; }
        if (t <= (this.previous.get(key) ?? 0)) continue;
        this.previous.delete(key);
        const valid = s.quality === 'VALID' && s.hasData !== false && s.hasValidSample !== false;
        const value = valid ? sampleNumber(s.engineeringValue) : undefined;
        const raw = valid ? sampleNumber(s.rawValue) : undefined;
        let trace = this.series.get(key);
        if (!trace) {
          trace = {key,label:ref.telemetryId,unit:'',points:[]};
          this.series.set(key,trace);
        }
        const prev = trace.points.at(-1);
        if (prev && t < prev.t) trace.points.length = 0;
        trace.points.push({t,value,raw,gap:this.breaks.delete(key) || !valid,source:s.source,streamEpoch:s.streamEpoch,
          clockDomain:s.clockDomain,timeSegment:s.timeSegment});
        if (trace.points.length > 4096) trace.points.splice(0,trace.points.length-4096);
      }
    }
    if (page.nextCursor) this.cursor = page.nextCursor;
  }

  read(variables:ReportVariable[],start:number,end?:number,rawIds=new Set<string>(),engineeringIds=new Set<string>()):Trace[] {
    const result = new Map<string,Trace>();
    for (const variable of variables) {
      const {sourceId,packetId,telemetryId} = variable;
      const matches = sourceId && packetId ? [variableKey(variable)] : [...this.series.keys()].filter(key=>{
        const [s,p,id] = JSON.parse(key);
        return id === telemetryId && (!sourceId || sourceId === s) && (!packetId || packetId === p);
      });
      for (const key of matches) {
        const trace = this.series.get(key);
        if (!trace) continue;
        const points = trace.points.filter(p=>p.t>=start && (end==null || p.t<end+1));
        if (!points.length) continue;
        const suffix = matches.length > 1 ? ' · '+JSON.parse(key).slice(0,2).filter(Boolean).join('/') : '';
        const label=(variable.name || telemetryId)+suffix;
        const raw = rawIds.has(telemetryId);
        const missing = !points.some(p=>p.value!=null) && points.some(p=>p.raw!=null);
        if ((!raw || engineeringIds.has(telemetryId)) && !missing)
          result.set(key,{key,id:telemetryId,raw:false,points,unit:variable.unit || '',label});
        if (raw || missing)
          result.set('raw/'+key,{key,id:telemetryId,raw:true,points:points.map(p=>({...p,value:p.raw})),
            unit:'',label:label+' · 原码'});
      }
    }
    return [...result.values()];
  }
}

export async function readSamples(call:SampleCall, buffer:SampleWindow, references: ReportVariable[],
    resourceId:string, version:string|undefined, signal:AbortSignal) {
  if (!references.length || signal.aborted) return;
  if (!resourceId) throw Error('当前未加载遥测协议。');
  // Drain a backlog incrementally. Avoid a new request for each visible trace.
  for (let i=0;i<4;i++) {
    const cursor = buffer.cursor;
    const page = await call('tm.samples.read',{resourceId,references,cursor,limit:128},signal);
    if (signal.aborted) return;
    if (version && page.protocolVersion && page.protocolVersion !== version) throw Error('遥测协议已切换，已暂停更新曲线。');
    buffer.append(page);
    if (!page.nextCursor || page.nextCursor === cursor || page.nextCursor === page.newestCursor) return;
  }
}

// Compute only from unambiguous engineering inputs. Raw codes remain separate
// from engineering units even when the same telemetry also has a RAW criterion.
export function selectCurves(row:ProcessRow,traces:Trace[],mode:CurveMode):Trace[] {
  const calculations = row.criteria.filter(c=>c.calculation?.telemetry_ids?.length);
  if (mode==='inputs' || !calculations.length) return traces;
  const needed = new Set<string>(calculations.flatMap(c=>c.calculation.telemetry_ids));
  const direct = row.criteria.filter(c=>!c.calculation);
  const extra = new Set((row.rule.report.variables ?? []).map(variableKey));
  const inputs = new Map<string,Point[]>();
  for (const id of needed) {
    const matches = traces.filter(t=>t.id===id && !t.raw);
    if (matches.length===1) inputs.set(id,matches[0].points);
  }
  const computed = criterionCurves(calculations,inputs,(row.rule.raw.timing as Json)?.maximum_data_age_ms)
    .map(curve=>({...curve,computed:true}));
  const shown = mode==='both' ? traces : traces.filter(t=>
    direct.some(c=>c.telemetry_id===t.id && (c.value_source==='RAW')===!!t.raw) || extra.has(t.key) || !needed.has(t.id ?? ''));
  return [...shown,...computed];
}
