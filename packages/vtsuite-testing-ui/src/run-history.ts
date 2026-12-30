import { formulaReferences } from '../../vtsuite-core/src/testing/review-text.js';
import type { ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';
import { asJson, evidenceIdentity, isLive, type Abnormal, type Json, type Run, type RunStep } from './model.js';
import { evidenceRows, timestampFromNs } from './components.js';
import { eventRule, eventTime, variableKey, type Occurrence, type ProcessCycle, type ProcessRow } from './process-runtime.js';

const text = (...values:unknown[]) => values.find((v):v is string=>typeof v==='string' && !!v.trim());
function stamp(value:unknown) {
  const ms = typeof value==='string' ? Date.parse(value) : NaN;
  if (Number.isFinite(ms)) return ms;
}

// An expression can have multiple operands with the same criterionIndex.
// Only the diagnostic's own sample is selected by its row action.
export function readingVariable(entry:Json, criterion:Json=asJson(entry.criterion)):ReportVariable | undefined {
  const sample = asJson(entry.referenced_sample ?? entry.sample ?? entry.frame);
  const ref = criterion.telemetry_ref ?? entry.telemetry_ref;
  const fallback = asJson(ref);
  const identity = evidenceIdentity(entry);
  const observed = evidenceIdentity(sample);
  const id = text(identity.telemetryId,observed.telemetryId,entry.variableId,fallback.telemetryId,
    ref,criterion.telemetry_id,entry.reference);
  if (!id) return;
  const qualified = /^([^/]+)\/([^/]*)\/(.+)$/.exec(id);
  const telemetryId = qualified?.[3] || id;
  const binding = [entry.reference,ref].find(v=>typeof v==='string' && v.endsWith('/'+telemetryId));
  const route = typeof binding==='string' ? binding.split('/') : [];
  return {telemetryId,name:text(entry.telemetryName,entry.telemetry_name,criterion.telemetry_name,
    sample.telemetryName,fallback.name,entry.name,telemetryId),
    sourceId:text(identity.sourceId,observed.sourceId,qualified?.[1],route.length===3 && route[0],fallback.sourceId,criterion.source_id),
    packetId:text(identity.packetId,observed.packetId,qualified?.[2],route.length===3 && route[1],fallback.packetId,criterion.packet_id)};
}

function payload(run:Run,label:string,from:number|undefined,to:number|undefined,variables:(ReportVariable|undefined)[],
  context?:unknown, exact=false):Json|undefined {
  const start = from ?? to, end = to ?? from;
  if (start == null || end == null || end < start) return;
  const refs = new Map<string,ReportVariable>();
  for (const v of variables) {
    if (!v?.telemetryId) continue;
    const key = variableKey(v);
    if (!refs.get(key)?.name || refs.get(key)?.name === v.telemetryId) refs.set(key,{...v,name:v.name || v.telemetryId});
  }
  const ns = (ms:number) => String(BigInt(ms)*1000000n);
  return {rule_name:label,runId:run.runId,recordingContext:{
      ...asJson(run.recordingContext ?? run.recording_context),...asJson(context)},
    occurred_at_utc:new Date(start).toISOString(),intervalEndNs:ns(end),
    // History uses [from, to). Include the final timestamp even for an instantaneous step.
    beforeNs:ns(exact ? start : start-5000),afterNs:exact ? String(BigInt(ns(end))+1n) : ns(end+5000),
    evidence:{predicates:[...refs.values()]},...(!refs.size ? {timeOnly:true} : {})};
}

export function stepTimes(run:Run,step:RunStep,now=Date.now()) {
  const judgement=asJson(step.judgement);
  const start=stamp(step.startedAtUtc) ?? stamp(timestampFromNs(judgement.startNs));
  const ongoing=isLive(run.status) && ['WAITING','RUNNING','WAITING_CONFIRMATION','PAUSED','PENDING'].includes(step.status);
  const end=stamp(step.finishedAtUtc) ?? (ongoing && start!=null ? now : stamp(timestampFromNs(judgement.endNs)));
  if (start==null && end==null || start!=null && end!=null && start>end) return;
  return {start,end};
}

function stepVariables(step:RunStep) {
  const plan=asJson(step.stepPlan);
  const branch=step.branchId ? evidenceRows(plan.branches).find(b=>b.branch_id===step.branchId) : undefined;
  const trigger=asJson(asJson(plan.dispatch).criteria_group);
  const judgement=asJson(asJson(step.judgement).criteria);
  const variables:ReportVariable[]=[];
  const add=(v?:ReportVariable)=>{if (v) variables.push(v);};
  const collect=(diagnostics:unknown,group:Json)=>{
    const atoms=evidenceRows(group.atoms);
    for(const entry of evidenceRows(diagnostics)) {
      const fallback=typeof entry.criterionIndex==='number' ? atoms[entry.criterionIndex] : undefined;
      add(readingVariable(entry,asJson(entry.criterion ?? fallback)));
      for(const dep of evidenceRows(entry.dependencies)) add(readingVariable(dep));
    }
  };
  collect(step.triggerDiagnostics,trigger);
  collect(step.diagnostics,['DISPATCH','WAITING_TRIGGER','TRIGGER'].includes(step.phase ?? '') ? trigger : judgement);
  const groups=[trigger,branch?.criteria_group,judgement,step.expectation,branch?.expectation ?? plan.expectation];
  for (const group of groups) {
    for (const atom of evidenceRows(asJson(group).atoms)) {
      add(readingVariable(atom));
      if (typeof atom.expression==='string') {
        for(const ref of formulaReferences(atom.expression)) add(readingVariable({telemetry_ref:ref}));
      }
    }
  }
  // A snapshot may repeat a bound diagnostic as an unqualified ID. Keep distinct packets.
  return variables.filter(v=>!variables.some(other=>other.telemetryId===v.telemetryId &&
    (!v.sourceId || v.sourceId===other.sourceId) && (!v.packetId || v.packetId===other.packetId) &&
    ((!v.sourceId && other.sourceId) || (!v.packetId && other.packetId))));
}

export function stepHistory(run:Run,step:RunStep,variable?:ReportVariable,now=Date.now()) {
  const times = stepTimes(run,step,now);
  if (!times) return;
  const label = text(step.name,run.name) || '测试步骤';
  return payload(run,variable ? label+' · '+(variable.name || variable.telemetryId) : label,times.start,times.end,
    variable ? [variable] : stepVariables(step),undefined,true);
}

function processVariables(row:ProcessRow,event?:Json) {
  const samples=eventVariables(asJson(event?.evidence));
  if (!row.variables.length) return samples;
  return row.variables.map(v=>{
    const criterion=row.criteria.find(c=>c.telemetry_id===v.telemetryId || c.calculation?.telemetry_ids?.includes(v.telemetryId));
    const frozen=criterion?.telemetry_definition_snapshot?.dependencies?.find((d:Json)=>d.telemetry_id===v.telemetryId);
    const sample=samples.find(s=>s?.telemetryId===v.telemetryId && (!v.sourceId || !s.sourceId || s.sourceId===v.sourceId)
      && (!v.packetId || !s.packetId || s.packetId===v.packetId));
    const name=v.name!==v.telemetryId ? v.name : undefined;
    return {...v,name:text(name,frozen?.fields?.name,frozen?.telemetry_name,sample?.name,v.telemetryId),
      sourceId:text(v.sourceId,criterion?.source_id,sample?.sourceId),packetId:text(v.packetId,criterion?.packet_id,sample?.packetId)};
  });
}

export function cycleHistory(run:Run,row:ProcessRow,cycle:ProcessCycle,alarm?:Occurrence,now=Date.now()) {
  const end=cycle.active ? now : cycle.end;
  const start=alarm ? alarm.start : cycle.start;
  if (start==null) return;
  const to=alarm ? alarm.recovered ?? (alarm.ongoing ? end : start) : end;
  const source=cycle.events.find(e=>e.recording_context || e.recordingContext);
  const context=source?.recording_context ?? source?.recordingContext;
  return payload(run,row.rule.name,start,to,processVariables(row,cycle.events.at(-1)),context,!alarm);
}

const closings = new Set(['ALARM_RECOVERED','PROMPT_RECOVERED','VIOLATION_ENDED','JUDGEMENT_CYCLE_ENDED','EVENT_ENDED']);

function eventVariables(evidence:Json) {
  const rows=evidenceRows(evidence.criteria ?? evidence.predicates);
  const vars=[readingVariable(evidence)];
  for (const row of rows) {
    const ids=asJson(row.calculation).telemetry_ids;
    const deps=evidenceRows(row.dependencies);
    if (Array.isArray(ids) && ids.length) {
      for (const id of ids) vars.push(readingVariable(deps.find(d=>(d.telemetry_id ?? d.telemetryId)===id) ?? {telemetry_id:id}));
    } else if (deps.length) vars.push(...deps.map(d=>readingVariable(d)));
    else vars.push(readingVariable(row));
  }
  return vars;
}

export function eventHistory(run:Run,event:Json,events:Json[]=[],rows:ProcessRow[]=[],now=Date.now()) {
  const row=rows.find(r=>r.rule.id===eventRule(event));
  const list=row?.events ?? events;
  const linked=event.related_event_id && closings.has(String(event.kind))
    ? list.find(e=>e.event_id===event.related_event_id) : undefined;
  const opening=linked ?? event;
  const close=opening.event_id ? list.find(e=>e.related_event_id===opening.event_id && closings.has(String(e.kind))) : undefined;
  const start=stamp(opening.started_at_utc) ?? eventTime(opening) ?? stamp(opening.timestampUtc);
  if (start==null) return;
  const ongoing=['ALARM_STARTED','PROMPT_STARTED','VIOLATION_STARTED','JUDGEMENT_CYCLE_STARTED','EVENT_STARTED'].includes(String(opening.kind));
  const cycle=opening.event_id ? row?.cycles.find(c=>c.events.some(e=>e.event_id===opening.event_id)) : undefined;
  const end=stamp(opening.recovered_at_utc) ?? (close ? stamp(close.recovered_at_utc) ?? eventTime(close) : undefined)
    ?? (ongoing ? cycle?.end ?? (isLive(run.status) ? now : stamp(run.finishedAtUtc)) : start);
  const variables=row?.variables.length ? processVariables(row,opening) : eventVariables(asJson(opening.evidence ?? event.evidence));
  const label=text(opening.rule_name,opening.ruleName,row?.rule.name,opening.rule_id,opening.ruleId,run.name) || '过程事件';
  return payload(run,label,start,end,variables,opening.recording_context ?? opening.recordingContext);
}

export function abnormalHistory(run:Run,item:Abnormal,events:Json[]=[],rules:ProcessRow[]=[]) {
  const rows=evidenceRows(item.diagnostics);
  const monitor=rows.find(e=>e.kind && e.evidence);
  if (monitor) return eventHistory(run,monitor,events,rules);
  const step=run.steps?.find(s=>s.stepId===item.stepId);
  const start=stamp(item.startedAtUtc) ?? stamp(step?.startedAtUtc);
  const end=stamp(item.timestampUtc) ?? stamp(step?.finishedAtUtc);
  const vars=(rows.length ? rows : evidenceRows(step?.diagnostics)).map(e=>readingVariable(e));
  return payload(run,text(step?.name,item.message,run.name) || '测试异常',start,end,vars);
}
