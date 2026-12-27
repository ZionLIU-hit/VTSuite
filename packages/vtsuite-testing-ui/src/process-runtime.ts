import { asJson, isLive, describePhaseRuleBinding, normalizePhases, phaseDisplayName, readPhaseBindings, type Call, type Run } from './model.js';
import { summarizeMonitoringRules, type MonitorRule } from './companion-monitoring.js';
import type { Json } from '../../vtsuite-monitoring/src/model.js';
import { sampleText } from '../../vtsuite-monitoring/src/counter.js';
import { variablesFor, thresholdsFor, monitorReportItems, incompleteMonitorReason } from '../../vtsuite-monitoring/src/report-items.js';
import type { ReportVariable, ReportRun, CurveMode } from '../../vtsuite-library-ui/src/report-types.js';

export type Occurrence = {
  kind: string; start?: number; recovered?: number; measured: string; recoveredValue?: string; ongoing: boolean;
};
export type ProcessCycle = {
  events: Json[]; start?: number; end?: number; state: string; active: boolean; occurrences: Occurrence[];
  changes: number; measured: string; alarm: boolean;
};
export type RuleSet = {rules: MonitorRule[]; phases?: Record<string,{id:string; name:string; interval:string}>; archive?: ReportRun; events?: Json[]; stepGroups?:Record<string,string>; version?: string; resourceId?: string};
export type ProcessRow = {
  rule: MonitorRule; events: Json[]; start?: number; end?: number; plotOnly: boolean; recording: boolean; changes: number;
  alarm: boolean; state: string; measured: string; variables: ReportVariable[]; thresholds: number[];
  criteria:Json[]; active: boolean; automatic: boolean; cycle: number; cycles: ProcessCycle[]; occurrences: number;
};
export const variableKey = (v:ReportVariable) => JSON.stringify([v.sourceId || '',v.packetId || '',v.telemetryId]);
export const eventRule = (e: Json) => String(e.rule_id || e.monitor_id || e.ruleId || e.evidence?.rule_id || '');
const list = (v: unknown): Json[] => Array.isArray(v) ? v : [];

function rulePhases(snapshot: Json) {
  const phases = normalizePhases(snapshot.phases);
  const bindings = readPhaseBindings(snapshot);
  return Object.fromEntries(Object.entries(bindings).map(([ruleId,b])=>[ruleId,{
    id:b.phase_id, name:phaseDisplayName(phases,b.phase_id), interval:describePhaseRuleBinding(b,phases),
  }]));
}

export async function loadRuleSet(call: Call, run: Run, archived: boolean, signal: AbortSignal): Promise<RuleSet> {
  if (!archived) {
    const {specificationId,publicationRevision} = run;
    if (!specificationId || publicationRevision == null) return {rules:[]};
    const {publication:p} = await call<{publication:Json}>('test.publish.get',{specificationId,publicationRevision,viewOnly:true});
    if (p.specification_id !== specificationId || p.publication_revision !== publicationRevision)
      throw Error('发布版本与当前运行不一致。');
    const original = p.specification?.monitoring_snapshot ?? {};
    const snapshot = {phases:p.specification?.phases,...original,...p.monitoring_snapshot};
    const stepGroups = Object.fromEntries(list(p.specification?.steps).flatMap(s=>
      typeof s.step_id==='string' && typeof s.step_group?.name==='string' ? [[s.step_id,s.step_group.name]] : []));
    return {rules:summarizeMonitoringRules(snapshot),phases:rulePhases(snapshot),stepGroups,version:snapshot.profile?.telemetry_protocol?.version,
      resourceId:p.dependency_fingerprint?.tm_protocol_resource_id};
  }
  // Supporting sections of record.get are truncated. Read both authoritative sections to completion.
  let hash: string | undefined;
  let reports: Json = {};
  let phases: RuleSet["phases"];
  let archive: ReportRun | undefined;
  async function read(section: 'monitorRules'|'monitorEvents') {
    const items: Json[] = [];
    for (;;) {
      signal.throwIfAborted();
      const page = await call<Json>('test.record.get',{runId:run.runId,section,offset:items.length,limit:100});
      if (page.summary?.runId !== run.runId || !page.evidenceSha256 || hash && page.evidenceSha256 !== hash)
        throw Error('运行档案已变化，请重新读取。');
      hash = page.evidenceSha256;
      const summary = page.summary, saved = page.run ?? {};
      archive ??= {
        runId: run.runId, modelId: summary.modelId || saved.modelId || '', kind: 'testing',
        name: summary.name || saved.name || '测试运行', status: summary.status || run.status,
        startedAtUtc: summary.startedAtUtc ?? saved.startedAtUtc, finishedAtUtc: summary.finishedAtUtc ?? saved.finishedAtUtc,
        databasePath: saved.recordingContext?.databasePath, evidenceSha256: hash, items: [], commands: [], anomalies: [],
      };
      reports = page.reportByRule ?? reports;
      if (page.phaseBindings && !phases) phases = rulePhases({phases:page.phasePlan,phaseBindings:page.phaseBindings});
      const before = items.length;
      items.push(...list(page[section]));
      if (page.nextOffset == null) {
        const total = section === 'monitorRules' ? page.monitorRuleTotal : page.monitorEventTotal;
        if (total != null && items.length !== total) throw Error('过程判读档案不完整。');
        return items;
      }
      if (items.length === before || page.nextOffset !== items.length) throw Error('过程判读档案分页不连续。');
    }
  }
  const rules = await read('monitorRules');
  const events = await read('monitorEvents');
  const sourceByRule = Object.fromEntries(rules.map(r=>[r.rule_id,{profileName:r.sourceName,groupName:r.groupName}]));
  return {events,archive,phases,rules:summarizeMonitoringRules({profile:{groups:[{rules}]},sourceByRule,reportByRule:reports})};
}

const alarms = new Set(['ALARM_STARTED','ALARM_OCCURRED','RULE_FAILED','VIOLATION_STARTED','VIOLATION_LOGGED','PROMPT_STARTED','PROMPT_OCCURRED']);
const isTrigger = (e:Json) => alarms.has(e.kind) ||
  (e.kind === 'COUNTER_INCREASED' && (e.event_class === 'ALARM' || e.event_class === 'PROMPT'));
const changes = new Set(['TELEMETRY_VALUE_CHANGED','TELEMETRY_STATE_CHANGED']);
const results: Record<string,string> = {PASS:'通过',FAIL:'失败',RECORDED:'已记录',ENDED:'已结束',ABNORMAL_ACTIVE:'结束时异常',INCOMPLETE:'未完成'};
function stamp(value: unknown) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}
export function changeText(e: Json) {
  const v = e.evidence ?? {};
  return [v.telemetry_name || v.telemetry_id, [v.previous_display ?? v.previous_value ?? '—',
    v.actual_display ?? v.current_value ?? v.actual_value ?? '—'].join(' → ')].filter(Boolean).join(' ');
}
const openedKinds = new Set(['ALARM_STARTED','PROMPT_STARTED','VIOLATION_STARTED']);
const closedKinds = new Set(['ALARM_RECOVERED','PROMPT_RECOVERED','VIOLATION_ENDED']);
const cycleStart = (e:Json) => e.kind === 'JUDGEMENT_CYCLE_STARTED' || e.kind === 'EVENT_STARTED';
const cycleEnd = (e:Json) => e.kind === 'JUDGEMENT_CYCLE_ENDED' || e.kind === 'EVENT_ENDED' || e.kind === 'RULE_INCOMPLETE';
export const eventTime = (e:Json) => stamp(e.observed_at_utc) ?? stamp(e.occurred_at_utc) ?? stamp(e.recorded_at_utc);

function reading(e:Json) {
  const v = e.evidence ?? {};
  if (v.previous_value != null || v.previous_display != null) return changeText(e);
  return list(v.criteria).filter(c => c.has_valid_sample !== false).map(c => sampleText(c)).filter(Boolean).join('，')
    || sampleText(v) || v.indeterminate_reason_text || '';
}

// A rule may re-enter many times. Cycle indexes can restart in a different
// monitor session, and older events sometimes carry only their related ID.
function splitCycles(events:Json[]) {
  const cycles: Json[][] = [];
  const known = new Map<string,Json[]>();
  const byEvent = new Map<string,Json[]>();
  let last: Json[] | undefined;
  for (const event of events) {
    const v = event.evidence ?? {};
    const session = event.session_id || event.test_monitor_id || event.vtp_context?.test_monitor_id;
    const id = event.cycle_id || v.cycle_id;
    const index = event.cycle_index || v.cycle_index;
    const key = id && JSON.stringify([session,'id',id]);
    const ordinal = index && JSON.stringify([session,'index',index]);
    let cycle = byEvent.get(event.related_event_id) || known.get(key)
      || (!id || !cycleStart(event) ? known.get(ordinal) : undefined);
    if (!cycle && !cycleStart(event) && (!key && !ordinal || !known.size)) cycle = last;
    if (!cycle) {
      if (!cycleStart(event) && !cycleEnd(event) && !alarms.has(event.kind) && !changes.has(event.kind)
          && !closedKinds.has(event.kind) && event.kind !== 'COUNTER_INCREASED') continue;
      cycle = [];
      cycles.push(cycle);
      last = cycle;
    }
    if (key) known.set(key,cycle);
    if (ordinal) known.set(ordinal,cycle);
    if (event.event_id) byEvent.set(event.event_id,cycle);
    cycle.push(event);
  }
  return cycles;
}

function cycleSummary(events: Json[], plotOnly: boolean, recording: boolean, live: boolean, finished?: number): ProcessCycle {
  const first = events.find(cycleStart);
  const last = events.find(cycleEnd);
  const evidence = last?.evidence ?? {};
  const start = stamp(first?.evidence?.cycle_entered_at_utc) ?? stamp(evidence.cycle_entered_at_utc)
    ?? stamp(first?.occurred_at_utc) ?? stamp(first?.observed_at_utc);
  const active = live && !!first && !last;
  const end = stamp(evidence.cycle_ended_at_utc) ?? stamp(last?.occurred_at_utc) ?? stamp(last?.observed_at_utc)
    ?? (!last && !active ? finished : undefined);
  const occurrences: Occurrence[] = [];
  const byId = new Map<string,Occurrence>();
  let measured = '', count = 0;
  for (const event of events) {
    if (plotOnly) break;
    const v = event.evidence ?? {};
    // Linked failures and acknowledgements can carry a copy of the original sample.
    if (event.kind === 'ALARM_ACKNOWLEDGED' || event.kind === 'RULE_FAILED' && byId.has(event.related_event_id)) continue;
    const value = reading(event);
    const trigger = isTrigger(event);
    const change = changes.has(event.kind) || (recording && trigger && v.previous_value != null && v.current_value != null);
    if (change) count++;
    if (value && (!recording || change)) measured = value;
    if (trigger) {
      const occurrence = { kind: event.kind, start: stamp(event.started_at_utc) ?? eventTime(event),
        recovered: stamp(event.recovered_at_utc), measured: value, ongoing: openedKinds.has(event.kind) };
      occurrences.push(occurrence);
      if (event.event_id) byId.set(event.event_id,occurrence);
    } else if (closedKinds.has(event.kind)) {
      const previous = event.related_event_id ? byId.get(event.related_event_id)
        : occurrences.slice().reverse().find(o=>o.ongoing && o.recovered == null &&
          o.kind.split('_')[0] === event.kind.split('_')[0]);
      if (previous) {
        previous.recovered = stamp(event.recovered_at_utc) ?? eventTime(event);
        previous.recoveredValue = value;
      }
    }
  }
  const alarm = !plotOnly && (!!occurrences.length || ['FAIL','ABNORMAL_ACTIVE'].includes(evidence.result));
  const state = last ? plotOnly ? '区间结束' : incompleteMonitorReason(evidence) || results[evidence.result] || (recording ? '已记录' : '已结束')
    : active ? plotOnly ? '绘图中' : recording ? '记录中' : '判读中'
    : alarm ? '已触发异常' : plotOnly ? '区间结束' : '未完成';
  return {events,start,end,active,alarm,measured,occurrences,state,changes:count};
}

export function archivePlotItem(row:ProcessRow,cycle:ProcessCycle,mode:CurveMode) {
  if (cycle.start == null || cycle.end == null || cycle.end < cycle.start) throw Error('此区间缺少有效的起止时间。');
  // Use the same inputs, RAW handling and calculations as the report, but
  // constrain the historical query to this interval, without report padding.
  const events = cycle.events.map(e=>({...e,rule_id:row.rule.id,cycle_id:'selected',session_id:'selected'}));
  const [item] = monitorReportItems(events,{rules:[{...row.rule.raw,rule_id:row.rule.id,report:row.rule.report}],
    finishedAtUtc:new Date(cycle.end).toISOString()});
  if (!item?.variables.length) throw Error('此区间未保存可绘制的遥测变量。');
  return {...item,startNs:String(BigInt(cycle.start)*1000000n),endNs:String(BigInt(cycle.end)*1000000n),
    options:{...item.options,beforeSec:0,afterSec:0,showCommands:false,curveMode:mode}};
}

export function processRows(rules:MonitorRule[], events:Json[], status:string, finishedAtUtc?:unknown): ProcessRow[] {
  const groups = new Map<string,Json[]>();
  const known = new Map(rules.map(rule=>[rule.id,rule]));
  for (const event of events) {
    const id = eventRule(event);
    if (!id) continue;
    if (!groups.has(id)) groups.set(id,[]);
    groups.get(id)!.push(event);
    // Older archives may have events but no frozen rule section.
    if (!known.has(id)) {
      const e = event.evidence ?? {};
      const raw = {rule_id:id,name:event.rule_name || id,assertion:{criteria:e.criteria ?? []},
        judgement_interval:{requirement:e.record_mode || e.requirement || (event.kind === 'EVENT_STARTED' ? 'RECORD_CHANGES' : '')}};
      known.set(id,summarizeMonitoringRules({profile:{groups:[{rules:[raw]}]}})[0]);
    }
  }
  return [...known.values()].map(rule => {
    const rows = groups.get(rule.id) ?? [];
    const criteria = list(asJson(rule.raw.assertion).criteria);
    const plotOnly = rule.requirement === 'PLOT_ONLY';
    const recording = !plotOnly && (rule.requirement === 'RECORD_CHANGES' || criteria.some(c=>c.content_type==='CHANGE_EVENT'));
    const intervals = splitCycles(rows);
    const cycles = intervals.map((events,i)=>cycleSummary(events,plotOnly,recording,
      i===intervals.length-1 && rule.enabled && isLive(status), i===intervals.length-1 && !isLive(status) ? stamp(finishedAtUtc) : undefined));
    const latest = cycles.at(-1);
    const {start,end,active=false,measured=''} = latest ?? {};
    const alarm = cycles.some(c=>c.alarm);
    const occurrences = cycles.reduce((n,c)=>n+c.occurrences.length,0);
    const count = cycles.reduce((n,c)=>n+c.changes,0);
    const state = !rule.enabled ? '未启用' : latest?.state ?? (isLive(status) ? '等待触发' : '未触发');
    const {report} = rule;
    const automatic = rule.enabled && start != null && report.include !== false &&
      (plotOnly || report.plot === 'always' || (report.plot !== 'never' && !!latest?.alarm));
    const refs = [...variablesFor(criteria),...(plotOnly ? [] : report.variables ?? [])].filter(v=>v.telemetryId);
    const variables = [...new Map(refs.map(v=>[variableKey(v),v])).values()];
    return {rule,criteria,events:rows,start,end,active,state,cycle:cycles.length,cycles,occurrences,plotOnly,recording,changes:count,alarm,measured,automatic,variables,
      thresholds:plotOnly || recording || report.showThresholds===false ? [] : thresholdsFor(criteria)};
  });
}
