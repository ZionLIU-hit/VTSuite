import { curveCriteria } from '../../vtsuite-library-ui/src/criterion-curves.js';
import type { ReportCalculation, ReportItem, ReportRun, ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';
import { criteriaSummary, methods, modes, type Json } from './model.js';
import type { MonitorController } from './controller.js';
import type { VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';

function ns(...times: unknown[]): string | undefined {
  for (const time of times) {
    if (typeof time !== 'string' || !time) continue;
    const ms = Date.parse(time);
    if (Number.isFinite(ms)) return String(BigInt(ms) * 1_000_000n);
  }
}

export function variablesFor(criteria: Json[]): ReportVariable[] {
  const found = new Map<string, ReportVariable>();
  for (const c of criteria) {
    const ids = c.calculation?.telemetry_ids ?? (c.telemetry_id ? [c.telemetry_id] : []);
    for (const telemetryId of ids) {
      const fields = c.telemetry_definition_snapshot?.dependencies?.find((d: Json) => d.telemetry_id === telemetryId)?.fields;
      const binding = fields?.packetBindings?.[0];
      // With a frozen protocol, source_id describes sample transport (e.g.
      // offline), not a protocol source. Unbound IDs must resolve uniquely.
      const sourceId = binding?.sourceId || fields?.sourceIds?.[0] || (!fields && !c.calculation && c.source_id) || undefined;
      const packetId = binding?.packetId || undefined;
      found.set(JSON.stringify([sourceId, packetId, telemetryId]), {telemetryId,
        name: c.calculation ? telemetryId : c.telemetry_name || telemetryId, sourceId, packetId, unit: fields?.unit});
    }
  }
  return [...found.values()];
}

export function thresholdsFor(criteria: Json[]): number[] {
  if (criteria.length !== 1) return [];
  const c = criteria[0];
  if (c.calculation || c.value_source === 'RAW' || c.content_type === 'CHANGE_EVENT'
    || c.op === 'counter_delta' || c.op === 'counter_increment' || c.target_configured === false) return [];
  if (c.op === 'between' || c.op === 'outside') return [c.lower, c.upper].filter(Number.isFinite);
  if (!Number.isFinite(c.value)) return [];
  const tolerance = Math.max(c.absolute_tolerance ?? 0, Math.abs(c.value) * (c.relative_tolerance ?? 0));
  return tolerance ? [c.value - tolerance, c.value + tolerance] : [c.value];
}

type Cycle = {ruleId: string; started?: Json; ended?: Json; violation?: Json; changes: number};
const reasons: Json = {USER_ABORTED: '人工停止', SESSION_STOPPED: '监视停止', NO_VALID_JUDGEMENT: '无有效样本',
  SESSION_END_UNSATISFIED: '结束前未达标', DURATION_EXPIRED: '判读时间已到', END_CONDITION_REACHED: '已满足结束条件'};

// The embedded engine owns the verdict. Never infer a pass from the last
// reading, a recovered alarm, or a missing cycle end in an older archive.
export function incompleteMonitorReason(evidence:Json):string {
  if (evidence.result === 'INTERRUPTED') return '异常中断';
  if (evidence.result === 'STOPPED') return evidence.cycle_end_reason === 'OPERATOR_STOPPED' ||
    evidence.cycle_end_reason === 'USER_ABORTED' ? '人工停止' : '监视停止';
  if (evidence.result === 'INDETERMINATE') return evidence.interval_started === false ? '未进入判读区间' : '无有效判读数据';
  return '';
}

function cycleItem(id: string, cycle: Cycle, rule: Json, sessionEnd?: string, testing = false): ReportItem {
  const {started, ended, violation} = cycle;
  const event = ended ?? started ?? violation ?? {};
  const evidence = event.evidence ?? {};
  // Event rows contain the samples, but their packet bindings can be present only in the frozen rule.
  const frozen: Json[] = rule.assertion?.criteria ?? [];
  const samples: Json[] = evidence.criteria?.length ? evidence.criteria : started?.evidence?.criteria ?? [];
  const criteria: Json[] = samples.length ? samples.map(c => {
    const definition = frozen.find(d => c.criterion_id ? d.criterion_id === c.criterion_id : c.telemetry_id && d.telemetry_id === c.telemetry_id);
    return {...definition, ...c, telemetry_definition_snapshot: c.telemetry_definition_snapshot ?? definition?.telemetry_definition_snapshot};
  }) : frozen;
  const mode = evidence.requirement || rule.judgement_interval?.requirement;
  if (mode==='PLOT_ONLY' || evidence.record_mode==='PLOT_ONLY' || rule.judgement_interval?.requirement==='PLOT_ONLY') {
    const variables = variablesFor(frozen.length ? frozen : criteria);
    const settings = rule.report ?? event.report ?? {};
    const startNs = ns(evidence.cycle_entered_at_utc, started?.occurred_at_utc, evidence.cycle_start_observed_at_utc);
    const endNs = ns(evidence.cycle_ended_at_utc, ended?.occurred_at_utc, sessionEnd);
    const index = event.cycle_index || evidence.cycle_index;
    const warning = rule.enabled===false ? '未启用' : !startNs ? '未进入绘图区间'
      : !endNs ? '缺少绘图结束时间' : !variables.length ? '没有可绘制的变量' : undefined;
    return {id, name:(event.rule_name || rule.name || cycle.ruleId)+(index>1 ? '（第 '+index+' 次）' : ''),
      ...(testing ? {ruleId:cycle.ruleId,ruleGroup:[rule.sourceName || event.profile_name,rule.groupName].filter(Boolean).join(' / ')} : {}),
      plotOnly:true, verdict:'INFO', requirement:variables.map(v=>v.name || v.telemetryId).join('、'), actual:'',
      startNs,endNs,variables,directVariables:variables,thresholds:[],selected:rule.enabled!==false,plot:!warning,warning,
      options:{title:settings.title,include:true,plot:'always',beforeSec:0,afterSec:0,showThresholds:false,
        showWindow:false,showCommands:false,plotLayout:settings.plotLayout==='overlay'?'overlay':'separate',
        stepIds:Array.isArray(settings.stepIds)?settings.stepIds:[]}};
  }
  const record = mode === 'RECORD_CHANGES' || evidence.content_type === 'CHANGE_EVENT' || evidence.record_mode === 'RECORD_CHANGES';
  const result = evidence.result || (record && ended ? 'RECORDED' : '');
  // Alarms and changes annotate their cycle, and are never additional judgements.
  const verdict = result === 'PASS' || result === 'FAIL' ? result :
    ['ENDED','ABNORMAL_ACTIVE','RECORDED'].includes(result) ? 'INFO' : 'INCOMPLETE';
  const options = rule.report ?? event.report;
  const abnormal = verdict === 'FAIL' || !!violation || result === 'ABNORMAL_ACTIVE';
  // Explicit choices and recording-only rules take precedence over defaults.
  const selected = options?.include ?? (!testing || abnormal || verdict === 'INCOMPLETE' || record || options?.plot === 'always');
  const startNs = ns(evidence.cycle_entered_at_utc, started?.occurred_at_utc, evidence.cycle_start_observed_at_utc);
  const endNs = ns(evidence.cycle_ended_at_utc, ended?.occurred_at_utc, sessionEnd);
  const modeName = modes.find(entry => entry[0] === mode)?.[1] ?? '';
  const required = evidence.timing?.continuous_required_ms ?? rule.timing?.continuous_satisfaction_ms;
  const elapsed = evidence.timing?.continuous_elapsed_ms;
  const requirement = [modeName, criteria.map(c => record ? c.telemetry_name || c.telemetry_id : criteriaSummary(c))
    .join((evidence.assertion_logic ?? rule.assertion?.logic) === 'OR' ? ' 或 ' : ' 且 '),
    required > 0 ? '连续满足 ' + required / 1000 + ' s' : '',
    mode === 'HOLD' && (evidence.alarm_direction ?? rule.alarm_direction) === 'WHEN_TRUE' ? '满足时触发' : '']
    .filter(Boolean).join('，') || '未保存判据';
  const readings = (values: Json[]) => values.map(c => {
    const sample = c.actual_display ?? c.actual_value;
    const label = c.calculation?.telemetry_ids?.length
      ? (methods.find(([method]) => method === c.calculation.method)?.[1] || c.calculation.method || '计算')
        + '(' + c.calculation.telemetry_ids.join(',') + ')'
      : c.telemetry_id || c.telemetry_name || c.criterion_id;
    const counter = c.op === 'counter_increment' || c.op === 'counter_delta';
    const unit = c.calculation || counter || c.value_source === 'RAW' ? '' : variablesFor([c])[0]?.unit;
    const valid = sample != null && sample !== '' && c.has_valid_sample !== false && !['—','数据无效','无法判定'].includes(sample);
    const value = valid ? String(sample) + (unit && !String(sample).endsWith(unit) ? ' ' + unit : '') : '—';
    if (!valid && criteria.length === 1) return '—';
    return label ? (counter ? 'Δ' : '') + label + '=' + value : value;
  }).join('，') || '—';
  const measured = record ? '变化次数=' + cycle.changes : readings(criteria);
  const alarmSamples: Json[] = violation?.evidence?.criteria ?? [];
  const firstAlarm = testing && mode === 'HOLD' && verdict === 'FAIL' && alarmSamples.length
    ? readings(alarmSamples) : '';
  const detail = firstAlarm && firstAlarm !== measured ? '首次告警 ' + firstAlarm + '，结束时 ' + measured : measured;
  const incomplete = testing ? incompleteMonitorReason(evidence) : '';
  const actual = testing ? [detail === '—' && incomplete ? '' : detail, incomplete].filter(Boolean).join('，') : [measured,
    elapsed != null ? '连续满足 ' + elapsed / 1000 + ' s' : '',
    result === 'ABNORMAL_ACTIVE' ? '结束时仍有异常' : result === 'ENDED' ? '监视区间结束' : '',
    violation && mode === 'HOLD' ? '区间内触发异常' : '',
    !ended ? '未记录周期结束' : reasons[evidence.cycle_end_reason], evidence.indeterminate_reason_text]
    .filter(Boolean).join('，') || '无实测记录';
  const index = event.cycle_index || evidence.cycle_index;
  // A short-circuited judgement can omit operands from its event. Plot every
  // frozen criterion, keeping the event samples solely for the measured text.
  const plotted = frozen.length ? frozen.map(d => {
    const sample = criteria.find(c => d.criterion_id ? d.criterion_id === c.criterion_id :
      d.telemetry_id && d.telemetry_id === c.telemetry_id);
    return {...sample, ...d};
  }) : criteria;
  const context = [rule.judgement_interval?.start,rule.judgement_interval?.end]
    .flatMap(boundary=>boundary?.type==='CONDITION'?boundary.criteria??[]:[]);
  const variables = variablesFor([...plotted,...context]);
  const directVariables = variablesFor([...plotted.filter(c => !c.calculation),...context]);
  const rawVariables = variablesFor(plotted.filter(c => !c.calculation && c.value_source === 'RAW'));
  const calculations: ReportCalculation[] = plotted.flatMap(c => {
    if (!c.calculation || c.value_source === 'RAW') return [];
    const [criterion] = curveCriteria([c]);
    if (!criterion) return [];
    const {method, telemetry_ids, maximum_skew_ms} = criterion.calculation;
    return [{method, inputs:variablesFor([c]), maxSkewMs:maximum_skew_ms,
      maximumDataAgeMs:rule.timing?.maximum_data_age_ms, criterion,
      label:(methods.find(([key]) => key === method)?.[1] || method) + '(' + telemetry_ids.join(', ') + ')'}];
  });
  const plot = selected && (options?.plot === 'always' || (options?.plot !== 'never' && abnormal));
  return {id, name: (event.rule_name || rule.name || cycle.ruleId) + (index > 1 ? '（第 ' + index + ' 次）' : ''),
    ...(testing ? {ruleId:cycle.ruleId, ruleGroup:[rule.sourceName || event.profile_name, rule.groupName].filter(Boolean).join(' / ')} : {}),
    verdict, startNs, endNs, variables, requirement, actual, options, selected, plot,
    ...(testing && abnormal ? {processAlert:true, ...(verdict !== 'FAIL'
      ? {warning:result === 'ABNORMAL_ACTIVE' ? '区间结束时仍有异常' : '区间内曾触发异常'} : {})} : {}),
    directVariables, ...(rawVariables.length ? {rawVariables} : {}), ...(calculations.length ? {calculations} : {}),
    thresholds: record ? [] : thresholdsFor(plotted),
    violationNs: ns(violation?.observed_at_utc, violation?.occurred_at_utc)};
}

class MonitorSummary {
  private cycles = new Map<string, Cycle>();
  private rules = new Map<string, Json>();
  private encountered = new Set<string>();
  readonly anomalies: string[] = [];
  databasePath?: string;
  count = 0;

  constructor(private session?: Json) {
    const rules = session?.profile?.groups?.flatMap((g: Json) => g.rules) ?? session?.rules ?? [];
    for (const rule of rules) this.rules.set(rule.rule_id, rule);
  }

  add(event: Json) {
    this.count++;
    this.databasePath ||= event.recording_context?.databasePath;
    const ruleId = event.rule_id || event.monitor_id || event.evidence?.rule_id;
    if (!ruleId) return;
    const key = [event.session_id || event.test_monitor_id || event.vtp_context?.test_monitor_id, ruleId,
      event.cycle_id || event.evidence?.cycle_id || event.cycle_index || event.evidence?.cycle_index || 0].join('/');
    const cycle: Cycle = this.cycles.get(key) ?? {ruleId, changes: 0};
    switch (event.kind) {
      case 'JUDGEMENT_CYCLE_STARTED': case 'EVENT_STARTED':
        cycle.started ??= event;
        break;
      case 'JUDGEMENT_CYCLE_ENDED': case 'EVENT_ENDED': case 'RULE_INCOMPLETE':
        cycle.ended = event;
        break;
      case 'ALARM_STARTED': case 'ALARM_OCCURRED': case 'VIOLATION_LOGGED': case 'VIOLATION_STARTED':
      case 'PROMPT_STARTED': case 'PROMPT_OCCURRED':
        if (!cycle.violation) this.anomalies.push([event.rule_name || ruleId, '触发异常', event.observed_at_utc || event.occurred_at_utc].filter(Boolean).join(' · '));
        cycle.violation ??= event;
        break;
      case 'TELEMETRY_VALUE_CHANGED': case 'TELEMETRY_STATE_CHANGED':
        cycle.changes++;
        break;
      default: return;
    }
    this.cycles.set(key, cycle);
  }

  items() {
    const result: ReportItem[] = [];
    const testing = this.session?.testing === true;
    for (const [key, cycle] of this.cycles) {
      if (!cycle.started && !cycle.ended && !(testing && cycle.violation)) continue;
      this.encountered.add(cycle.ruleId);
      result.push(cycleItem(key, cycle, this.rules.get(cycle.ruleId) ?? {}, this.session?.ended_at, testing));
    }
    for (const [id, rule] of this.rules) {
      if (this.encountered.has(id)) continue;
      const item = cycleItem(id, {ruleId:id, changes:0}, rule, undefined, testing);
      if (item.plotOnly) { result.push(item); continue; }
      result.push({...item, name: rule.name || rule.rule_name || id, plot: false,
        verdict: rule.enabled === false ? 'SKIPPED' : 'INCOMPLETE',
        selected: item.selected && (!testing || rule.enabled !== false),
        actual: testing ? '—' : rule.enabled === false ? '未启用' : '未进入判读区间或无周期记录',
        ...(testing ? {warning: rule.enabled === false ? '未启用' : '未进入判读区间或无周期记录'} : {})});
    }
    return result;
  }
}

export function monitorReportItems(events: Json[], archive?: {rules: Json[]; startedAtUtc?: string; finishedAtUtc?: string}): ReportItem[] {
  const summary = new MonitorSummary(archive && {testing:true, rules:archive.rules, ended_at:archive.finishedAtUtc});
  events.forEach(event => summary.add(event));
  const items = summary.items();
  if (!archive) return items;
  const order = new Map(archive.rules.map((rule, index) => [rule.rule_id, index]));
  const startNs = ns(archive.startedAtUtc), endNs = ns(archive.finishedAtUtc);
  for (const item of items) {
    if (item.plotOnly || item.verdict === 'SKIPPED' || item.startNs && item.endNs || !startNs || !endNs) continue;
    // Never report the run's time range as an observed judgement cycle.
    Object.assign(item, {startNs, endNs, runTime:true, plot:false, warning:'无完整判读时段，曲线仅供参考，采用整次运行时段。'});
  }
  return items.sort((a,b) => (order.get(a.ruleId) ?? order.size) - (order.get(b.ruleId) ?? order.size));
}

/** Read the archive sequentially, retaining only cycle boundaries and first violations. */
export async function readMonitorReport(c: Pick<MonitorController, 'request'> & {getSnapshot(): {modelId:string}}, modelId: string, profileId: string, sessionId: string): Promise<ReportRun> {
  const args = {profileId, sessionId};
  const {session} = await c.request('sessions', args, modelId);
  if (!session || session.session_id !== sessionId || session.profile_id !== profileId)
    throw new Error('未找到对应的监视档案。');
  if (['RUNNING','PAUSED'].includes(session.state)) throw new Error('请在监视结束后查看本次报告。');
  const summary = new MonitorSummary(session);
  let reportCursor = '0';
  do {
    if (c.getSnapshot().modelId !== modelId) throw new Error('已切换型号，取消本次报告。');
    const {events,nextCursor} = await c.request('events',{...args,reportCursor},modelId);
    for (const event of events) {
      if (event.session_id !== sessionId || event.profile_id !== profileId) throw new Error('监视档案与会话不符。');
      summary.add(event);
    }
    if (nextCursor && BigInt(nextCursor) <= BigInt(reportCursor)) throw new Error('监视档案分页异常。');
    reportCursor = nextCursor;
  } while (reportCursor);
  if (summary.count < session.event_count) summary.anomalies.push('存档事件不完整，部分判读结果可能缺失。');
  if (!session.profile) summary.anomalies.push('旧档案未保存准则快照，按本次事件中的判据汇总。');
  return {modelId,runId:sessionId,name:session.profile_name || '独立监视',kind:'monitoring',status:session.state,
    startedAtUtc:session.started_at,finishedAtUtc:session.ended_at,databasePath:summary.databasePath,
    mode:'独立监视',commands:[],items:summary.items(),anomalies:summary.anomalies};
}


/** The monitor plugin stays mounted when another panel is active. Observe transitions
 * here rather than depending on a component or exporting old sessions at startup. */
export function monitorReports(w: VTSuiteWorkbench, selected:()=>string) {
  const {library} = w, links = w.links ?? w;
  return new MonitorCompletions(async (modelId,profileId,sessionId)=>{
    const current = () => library.isPanelOwner('vtsuite-monitoring') && selected() === modelId;
    if (!current() || !links.monitoringReport) return;
    const enabled = links.autoReportEnabled ? await links.autoReportEnabled() : w.report?.policy() === 'auto';
    if (!enabled || !current()) return;
    try {
      await links.monitoringReport(modelId,profileId,sessionId,true);
    } catch (error) {
      if (current()) library.windowNotify?.('自动报告未生成，可从历史记录重试。' +
        (error instanceof Error ? error.message : String(error)),true);
    }
  });
}

export class MonitorCompletions {
  private active = new Map<string, Map<string, string>>();
  private checking = false;
  constructor(private completed: (modelId: string, profileId: string, sessionId: string) => void) {}

  observe(modelId:string, runtime:Json) {
    if (!runtime.profileId || !runtime.sessionId) return;
    const profiles = this.active.get(modelId) ?? new Map<string,string>();
    if (!this.active.has(modelId)) this.active.set(modelId,profiles);
    if (runtime.state === 'RUNNING' || runtime.state === 'PAUSED') profiles.set(runtime.profileId,runtime.sessionId);
    if (runtime.state === 'STOPPED' && profiles.get(runtime.profileId) === runtime.sessionId) {
      profiles.delete(runtime.profileId);
      this.completed(modelId,runtime.profileId,runtime.sessionId);
    }
  }

  async checkBackground(c:MonitorController) {
    const {modelId}=c.getSnapshot();
    if (this.checking || !modelId) return;
    this.checking = true;
    try {
      for (const profileId of this.active.get(modelId)?.keys() ?? []) {
        if (c.getSnapshot().modelId !== modelId) break;
        if (!c.watching(profileId)) {
          // A transient read failure must not consume the pending completion.
          await c.request('status',{profileId},modelId).catch(() => {});
        }
      }
    } finally { this.checking = false; }
  }
}
