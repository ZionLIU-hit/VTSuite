/** Display-only reconstruction from engineering samples. Verdict and evidence stay native. */
export type CurveMode = 'inputs' | 'result' | 'both';
export type CurvePoint = {
  t: number; value?: number; gap: boolean;
  // Some older recordings lack observation metadata. Compare whichever fields
  // the source supplies, never substitute a protocol's ID for the receiver ID.
  source?: string; streamEpoch?: string; clockDomain?: string; timeSegment?: string | number;
};
export type CriterionCurve = {
  key:string; label:string; unit:string; ids:string[]; points:CurvePoint[];
};
type Json = Record<string, any>;
type Dependency = {
  telemetry_id:string;
  fields:{unit:string; sourceIds?:string[]; packetBindings?:{sourceId?:string; packetId?:string}[]};
};
export type CurveCriterion = {
  criterion_id?: string;
  calculation: {method:string; telemetry_ids:string[]; maximum_skew_ms?:number};
  telemetry_definition_snapshot?: {dependencies:Dependency[]};
};

const titles = new Map([
  ['SUM','求和'], ['DIFFERENCE','作差'], ['NORM','模长'], ['ABS','绝对值'],
  ['MAX','最大值'], ['MIN','最小值'], ['SPREAD','多变量一致性'],
]);

/** Preserve input order (A − B), engineering units and packet bindings, not the whole protocol. */
export function curveCriteria(criteria: readonly Json[]): CurveCriterion[] {
  const out: CurveCriterion[] = [];
  for (const c of criteria) {
    const calc = c?.calculation;
    if (!calc || c.value_source === 'RAW' || c.content_type === 'CHANGE_EVENT') continue;
    const {method, telemetry_ids: ids, maximum_skew_ms: skew} = calc;
    if (!titles.has(method) || !Array.isArray(ids) || !ids.length ||
      ids.some(id=>typeof id !== 'string' || !id.trim()) ||
      (method === 'ABS' && ids.length !== 1) || (method === 'DIFFERENCE' && ids.length !== 2) ||
      (method === 'SPREAD' && (ids.length < 2 || new Set(ids).size !== ids.length)) ||
      (skew != null && (!Number.isInteger(skew) || skew < -1))) continue;
    const snapshot = c.telemetry_definition_snapshot?.dependencies;
    const dependencies:Dependency[] = [];
    if (Array.isArray(snapshot)) for (const d of snapshot) {
      if (!ids.includes(d?.telemetry_id) || !d.fields) continue;
      const {formula,unit,sourceIds,packetBindings} = d.fields;
      const fields:Dependency['fields'] = {unit:String(formula?.outputUnit ?? '').trim() || String(unit ?? '').trim()};
      if (Array.isArray(sourceIds)) fields.sourceIds = sourceIds.filter(id=>typeof id === 'string');
      if (Array.isArray(packetBindings)) fields.packetBindings = packetBindings.map(b=>({sourceId:b?.sourceId,packetId:b?.packetId}));
      dependencies.push({telemetry_id:d.telemetry_id,fields});
    }
    out.push({
      criterion_id:c.criterion_id,
      calculation:{method,telemetry_ids:ids.slice(),...(skew >= 0 && skew != null ? {maximum_skew_ms:skew} : {})},
      ...(dependencies.length ? {telemetry_definition_snapshot:{dependencies}} : {}),
    });
  }
  return out;
}

// Mirrors tm/testverdict/TelemetryCalculation.h. Iterated hypot avoids overflow.
function scalar(method:string, values:number[]):number {
  switch (method) {
    case 'DIFFERENCE': return values[0] - values[1];
    case 'ABS': return Math.abs(values[0]);
    case 'SUM': return values.reduce((a,b)=>a+b,0);
    case 'NORM': return values.reduce((a,b)=>Math.hypot(a,b),0);
    case 'MAX': return Math.max(...values);
    case 'MIN': return Math.min(...values);
    case 'SPREAD': return Math.max(...values) - Math.min(...values);
    default: return NaN;
  }
}

function sameContext(a:CurvePoint,b:CurvePoint) {
  return a.source === b.source && a.streamEpoch === b.streamEpoch && a.clockDomain === b.clockDomain &&
    String(a.timeSegment ?? '') === String(b.timeSegment ?? '');
}

function chronological(input:readonly CurvePoint[]):readonly CurvePoint[] {
  if (input.every((p,i)=>Number.isFinite(p.t) && (!i || p.t>=input[i-1].t))) return input;
  return input.filter(p=>Number.isFinite(p.t)).sort((a,b)=>a.t-b.t);
}

/** Merge sample clocks causally. All updates at one timestamp form a single observation.
 * Invalid samples supersede prior values. A gap with a value starts a new line segment. */
function evaluate(method:string, series:readonly (readonly CurvePoint[])[], skew:number, maxAge:number) {
  const points: CurvePoint[] = [];
  if (series.some(row=>!row.length)) return points;
  const next = series.map(()=>0);
  const held: (CurvePoint|undefined)[] = series.map(()=>undefined);
  const values:number[] = [];
  let previous:CurvePoint|undefined;
  let recovering = false;
  for (;;) {
    let t = Infinity;
    for (let i=0;i<series.length;i++) t = Math.min(t,series[i][next[i]]?.t ?? Infinity);
    if (!Number.isFinite(t)) break;
    // The same transport break may be flagged on each channel's first
    // post-gap sample at a different time. Invalidate all held operands once,
    // before consuming the whole timestamp, and wait for every channel again.
    let gap = false;
    for (let i=0;i<series.length;i++) {
      for (let j=next[i];series[i][j]?.t === t;j++) {
        if (series[i][j].gap && (!recovering || held[i])) gap = true;
      }
    }
    if (gap) {
      held.fill(undefined);
      recovering = true;
    }
    for (let i=0;i<series.length;i++) {
      while (series[i][next[i]]?.t === t) {
        const p = series[i][next[i]++];
        gap ||= p.gap || !Number.isFinite(p.value);
        held[i] = p;
      }
    }
    const first = held[0];
    if (!first || held.some(p=>!p)) {
      if (previous) points.push({t,gap:true});
      previous = undefined;
      continue;
    }
    recovering = false;
    // MonitoringRuntime::criteriaAreFresh uses whole milliseconds for age,
    // whereas maximum_skew_ms is tested against the unrounded receive times.
    const good = held.every((p,i)=>{
      if (!p || p.value == null || !Number.isFinite(p.value) || !sameContext(p,first) ||
        Math.round((t-p.t)*1e6) > skew*1e6 || Math.floor(t)-Math.floor(p.t) > maxAge) return false;
      values[i] = p.value;
      return true;
    });
    const value = good ? scalar(method,values) : NaN;
    if (!Number.isFinite(value)) {
      points.push({t,gap:true});
      previous = undefined;
      continue;
    }
    const last = points.at(-1);
    gap ||= !!last && (!previous || !sameContext(previous,first) || Math.floor(t)-Math.floor(last.t)>maxAge);
    points.push({t,value,gap});
    previous = first;
  }
  return points;
}

/** Inputs must resolve to one unambiguous stream per ID, with t in milliseconds. */
export function criterionCurves(criteria: readonly Json[], inputs: ReadonlyMap<string,readonly CurvePoint[]>,
    maximumDataAgeMs = 10000): CriterionCurve[] {
  const ordered = new Map<string,readonly CurvePoint[]>();
  const read = (id:string) => {
    if (!ordered.has(id)) ordered.set(id,chronological(inputs.get(id) ?? []));
    return ordered.get(id)!;
  };
  return curveCriteria(criteria).map((criterion,index)=>{
    const {method, telemetry_ids:ids, maximum_skew_ms:skew = 1000} = criterion.calculation;
    const deps = criterion.telemetry_definition_snapshot?.dependencies;
    const units = new Set(ids.map(id=>deps?.find(d=>d.telemetry_id === id)?.fields.unit ?? ''));
    const incompatible = method === 'SPREAD' && units.size > 1;
    return {
      key:'calculation:'+JSON.stringify([criterion.criterion_id ?? index,method,ids]),
      label:titles.get(method)+'('+ids.join(', ')+')', ids,
      unit:units.size === 1 ? [...units][0] : '',
      points:incompatible ? [] : evaluate(method,ids.map(read),skew,maximumDataAgeMs ?? 10000),
    };
  });
}
