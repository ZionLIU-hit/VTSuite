import type { ReportItem, ReportRun, ReportVariable, ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import { describeEnd } from './end-strategy.js';
import { describePhaseBoundary, phaseDisplayName, type TestPhase } from './model.js';
import { monitorReportItems } from '../../vtsuite-monitoring/src/report-items.js';
import { evidenceIdentity, normalizeHistoryEvidence, statusLabels, type Call, type Dispatch, type Expectation } from './model.js';
import { formatDuration } from './duration.js';
import { describeExpectation, summarizeDispatch } from './review-text.js';
import { readRunMetaStore } from './run-meta.js';

type Row = Record<string, any>;
const array = (v: unknown): Row[] => Array.isArray(v) ? v.filter(item => item && typeof item === 'object') : [];
const ns = (date?: string) => date && Number.isFinite(Date.parse(date)) ? String(BigInt(Date.parse(date)) * 1000000n) : undefined;
const seconds = (ms: number) => String(ms / 1000) + ' s';

function thresholds(atoms: Row[]) {
  if (atoms.length !== 1) return;
  const a = atoms[0];
  if (a.value_source === 'RAW' || a.expression || !a.op || /^(counter|enum)/.test(a.op)) return;
  const valid = (v: unknown) => (typeof v === 'number' || typeof v === 'string' && v.trim()) && Number.isFinite(Number(v));
  if (['between','outside'].includes(a.op)) return valid(a.lower) && valid(a.upper) ? [+a.lower,+a.upper] : undefined;
  if (!valid(a.value)) return;
  const value = +a.value;
  if (a.op.startsWith('approximately_')) {
    const tolerance = (a.tolerance_mode === 'percentage' ? 0 : +a.absolute_tolerance)
      + (a.tolerance_mode === 'absolute' ? 0 : Math.abs(value) * +a.relative_tolerance);
    return Number.isFinite(tolerance) ? [value - tolerance, value + tolerance] : undefined;
  }
  return a.op.startsWith('abs_') ? [-value, value] : [value];
}

function samples(atoms: Row[], diagnostics: unknown) {
  const variables = new Map<string,ReportVariable>();
  const values = new Map<string,{sourceId:string; packetId:string; id:string; value:string; time:bigint}>();
  const collect = (entry: any) => {
    if (!entry || typeof entry !== 'object') return;
    if (Array.isArray(entry)) { entry.forEach(collect); return; }
    const ref = entry.telemetry_ref;
    const fields = evidenceIdentity(typeof ref === 'object' && ref ? ref
      : typeof ref === 'string' ? {...entry, reference:ref, telemetry_id:ref} : entry);
    if (fields.telemetryId) {
      const qualified = /^([^/]+)\/([^/]*)\/(.+)$/.exec(fields.telemetryId);
      if (qualified && (!fields.sourceId || fields.sourceId === qualified[1]) && (!fields.packetId || fields.packetId === qualified[2])) {
        fields.sourceId = qualified[1];
        fields.packetId = qualified[2];
        fields.telemetryId = qualified[3];
      }
      const key = JSON.stringify([fields.sourceId,fields.packetId,fields.telemetryId]);
      const name = [entry.telemetryName, variables.get(key)?.name, entry.telemetry_name, ref?.name]
        .find(value => typeof value === 'string' && value.trim() && value !== fields.telemetryId);
      variables.set(key, { ...fields, telemetryId: fields.telemetryId, ...(name ? {name} : {}) });
      if (/^[1-9]\d*$/.test(String(entry.receive_time_ns)) && entry.value != null && typeof entry.value !== 'object') {
        const time = BigInt(entry.receive_time_ns);
        if (time >= (values.get(key)?.time ?? 0n)) values.set(key, {sourceId: fields.sourceId ?? '', packetId: fields.packetId ?? '', id: fields.telemetryId, value: String(entry.value), time});
      }
    }
    for (const [key, child] of Object.entries(entry)) if (!['report','telemetry_ref','identity'].includes(key)) collect(child);
  };
  collect(atoms);
  collect(normalizeHistoryEvidence(diagnostics));
  const all = [...variables.values()];
  const bindings = new Map<string, number>();
  const names = new Map<string, string>();
  for (const v of all) {
    if (v.packetId || v.sourceId) bindings.set(v.telemetryId, (bindings.get(v.telemetryId) ?? 0) + 1);
    else if (v.name) names.set(v.telemetryId, v.name);
  }
  const resolved = all.filter(v => v.packetId || v.sourceId || !bindings.has(v.telemetryId));
  for (const v of resolved) {
    if (!v.name && bindings.get(v.telemetryId) === 1 && names.has(v.telemetryId)) v.name = names.get(v.telemetryId);
  }
  return { variables: resolved, values };
}

function describeTrigger(dispatch?: Dispatch, branches?: Row[]) {
  if (branches?.length && (!dispatch || (dispatch.mode ?? 'IMMEDIATE') === 'IMMEDIATE')) return '等待分支条件满足';
  const summary = summarizeDispatch(dispatch);
  if (dispatch?.mode !== 'CONDITION') return summary;
  const criteria = describeExpectation(dispatch.criteria_group);
  if (!criteria.length) return summary;
  const anchor = dispatch.anchor ?? 'TEST_STARTED';
  const delay = dispatch.delay_ms ?? 0;
  const start = anchor === 'ANCHOR_T0' ? 'T0' : anchor === 'ANCHOR_F0' ? 'F0' : anchor === 'ANCHOR_PHASE' ? '本阶段进入'
    : anchor === 'PREVIOUS_STEP' ? '上一步结束' : anchor === 'STEP_STARTED' ? '本步开始' : '测试开始';
  const prefix = delay ? start + '后 ' + formatDuration(delay) : anchor.startsWith('ANCHOR_') ? start + ' 时刻' : '';
  const after = dispatch.after_condition_delay_ms ? '再延时 ' + formatDuration(dispatch.after_condition_delay_ms) : '';
  return [prefix, '条件：' + criteria.join('；'), after].filter(Boolean).join('，');
}

function stepOutcome(step: Row, stopped: boolean) {
  if (stopped && (step.status === 'NOT_RUN' || step.status === 'STOPPED')) {
    if (['DISPATCH','TRIGGER','WAITING_TRIGGER'].includes(step.phase)) return '等待触发时停止，未进入结果判读';
    if (['WAIT_COMMAND','WAITING_COMMAND'].includes(step.phase)) return '等待指令时停止，未进入结果判读';
    if (!step.startedAtUtc) return '运行已停止，未执行此步';
    return '运行已停止，未记录判读结果';
  }
  return statusLabels[step.status] ?? step.status ?? '未判读';
}

export function stepReportItem(step: Row, index: number, stopped = false): ReportItem {
  const j = step.judgement;
  const group = j?.criteria ?? step.expectation ?? {};
  const atoms = group.atoms?.length ? group.atoms : group.criteria?.length ? group.criteria
    : group.telemetry_ref || group.expression ? [group] : [];
  const options: ReportOptions = group.report ?? {};
  const {variables, values} = samples(atoms, step.diagnostics);
  // A stopped step can carry NOT_RUN even after it began. Preserve its partial evidence.
  const unstarted = step.status === 'SKIPPED_BY_SELECTION' ? 'SKIPPED_BY_SELECTION'
    : step.status === 'SKIPPED_BY_FLOW' || step.status === 'SKIPPED' ? 'SKIPPED'
    : step.status === 'NOT_RUN' && !step.startedAtUtc ? 'NOT_RUN' : undefined;
  const verdict: ReportItem['verdict'] = unstarted ?? j?.verdict ?? (!atoms.length ? 'INFO'
    : step.status === 'PASS' ? 'PASS' : 'INCOMPLETE');
  const raw = atoms.some((a:Row) => a.value_source === 'RAW');
  const notes: string[] = [];
  const ranges = array(j?.extrema);
  const readings = ranges.length ? ranges.map(row => {
    const key = JSON.stringify([row.sourceId,row.packetId,row.telemetryId]);
    // Older runs may have a diagnostic sample but no archived final value.
    const value = row.last ?? values.get(key)?.value ?? (row.min === row.max ? row.min : undefined);
    if (value == null) notes.push(row.telemetryId + ' 未保存末次读数');
    return {sourceId: String(row.sourceId ?? ''), packetId: String(row.packetId ?? ''), id:row.telemetryId, value:String(value ?? '—')};
  }) : [...values.values()];
  const failedKeys = new Set<string>(), failedIds = new Set<string>();
  const diagnosticRows = array(normalizeHistoryEvidence(step.diagnostics));
  for (const entry of diagnosticRows) {
    const isFailed = entry.criterionState === 'FALSE'
      || (verdict === 'FAIL' && ['NOT_RECEIVED', 'STALE', 'INVALID_QUALITY', 'BEFORE_WATERLINE', 'HISTORY_MISSING', 'RAW_UNAVAILABLE', 'UNBOUND'].includes(String(entry.reason)));
    if (!isFailed) continue;
    const ref = entry.telemetry_ref;
    const fields = evidenceIdentity(typeof ref === 'object' && ref ? ref
      : typeof ref === 'string' ? { ...entry, reference: ref, telemetry_id: ref } : entry);
    if (!fields.telemetryId) continue;
    if (fields.sourceId || fields.packetId) failedKeys.add(JSON.stringify([fields.sourceId, fields.packetId, fields.telemetryId]));
    else failedIds.add(fields.telemetryId);
  }
  const actualItems = unstarted ? [] : readings.map(row => {
    const key = JSON.stringify([row.sourceId, row.packetId, row.id]);
    const failed = failedKeys.has(key) || failedIds.has(row.id);
    const text = row.value === '—' && readings.length === 1 ? '—' : row.id + '=' + row.value;
    return failed ? { text, failed: true } : { text };
  });
  const actual = actualItems.map(row => row.text);
  const stepTime = !j?.startNs || !j?.endNs;
  const requirement = describeExpectation(group as Expectation);
  if (group.start_delay_ms > 0) requirement.push('开始延迟 ' + seconds(group.start_delay_ms));
  if (group.stable_for_ms > 0) {
    requirement.push('连续满足 ' + seconds(group.stable_for_ms));
    if (j && step.stableElapsedMs != null) notes.push('连续满足 ' + seconds(step.stableElapsedMs));
  }
  if (group.after_condition_delay_ms > 0) requirement.push('满足后延时 ' + seconds(group.after_condition_delay_ms));
  if (group.max_age_ms > 0) requirement.push('有效期 ' + seconds(group.max_age_ms));
  if (atoms.length) requirement.push(group.timeout_ms ? '限时 ' + seconds(group.timeout_ms) : '不限时');
  if (j?.reason === 'EXPECTATION_TIMEOUT') notes.push('判读超时');
  else if (j?.reason) notes.push(j.reason === 'OPERATOR_STOPPED' ? '人工停止' : String(j.reason));
  if (unstarted) {
    actual.length = 0;
    actualItems.length = 0;
    notes.push(unstarted === 'SKIPPED_BY_SELECTION' ? '本次未勾选该步骤'
      : unstarted === 'NOT_RUN' ? '运行结束前未进入该步骤'
      : step.status === 'SKIPPED_BY_FLOW' ? '流程跳转越过该步骤' : '已跳过');
  } else if (!actual.length && (stopped || verdict === 'INCOMPLETE') && !notes.length) {
    notes.push(stepOutcome(step, stopped));
  }
  if (raw) notes.push('原码判据，曲线显示工程值。');
  const plan = step.stepPlan as (Row & { dispatch?: Dispatch; branches?: Row[] }) | undefined;
  const trigger = plan?.dispatch || plan?.branches?.length ? describeTrigger(plan.dispatch, plan.branches) : undefined;
  const selected = options.include !== false;
  return {id:'step-' + index, name:step.name || step.stepName || '步骤 ' + (index + 1),
    verdict, requirement:requirement.join('，') || (variables.length ? '原档案未保存判据' : '步骤记录'),
    actual:actual.join('，') || '—',
    ...(actualItems.some(entry => entry.failed) ? { actualItems } : {}),
    variables, options, selected, thresholds:thresholds(atoms),
    ...(trigger ? {trigger} : {}),
    ...(notes.length ? {warning:notes.join('，')} : {}),
    ...(stepTime ? {stepTime:true} : {}),
    startNs:j?.startNs ?? ns(step.startedAtUtc),endNs:j?.endNs ?? ns(step.finishedAtUtc),
    violationNs:j?.firstViolationNs, plot:selected && !unstarted && !!j && (options.plot === 'always' ||
      ((options.plot ?? 'failure') === 'failure' && verdict === 'FAIL')) };
}

/** Read the authoritative section pages. Other sections in the same RPC are only short previews. */
export async function readReportRun(call: Call, modelId: string, runId: string): Promise<ReportRun> {
  const first = await call<Row>('test.record.get',{runId,section:'steps',limit:100,includeStepPlans:true});
  const {summary,run,evidenceSha256} = first;
  if (!summary || summary.runId !== runId || summary.modelId && summary.modelId !== modelId || !evidenceSha256)
    throw new Error('试验档案与当前运行不匹配，无法生成报告。');
  const pages = async (section: string, total: number) => {
    const items: Row[] = [];
    let offset = 0;
    if (section !== 'steps' && first[section]?.length === total && !array(first[section]).some(row => row.detailsDeferred)) return array(first[section]);
    for (;;) {
      const page = !offset && section === 'steps' ? first : await call<Row>('test.record.get',{runId,section,offset,limit:100,...(section === 'steps' ? {includeStepPlans:true} : {})});
      if (page.evidenceSha256 !== evidenceSha256) throw new Error('归档版本变化，请重新打开报告。');
      items.push(...array(page[section]));
      if (page.nextOffset == null) break;
      if (page.nextOffset <= offset || page.nextOffset !== items.length) throw new Error('试验档案分页不完整。');
      offset = page.nextOffset;
    }
    if (total != null && items.length !== total) throw new Error('试验档案明细不完整。');
    return items;
  };
  const steps = await pages('steps', first.stepTotal);
  const events = await pages('monitorEvents', first.monitorEventTotal);
  const rules = first.monitorRuleTotal ? await pages('monitorRules', first.monitorRuleTotal) : [];
  const abnormalities = await pages('abnormalities', first.abnormalTotal);
  const items = steps.map((step,i) => stepReportItem(step,i,['STOPPED', 'ABORTED'].includes(summary.status)));
  const withOptions = (row: Row) => ({...row, report:first.reportByRule?.[row.rule_id || row.monitor_id || row.evidence?.rule_id] ?? row.report});
  items.push(...monitorReportItems(events.map(withOptions), {
    rules:rules.map(withOptions), startedAtUtc:summary.startedAtUtc ?? run.startedAtUtc, finishedAtUtc:summary.finishedAtUtc ?? run.finishedAtUtc,
  }));
  const plan = array(first.phasePlan) as TestPhase[];
  const boundaryText = (p:TestPhase,side:'enter'|'exit') => {
    const b=p[side];
    if (b?.mode!=='CONDITION') return describePhaseBoundary(b,side,p.kind==='INITIAL');
    return [describeExpectation({atoms:b.atoms??[],logic:b.logic}).join(b.logic==='OR'?' 或 ':' 且 '),
      b.stable_for_ms?'连续满足 '+b.stable_for_ms/1000+' s':'', b.timeout_ms?'时限 '+b.timeout_ms/1000+' s':''].filter(Boolean).join('，');
  };
  const phases = plan.map(p=>{
    const actual=array(run.phases).find(r=>r.phase_id===p.phase_id);
    return {id:p.phase_id,name:phaseDisplayName(plan,p.phase_id),status:actual?.status??'NOT_RUN',
      startNs:ns(actual?.enteredAtUtc),endNs:ns(actual?.exitedAtUtc),durationMs:actual?.durationMs,
      enteredAtUtc:actual?.enteredAtUtc,exitedAtUtc:actual?.exitedAtUtc,
      enter:boundaryText(p,'enter'),exit:boundaryText(p,'exit'),reason:actual?.failureReason};
  });
  items.forEach((item,i)=>{
    const binding=item.ruleId?first.phaseBindings?.[item.ruleId]:undefined;
    const id=binding?.phase_id??steps[i]?.stepPlan?.phase_id;
    const phase=plan.find(p=>p.phase_id===id);
    if(!phase)return;
    const last=plan.find(p=>p.phase_id===binding?.until_phase_id)??phase;
    item.phaseId=phase.phase_id;
    item.phaseName=phaseDisplayName(plan,phase.phase_id);
    if(item.ruleId) item.ruleGroup=item.phaseName+(last!==phase?' → '+phaseDisplayName(plan,last.phase_id):'');
    const context=samples([...(phase.enter?.atoms??[]),...(last.exit?.atoms??[])],[]).variables;
    if(context.length) {
      const key=(v:ReportVariable)=>JSON.stringify([v.sourceId??'',v.packetId??'',v.telemetryId]);
      const seen=new Set(item.variables.map(key));
      const extra=context.filter(v=>!seen.has(key(v)));
      item.directVariables=[...(item.directVariables??item.variables),...extra];
      item.variables=[...item.variables,...extra];
      item.options={...item.options,stepIds:[...new Set([...(item.options?.stepIds??[]),...extra.map(v=>v.telemetryId)])]};
    }
  });
  const commands = steps.flatMap(step => [...array(step.sentCommands),...array(step.observedCommands)]
    .map(c => ({
      timeNs: String(c.sentAtNs ?? c.receiveTimeNs ?? ''),
      name: [c.commandName, c.command_name, c.name, step.name, c.commandId, c.command_id, step.stepId]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? '发令',
    }))
    .filter(c => /^\d+$/.test(c.timeNs)));
  const stepNames = new Map(steps.map((step,i) => [step.stepId,items[i].name]));
  const anomalies = abnormalities.map(a => [a.stepId && stepNames.get(a.stepId),a.message || a.code,...array(a.acknowledgements).map(ack => '已解除 ' + ack.reason)].filter(Boolean).join(' · '));
  const meta = readRunMetaStore(modelId).runs[runId];
  if (meta?.attribution) {
    const {kind,reason} = meta.attribution;
    const label = kind === 'SPEC_DEFECT' ? '细则误设，已作废' : kind === 'SW_DEFECT' ? '软件缺陷，待回归' : '待查';
    anomalies.push([label,reason].filter(Boolean).join('，'));
  }
  return {modelId,runId,kind:'testing',name:summary.name || run.name || '测试运行',status:summary.status,
    startedAtUtc:summary.startedAtUtc,finishedAtUtc:summary.finishedAtUtc, databasePath:run.recordingContext?.databasePath,
    version:[summary.publicationRevision != null ? '细则第 ' + summary.publicationRevision + ' 版' : '',meta?.dutVersion && '软件 ' + meta.dutVersion].filter(Boolean).join(' · '),
    mode:summary.mode === 'JUDGE' ? '伴随判读' : summary.mode === 'EXECUTE' ? '主动执行' : summary.mode,
    ...(phases.length ? {phases,initialStateNote:first.initialStateNote,
      endDescription:run.endStrategy?describeEnd(run.endStrategy):undefined}:{}),
    evidenceSha256,commands,items,anomalies};
}
