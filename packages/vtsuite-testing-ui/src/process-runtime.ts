import { asJson, isLive, type Call, type Run } from './model.js';
import { summarizeMonitoringRules, type MonitorRule } from './companion-monitoring.js';
import type { Json } from '../../vtsuite-monitoring/src/model.js';
import { variablesFor, thresholdsFor } from '../../vtsuite-monitoring/src/report-items.js';
import type { ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';

export type RuleSet = {rules: MonitorRule[]; events?: Json[]; stepGroups?:Record<string,string>; version?: string; resourceId?: string};
export type ProcessRow = {
  rule: MonitorRule; events: Json[]; start?: number; end?: number; plotOnly: boolean; recording: boolean; changes: number;
  alarm: boolean; state: string; measured: string; variables: ReportVariable[]; thresholds: number[];
  criteria:Json[]; active: boolean; automatic: boolean; cycle: number;
};
export const variableKey = (v:ReportVariable) => JSON.stringify([v.sourceId || '',v.packetId || '',v.telemetryId]);
export const eventRule = (e: Json) => String(e.rule_id || e.monitor_id || e.ruleId || e.evidence?.rule_id || '');
const list = (v: unknown): Json[] => Array.isArray(v) ? v : [];

export async function loadRuleSet(call: Call, run: Run, archived: boolean, signal: AbortSignal): Promise<RuleSet> {
  if (!archived) {
    const {specificationId,publicationRevision} = run;
    if (!specificationId || publicationRevision == null) return {rules:[]};
    const {publication:p} = await call<{publication:Json}>('test.publish.get',{specificationId,publicationRevision,viewOnly:true});
    if (p.specification_id !== specificationId || p.publication_revision !== publicationRevision)
      throw Error('发布版本与当前运行不一致。');
    const original = p.specification?.monitoring_snapshot ?? {};
    const snapshot = {...original,...p.monitoring_snapshot};
    const stepGroups = Object.fromEntries(list(p.specification?.steps).flatMap(s=>
      typeof s.step_id==='string' && typeof s.step_group?.name==='string' ? [[s.step_id,s.step_group.name]] : []));
    return {rules:summarizeMonitoringRules(snapshot),stepGroups,version:snapshot.profile?.telemetry_protocol?.version,
      resourceId:p.dependency_fingerprint?.tm_protocol_resource_id};
  }
  // Supporting sections of record.get are truncated. Read both authoritative sections to completion.
  let hash: string | undefined;
  let reports: Json = {};
  async function read(section: 'monitorRules'|'monitorEvents') {
    const items: Json[] = [];
    for (;;) {
      signal.throwIfAborted();
      const page = await call<Json>('test.record.get',{runId:run.runId,section,offset:items.length,limit:100});
      if (page.summary?.runId !== run.runId || !page.evidenceSha256 || hash && page.evidenceSha256 !== hash)
        throw Error('运行档案已变化，请重新读取。');
      hash = page.evidenceSha256;
      reports = page.reportByRule ?? reports;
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
  return {events,rules:summarizeMonitoringRules({profile:{groups:[{rules}]},sourceByRule,reportByRule:reports})};
}

const alarms = new Set(['ALARM_STARTED','ALARM_OCCURRED','RULE_FAILED','VIOLATION_STARTED','VIOLATION_LOGGED','PROMPT_STARTED','PROMPT_OCCURRED']);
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
    let start: number | undefined, end: number | undefined, alarm = false, cycle = 0, count = 0, measured = '', result = '', opened = false;
    for (const e of rows) {
      const v = e.evidence ?? {};
      if (e.kind === 'JUDGEMENT_CYCLE_STARTED' || e.kind === 'EVENT_STARTED') {
        start = stamp(v.cycle_entered_at_utc ?? e.occurred_at_utc ?? e.observed_at_utc);
        end = undefined; opened = true; result = ''; alarm = false; measured = ''; cycle++;
      }
      if (!plotOnly && alarms.has(e.kind)) alarm = true;
      if (!plotOnly && (changes.has(e.kind) || (recording && v.previous_value != null && v.current_value != null))) { count++; measured = changeText(e); }
      if (e.kind === 'JUDGEMENT_CYCLE_ENDED' || e.kind === 'EVENT_ENDED') {
        start ??= stamp(v.cycle_entered_at_utc);
        end = stamp(v.cycle_ended_at_utc ?? e.occurred_at_utc ?? e.observed_at_utc);
        opened = false;
        result = plotOnly ? '区间结束' : results[v.result] || (recording ? '已记录' : '已结束');
        if (!plotOnly && (v.result === 'FAIL' || v.result === 'ABNORMAL_ACTIVE')) alarm = true;
      }
      if (!plotOnly && !recording && v.criteria?.length) {
        const readings = list(v.criteria).flatMap(c => {
          const actual = c.actual_display ?? c.actual_value;
          return actual != null && c.has_valid_sample !== false ? [(c.telemetry_id || c.telemetry_name || '计算值')+'='+actual] : [];
        });
        if (readings.length) measured = readings.join('，');
      }
    }
    if (opened && !isLive(status)) end = stamp(finishedAtUtc);
    const active = rule.enabled && isLive(status) && opened;
    const state = !rule.enabled ? '未启用' : result || (active ? plotOnly ? '绘图中' : recording ? '记录中' : '判读中'
      : alarm ? '已触发异常' : isLive(status) ? '等待触发' : opened ? (plotOnly ? '区间结束' : '未完成') : '未触发');
    const {report} = rule;
    const automatic = rule.enabled && start != null && report.include !== false &&
      (plotOnly || report.plot === 'always' || (report.plot !== 'never' && alarm));
    const refs = [...variablesFor(criteria),...(plotOnly ? [] : report.variables ?? [])].filter(v=>v.telemetryId);
    const variables = [...new Map(refs.map(v=>[variableKey(v),v])).values()];
    return {rule,criteria,events:rows,start,end,active,state,cycle,plotOnly,recording,changes:count,alarm,measured,automatic,variables,
      thresholds:plotOnly || recording || report.showThresholds===false ? [] : thresholdsFor(criteria)};
  });
}
