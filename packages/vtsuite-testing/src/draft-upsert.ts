import { randomUUID } from 'node:crypto';
import {
  applyPhaseRuleBinding,
  GLOBAL_MONITOR_GROUP_ID,
  INITIAL_PHASE_ID,
  normalizePhases,
  phaseDisplayName,
  syncStepsWithPhases,
  type PhaseBoundary,
  type PhaseRuleBinding,
  type PhaseRuleEndMode,
  type Step,
  type TestPhase,
} from '../../vtsuite-core/src/testing/step.js';

type Json = Record<string, unknown>;

type CounterInput = {
  incrementMode?: 'exact' | 'any' | 'none';
  increment_mode?: 'exact' | 'any' | 'none';
  counterIncrement?: number;
  increment?: number;
};

export type SimpleCalculationInput = {
  method: 'SUM' | 'DIFFERENCE' | 'NORM' | 'ABS' | 'MAX' | 'MIN' | 'SPREAD';
  telemetryIds: string[];
  maxSkewMs?: number;
};

export type SimpleCriterionInput = CounterInput & {
  telemetry?: string;
  calculation?: SimpleCalculationInput;
  op?: string;
  value?: number | string | [number, number];
  valueSource?: 'ENGINEERING' | 'RAW';
  tolerance?: number;
  relativeTolerance?: number;
};

export type SimpleStepInput = {
  stepId?: string;
  name: string;
  kind?: 'COMMAND' | 'VERDICT' | 'TEXT';
  description?: string;
  requireManualConfirm?: boolean;
  establishesAnchor?: string;
  delaySeconds?: number;
  anchor?: 'TEST_STARTED' | 'PREVIOUS_STEP' | 'STEP_STARTED' | 'ANCHOR_T0' | 'ANCHOR_F0' | 'ANCHOR_PHASE' | 'PHASE_ENTERED';
  trigger?: SimpleCriterionInput | SimpleCriterionInput[];
  triggerLogic?: 'AND' | 'OR';
  triggerTimeoutSeconds?: number;
  triggerStableSeconds?: number;
  afterTriggerDelaySeconds?: number;
  command?: {
    commandId?: string;
    protocolResourceId?: string;
    binResourceId?: string;
    interfaceId?: string;
    interfaceName?: string;
    parameters?: Json;
  };
  expect?: SimpleCriterionInput | SimpleCriterionInput[];
  expectLogic?: 'AND' | 'OR';
  startDelaySeconds?: number;
  timeoutSeconds?: number;
  stableSeconds?: number;
  afterDelaySeconds?: number;
  staleSeconds?: number;
  plot?: boolean | 'always' | 'on_fail' | 'never';
};

export type SimpleMonitorTimingInput = {
  startDelaySeconds?: number;
  durationSeconds?: number;
  untilPhase?: string;
  endMode?: PhaseRuleEndMode;
  holdSeconds?: number;
  confirmSeconds?: number;
  recoverSeconds?: number;
  staleSeconds?: number;
};

export type SimpleMonitorInput = {
  ruleId?: string;
  name: string;
  description?: string;
  enabled?: boolean;
  plot?: boolean | 'always' | 'on_fail' | 'never';
  timing?: SimpleMonitorTimingInput;
  startDelaySeconds?: number;
  durationSeconds?: number;
  untilPhase?: string;
  endMode?: PhaseRuleEndMode;
} & (
  | (CounterInput & {
      requirement?: 'HOLD' | 'REACH' | 'SINGLE' | 'CHECK_ONCE' | 'RECORD_CHANGES';
      telemetry?: string;
      calculation?: SimpleCalculationInput;
      op?: string;
      value?: number | string | [number, number];
      tolerance?: number;
      relativeTolerance?: number;
      criteria?: SimpleCriterionInput[];
      logic?: 'AND' | 'OR';
      onFail?: 'ALARM' | 'ABORT_TEST' | 'PROMPT' | 'LOG';
      startCondition?: SimpleCriterionInput | SimpleCriterionInput[];
      endCondition?: SimpleCriterionInput | SimpleCriterionInput[];
    })
  | {
      requirement: 'PLOT_ONLY';
      telemetry: string | string[];
      title?: string;
      plotLayout?: 'separate' | 'overlay';
      stepIds?: string[];
    }
);

export type SimplePhaseBoundaryInput = {
  mode?: PhaseBoundary['mode'];
  criteria?: SimpleCriterionInput | SimpleCriterionInput[];
  logic?: 'AND' | 'OR';
  timeoutSeconds?: number;
  withinSeconds?: number;
  stableSeconds?: number;
  holdSeconds?: number;
  durationSeconds?: number;
  staleSeconds?: number;
};

export type SimplePhaseInput = {
  phaseId?: string;
  name: string;
  description?: string;
  enter?: SimplePhaseBoundaryInput;
  exit?: SimplePhaseBoundaryInput;
  steps?: SimpleStepInput[];
  monitors?: SimpleMonitorInput[];
  subphases?: SimplePhaseInput[];
};

export type SimpleInitialSetupInput = {
  name?: string;
  description?: string;
  steps?: SimpleStepInput[];
  monitors?: SimpleMonitorInput[];
};

export type SimpleEndStrategyInput = {
  mode: 'IMMEDIATE' | 'FIXED_DURATION' | 'UNTIL_CONDITION' | 'MANUAL';
  durationSeconds?: number;
  timeoutSeconds?: number;
  stableSeconds?: number;
  startDelaySeconds?: number;
  afterDelaySeconds?: number;
  criteria?: SimpleCriterionInput | SimpleCriterionInput[];
  logic?: 'AND' | 'OR';
};

export type SimpleDraftInput = {
  templateIds?: string[];
  specificationId?: string;
  name: string;
  version?: string;
  folder?: string;
  initialStateNote?: string;
  initialSetup?: SimpleInitialSetupInput;
  phases?: SimplePhaseInput[];
  steps?: SimpleStepInput[];
  monitors?: SimpleMonitorInput[];
  globalMonitors?: SimpleMonitorInput[];
  endStrategy?: SimpleEndStrategyInput;
};

const OP_MAP: Record<string, string> = {
  '==': '==', '=': '==', eq: '==', equal: '==',
  '!=': '!=', ne: '!=', not_equal: '!=',
  '>': '>', gt: '>',
  '>=': '>=', ge: '>=', gte: '>=',
  '<': '<', lt: '<',
  '<=': '<=', le: '<=', lte: '<=',
  in: 'in_range', in_range: 'in_range', between: 'in_range',
  not_in: 'out_of_range', out_of_range: 'out_of_range', outside: 'out_of_range',
  approx: 'approximately_equal', '≈': 'approximately_equal', approximately_equal: 'approximately_equal',
  delta: 'counter_delta', counter_delta: 'counter_delta',
  counter_increment: 'counter_increment', counter_inc: 'counter_increment',
};

const MONITOR_OP_MAP: Record<string, string> = {
  '==': 'equal', '!=': 'not_equal', '>': 'greater', '>=': 'greater_equal',
  '<': 'less', '<=': 'less_equal', in_range: 'between', out_of_range: 'outside',
  approximately_equal: 'approximately_equal', counter_delta: 'counter_delta',
  counter_increment: 'counter_increment',
};

function normalizePlot(plot?: boolean | 'always' | 'on_fail' | 'never'): Json | undefined {
  if (plot === undefined) return undefined;
  const mode = plot === true || plot === 'always' ? 'always'
    : plot === false || plot === 'never' ? 'never' : 'on_fail';
  return { plot: mode === 'on_fail' ? 'failure' : mode, plotMode: mode };
}

function counterFields(input: CounterInput & { value?: SimpleCriterionInput['value'] }): Json {
  const mode = input.incrementMode ?? input.increment_mode ?? 'exact';
  if (mode !== 'any' && mode !== 'none' && mode !== 'exact') throw new Error('请选择有效的计数判断方式。');
  const fields: Json = { op: 'counter_increment', value_source: 'RAW', increment_mode: mode };
  if (input.increment === 0 || input.counterIncrement === 0 || input.value === 0) {
    if (!input.incrementMode && !input.increment_mode) {
      return { op: 'counter_increment', value_source: 'RAW', increment_mode: 'none' };
    }
  }
  if (mode === 'exact') {
    const count = input.increment ?? input.counterIncrement ?? input.value ?? 1;
    const n = typeof count === 'string' ? Number(count) : count;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new Error('增加次数必须是正整数。');
    fields.increment = n;
  }
  return fields;
}

function criterionOp(input: CounterInput & { op?: string }): string {
  const counter = input.incrementMode ?? input.increment_mode ?? input.counterIncrement ?? input.increment;
  return (input.op ?? (counter !== undefined ? 'counter_increment' : '==')).trim().toLowerCase();
}

function isHexRaw(val: unknown): val is string {
  return typeof val === 'string' && /^0x[0-9a-f]+$/i.test(val.trim());
}

function nativeOperator(op:string) {
  const resolved = MONITOR_OP_MAP[OP_MAP[op] ?? op] ?? (Object.values(MONITOR_OP_MAP).includes(op) ? op : undefined);
  if (!resolved) throw new Error('无法识别判读运算符 '+op+'，请核对 op。');
  return resolved;
}

function toAtom(input: SimpleCriterionInput): Json {
  const rawOp = criterionOp(input);
  const op = nativeOperator(rawOp);
  const rawHex = isHexRaw(input.value) || (Array.isArray(input.value) && input.value.every(isHexRaw));
  const atom: Json = {
    kind: 'STRUCTURED',
    telemetry_ref: input.telemetry ?? input.calculation?.telemetryIds?.[0] ?? '',
    op,
    value_source: input.valueSource ?? (rawHex ? 'RAW' : 'ENGINEERING'),
  };
  if (input.calculation) {
    atom.calculation = {
      method: input.calculation.method,
      telemetry_ids: input.calculation.telemetryIds,
      ...(input.calculation.maxSkewMs !== undefined ? { maximum_skew_ms: input.calculation.maxSkewMs } : {}),
    };
  }
  if (op === 'counter_increment') return { ...atom, ...counterFields(input) };
  if (Array.isArray(input.value) && input.value.length === 2) {
    if (atom.value_source === 'RAW') {
      atom.raw_lower = String(input.value[0]);
      atom.raw_upper = String(input.value[1]);
    } else {
      atom.lower = input.value[0];
      atom.upper = input.value[1];
      atom.min_value = input.value[0];
      atom.max_value = input.value[1];
      atom.value = `${input.value[0]}..${input.value[1]}`;
    }
  } else if (input.value !== undefined) {
    if (atom.value_source === 'RAW' && isHexRaw(input.value)) {
      atom.raw_target = input.value.trim();
      atom.value = input.value.trim();
    } else {
      atom.value = input.value;
    }
  }
  if (input.tolerance !== undefined) {
    if (!['equal','not_equal','approximately_equal'].includes(op)) throw new Error('容差只适用于相等或不等判据。');
    atom.op=op==='not_equal'?'approximately_not_equal':'approximately_equal';
    atom.tolerance_mode = 'absolute';
    atom.absolute_tolerance = input.tolerance;
  } else if (input.relativeTolerance !== undefined) {
    atom.op=op==='not_equal'?'approximately_not_equal':'approximately_equal';
    atom.tolerance_mode = 'percentage';
    atom.relative_tolerance = input.relativeTolerance;
  }
  if (input.counterIncrement !== undefined) atom.counter_increment = input.counterIncrement;
  return atom;
}

function toCriteriaList(input?: SimpleCriterionInput | SimpleCriterionInput[]): Json[] {
  if (!input) return [];
  return (Array.isArray(input) ? input : [input]).map(toAtom);
}

function toMonitorCriterion(input: SimpleCriterionInput, index: number, recordChanges = false): Json {
  const monitorOp = nativeOperator(criterionOp(input));
  const rawHex = isHexRaw(input.value) || (Array.isArray(input.value) && input.value.every(isHexRaw));
  const criterion: Json = {
    criterion_id: `crit-${index + 1}-${randomUUID().slice(0, 8)}`,
    telemetry_id: input.telemetry ?? '',
    value_source: input.valueSource ?? (rawHex ? 'RAW' : 'ENGINEERING'),
    content_type: 'STANDARD',
    op: recordChanges ? '' : monitorOp,
  };
  if (input.calculation) {
    criterion.calculation = {
      method: input.calculation.method,
      telemetry_ids: input.calculation.telemetryIds,
      ...(input.calculation.maxSkewMs !== undefined ? { maximum_skew_ms: input.calculation.maxSkewMs } : {}),
    };
    criterion.telemetry_id = '';
  }
  if (recordChanges) {
    criterion.target_configured = false;
    return criterion;
  }
  if (monitorOp === 'counter_increment') {
    Object.assign(criterion, counterFields(input), { target_configured: true });
    return criterion;
  }
  if (Array.isArray(input.value) && input.value.length === 2) {
    if (criterion.value_source === 'RAW') {
      criterion.raw_lower = String(input.value[0]);
      criterion.raw_upper = String(input.value[1]);
    } else {
      criterion.lower = input.value[0];
      criterion.upper = input.value[1];
    }
  } else if (input.value !== undefined) {
    if (criterion.value_source === 'RAW' && isHexRaw(input.value)) {
      criterion.raw_target = input.value.trim();
    } else {
      criterion.value = input.value;
    }
  }
  if (input.tolerance !== undefined) {
    criterion.op = monitorOp === 'not_equal' ? 'approximately_not_equal' : 'approximately_equal';
    criterion.tolerance_mode = 'absolute';
    criterion.absolute_tolerance = input.tolerance;
  } else if (input.relativeTolerance !== undefined) {
    criterion.op = monitorOp === 'not_equal' ? 'approximately_not_equal' : 'approximately_equal';
    criterion.tolerance_mode = 'percentage';
    criterion.relative_tolerance = input.relativeTolerance;
  }
  criterion.target_configured = true;
  return criterion;
}

function timeoutMilliseconds(seconds: number, label: string) {
  const ms = Math.round(seconds * 1000);
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(ms))
    throw new RangeError(label + '必须是有效的非负秒数。');
  return seconds === 0 ? 0 : Math.max(1, ms);
}

function toMonitorRule(input: SimpleMonitorInput, index: number): { rule: Json; report?: Json } {
  const ruleId = input.ruleId?.trim() || `rule-${index + 1}-${randomUUID().slice(0, 8)}`;
  const reqRaw = input.requirement ?? 'HOLD';
  const requirement = reqRaw === 'SINGLE' ? 'CHECK_ONCE' : reqRaw;
  const t = input.timing ?? {};
  const startDelaySec = t.startDelaySeconds ?? input.startDelaySeconds ?? 0;
  const durationSec = t.durationSeconds ?? input.durationSeconds;

  const interval: Json = {
    requirement,
    start: { type: 'IMMEDIATE', entry_window_ms: 500, logic: 'AND', criteria: [] },
    end: durationSec !== undefined && durationSec > 0
      ? { type: 'DURATION', duration_ms: timeoutMilliseconds(durationSec, '判读持续时长'), logic: 'AND', criteria: [] }
      : { type: 'SESSION_END', duration_ms: 50000, logic: 'AND', criteria: [] },
  };

  if (input.requirement === 'PLOT_ONLY') {
    const variables = Array.isArray(input.telemetry) ? input.telemetry : [input.telemetry];
    const ids = new Set(variables.map(id => String(id ?? '').trim()));
    if (!ids.size || ids.has('')) throw new Error('仅绘图需要有效的遥测变量。');
    const criteria = [...ids].map(telemetry_id => ({
      criterion_id: randomUUID(), telemetry_id, content_type: 'PLOT_ONLY', value_source: 'ENGINEERING',
    }));
    const report = {
      plot: 'always', include: true, plotLayout: input.plotLayout === 'overlay' ? 'overlay' : 'separate',
      stepIds: [...new Set(input.stepIds ?? [])].filter(id => ids.has(id)),
      ...(input.title ? { title: input.title } : {}),
    };
    return {
      rule: {
        rule_id: ruleId,
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        enabled: input.enabled !== false,
        judgement_interval: interval,
        timing: { start_delay_ms: timeoutMilliseconds(startDelaySec, '开始延迟') },
        assertion: { logic: 'AND', criteria },
        report,
      },
      report,
    };
  }

  if (input.startCondition) {
    const list = Array.isArray(input.startCondition) ? input.startCondition : [input.startCondition];
    interval.start = {
      type: 'CONDITION',
      entry_window_ms: 500,
      logic: 'AND',
      criteria: list.map((c, ci) => toMonitorCriterion(c, ci)),
    };
  }
  if (input.endCondition) {
    const list = Array.isArray(input.endCondition) ? input.endCondition : [input.endCondition];
    interval.end = {
      type: 'CONDITION',
      duration_ms: 50000,
      logic: 'AND',
      criteria: list.map((c, ci) => toMonitorCriterion(c, ci)),
    };
  }

  const recordChanges = requirement === 'RECORD_CHANGES';
  const rawCriteria = input.criteria?.length ? input.criteria : [input];
  const criteria = rawCriteria.map((c, ci) => toMonitorCriterion(c, ci, recordChanges));

  const timing: Json = {
    start_delay_ms: timeoutMilliseconds(startDelaySec, '开始延迟'),
    continuous_satisfaction_ms: timeoutMilliseconds(t.holdSeconds ?? 0, '连续满足时长'),
    abnormal_confirm_ms: timeoutMilliseconds(t.confirmSeconds ?? 0, '异常确认时长'),
    recovery_confirm_ms: timeoutMilliseconds(t.recoverSeconds ?? 0, '恢复确认时长'),
    ...(t.staleSeconds && t.staleSeconds > 0
      ? { maximum_data_age_ms: timeoutMilliseconds(t.staleSeconds, '数据有效期') } : {}),
  };

  const rule: Json = {
    rule_id: ruleId,
    name: input.name,
    ...(input.description ? { description: input.description } : {}),
    enabled: input.enabled !== false,
    severity: input.onFail === 'ABORT_TEST' ? 'CRITICAL' : 'WARNING',
    alarm_action: input.onFail ?? 'ALARM',
    alarm_direction: 'WHEN_FALSE',
    judgement_interval: interval,
    timing,
    assertion: { logic: input.logic ?? 'AND', criteria },
  };
  const report = normalizePlot(input.plot);
  if (report) rule.report = report;
  return { rule, report };
}

function buildStep(item: SimpleStepInput, index: number, phaseId?: string): Step {
  const triggerAtoms = toCriteriaList(item.trigger);
  const expectAtoms = toCriteriaList(item.expect);
  const kind = item.kind ?? (item.command ? 'COMMAND' : expectAtoms.length ? 'VERDICT' : 'TEXT');
  const rawAnchor = item.anchor === 'PHASE_ENTERED' ? 'ANCHOR_PHASE' : item.anchor;
  const dispatch: Json = {
    mode: triggerAtoms.length ? 'CONDITION' : (item.delaySeconds && item.delaySeconds > 0 ? 'DELAY' : 'IMMEDIATE'),
    anchor: rawAnchor ?? 'PREVIOUS_STEP',
    delay_ms: timeoutMilliseconds(item.delaySeconds ?? 0, '步骤延时'),
    ...(item.afterTriggerDelaySeconds && item.afterTriggerDelaySeconds > 0
      ? { after_condition_delay_ms: timeoutMilliseconds(item.afterTriggerDelaySeconds, '触发后延时') } : {}),
  };
  if (triggerAtoms.length) {
    dispatch.timeout_ms = timeoutMilliseconds(item.triggerTimeoutSeconds ?? 0, '触发条件等待上限');
    dispatch.criteria_group = {
      logic: item.triggerLogic ?? 'AND',
      ...(item.triggerStableSeconds && item.triggerStableSeconds > 0
        ? { stable_for_ms: timeoutMilliseconds(item.triggerStableSeconds, '触发条件连续满足') } : {}),
      atoms: triggerAtoms,
    };
  }
  const step: Step = {
    step_id: item.stepId?.trim() || `step-${index + 1}-${randomUUID().slice(0, 8)}`,
    sequence: index + 1,
    step_kind: kind,
    step_name: item.name,
    dispatch,
    ...(phaseId ? { phase_id: phaseId } : {}),
  };
  if (item.description) step.description = item.description;
  if (item.requireManualConfirm) step.require_manual_confirm = true;
  if (item.establishesAnchor) step.establishes_anchor = item.establishesAnchor;
  if (kind === 'COMMAND' && item.command) {
    step.payload = {
      command_source: item.command.binResourceId ? 'bin' : 'protocol_command',
      ...(item.command.commandId ? { command_id: item.command.commandId } : {}),
      ...(item.command.protocolResourceId ? { protocol_resource_id: item.command.protocolResourceId } : {}),
      ...(item.command.binResourceId ? { bin_resource_id: item.command.binResourceId } : {}),
      ...(item.command.interfaceId ? { interface_id: item.command.interfaceId } : {}),
      ...(item.command.interfaceName ? { interface_name: item.command.interfaceName } : {}),
      ...(item.command.parameters ? { parameters: item.command.parameters } : {}),
    };
  }
  if (expectAtoms.length) {
    const report = normalizePlot(item.plot);
    step.expectation = {
      logic: item.expectLogic ?? 'AND',
      timeout_ms: timeoutMilliseconds(item.timeoutSeconds ?? 0, '结果判读时限'),
      ...(item.startDelaySeconds && item.startDelaySeconds > 0
        ? { start_delay_ms: timeoutMilliseconds(item.startDelaySeconds, '开始延迟') } : {}),
      ...(item.stableSeconds && item.stableSeconds > 0
        ? { stable_for_ms: timeoutMilliseconds(item.stableSeconds, '结果连续满足') } : {}),
      ...(item.afterDelaySeconds && item.afterDelaySeconds > 0
        ? { after_condition_delay_ms: timeoutMilliseconds(item.afterDelaySeconds, '满足后延时') } : {}),
      ...(item.staleSeconds && item.staleSeconds > 0
        ? { max_age_ms: timeoutMilliseconds(item.staleSeconds, '数据有效期') } : {}),
      atoms: expectAtoms as NonNullable<Step['expectation']>['atoms'],
      ...(report ? { report } : {}),
    };
  }
  return step;
}

function buildPhaseBoundary(input: SimplePhaseBoundaryInput | undefined, fallbackMode: PhaseBoundary['mode']): PhaseBoundary {
  if (!input) return { mode: fallbackMode };
  const atoms = toCriteriaList(input.criteria) as PhaseBoundary['atoms'];
  const mode = input.mode ?? (atoms?.length ? 'CONDITION' : fallbackMode);
  const timeoutSec = input.withinSeconds ?? input.timeoutSeconds;
  const stableSec = input.holdSeconds ?? input.stableSeconds;
  return {
    mode,
    ...(input.durationSeconds !== undefined && input.durationSeconds > 0
      ? { duration_ms: timeoutMilliseconds(input.durationSeconds, '阶段持续时长') } : {}),
    ...(timeoutSec !== undefined && timeoutSec > 0
      ? { timeout_ms: timeoutMilliseconds(timeoutSec, '阶段切换时限') } : {}),
    ...(stableSec !== undefined && stableSec > 0
      ? { stable_for_ms: timeoutMilliseconds(stableSec, '阶段条件防抖时长') } : {}),
    ...(input.staleSeconds !== undefined && input.staleSeconds > 0
      ? { max_age_ms: timeoutMilliseconds(input.staleSeconds, '阶段条件数据有效期') } : {}),
    ...(input.logic ? { logic: input.logic } : {}),
    ...(atoms?.length || mode === 'CONDITION' ? { atoms: atoms ?? [] } : {}),
  };
}

export function buildMonitoringProfileFromSimpleInput(input: {
  profileId?: string;
  name: string;
  description?: string;
  version?: string;
  monitors?: SimpleMonitorInput[];
  groups?: Array<{ groupId?: string; name: string; monitors: SimpleMonitorInput[] }>;
}): Json {
  let ruleCounter = 0;
  const groups = input.groups?.length
    ? input.groups.map((g, gi) => ({
        group_id: g.groupId?.trim() || `group-${gi + 1}-${randomUUID().slice(0, 8)}`,
        name: g.name.trim() || `分组 ${gi + 1}`,
        rules: (g.monitors ?? []).map(m => toMonitorRule(m, ruleCounter++).rule),
      }))
    : [
        {
          group_id: `group-1-${randomUUID().slice(0, 8)}`,
          name: '常规监视',
          rules: (input.monitors ?? []).map(m => toMonitorRule(m, ruleCounter++).rule),
        },
      ];
  return {
    document_type: 'vtm.monitoring-profile',
    schema_version: '1.0',
    profile_id: input.profileId?.trim() || `profile-${randomUUID()}`,
    name: input.name.trim(),
    description: (input.description ?? '').trim(),
    version: input.version ?? '1.0',
    groups,
    update_reminder: { enabled: false, threshold_seconds: 10 },
  };
}

export function buildSpecificationFromSimpleDraft(modelId: string, input: SimpleDraftInput): Json {
  const hasStructuredPhases = !!(input.initialSetup || (input.phases && input.phases.length));
  const rawSteps: Step[] = [];
  const rawPhases: TestPhase[] = [];
  const pendingPhaseMonitors: Array<{ phaseId: string; item: SimpleMonitorInput }> = [];
  let stepCounter = 0;

  if (input.initialSetup) {
    const initId = INITIAL_PHASE_ID;
    rawPhases.push({
      phase_id: initId,
      name: input.initialSetup.name?.trim() || '初始设置',
      kind: 'INITIAL',
      ...(input.initialSetup.description?.trim() ? { description: input.initialSetup.description.trim() } : {}),
      enter: { mode: 'IMMEDIATE' },
      exit: { mode: 'STEPS_COMPLETED' },
    });
    for (const s of input.initialSetup.steps ?? []) {
      rawSteps.push(buildStep(s, stepCounter++, initId));
    }
    for (const m of input.initialSetup.monitors ?? []) {
      pendingPhaseMonitors.push({ phaseId: initId, item: m });
    }
  }

  const collectPhase = (p: SimplePhaseInput, parentId?: string) => {
    if (!p.name?.trim()) throw new Error('请为阶段填写 name。');
    const pid = p.phaseId?.trim() || `phase-${rawPhases.length + 1}-${randomUUID().slice(0, 8)}`;
    rawPhases.push({
      phase_id: pid,
      name: p.name.trim() || `阶段 ${rawPhases.length + 1}`,
      kind: 'PHASE',
      ...(parentId ? { parent_phase_id: parentId } : {}),
      ...(p.description?.trim() ? { description: p.description.trim() } : {}),
      enter: buildPhaseBoundary(p.enter, parentId ? 'IMMEDIATE' : 'AFTER_PREVIOUS'),
      exit: buildPhaseBoundary(p.exit, 'NEXT_PHASE'),
    });
    for (const s of p.steps ?? []) {
      rawSteps.push(buildStep(s, stepCounter++, pid));
    }
    for (const m of p.monitors ?? []) {
      pendingPhaseMonitors.push({ phaseId: pid, item: m });
    }
    for (const sub of p.subphases ?? []) {
      collectPhase(sub, pid);
    }
  };
  for (const p of input.phases ?? []) collectPhase(p);

  for (const s of input.steps ?? []) {
    rawSteps.push(buildStep(s, stepCounter++));
  }

  const normalizedPhases = normalizePhases(rawPhases);
  if (rawPhases.length !== normalizedPhases.length) throw new Error('phases 中的 phaseId 不可重复。');
  const steps = hasStructuredPhases ? syncStepsWithPhases(rawSteps, normalizedPhases) : rawSteps;

  const spec: Json = {
    schema_version: '2.0',
    specification_id: input.specificationId?.trim() || randomUUID(),
    name: input.name,
    model_id: modelId,
    version: input.version ?? '1.0',
    ...(input.folder?.trim() ? { folder: input.folder.trim() } : {}),
    ...(input.initialStateNote?.trim()
      ? { initial_state_note: input.initialStateNote.trim() }
      : input.initialSetup?.description?.trim()
        ? { initial_state_note: input.initialSetup.description.trim() }
        : {}),
    ...(normalizedPhases.length ? { phases: normalizedPhases } : {}),
    review_status: 'DRAFT',
    steps,
  };

  if (input.endStrategy) {
    const es = input.endStrategy;
    const endCriteria = toCriteriaList(es.criteria);
    spec.end_strategy = {
      mode: es.mode,
      ...(es.durationSeconds !== undefined ? { durationSeconds: es.durationSeconds, durationMs: timeoutMilliseconds(es.durationSeconds, '结束监视时长') } : {}),
      ...(es.timeoutSeconds !== undefined ? { timeoutSeconds: es.timeoutSeconds, timeoutMs: timeoutMilliseconds(es.timeoutSeconds, '结束条件时限') } : {}),
      ...(es.stableSeconds !== undefined ? { stableForMs: timeoutMilliseconds(es.stableSeconds, '结束连续满足') } : {}),
      ...(es.startDelaySeconds !== undefined ? { startDelayMs: timeoutMilliseconds(es.startDelaySeconds, '结束开始延迟') } : {}),
      ...(es.afterDelaySeconds !== undefined ? { afterConditionDelayMs: timeoutMilliseconds(es.afterDelaySeconds, '结束满足后延时') } : {}),
      ...(endCriteria.length
        ? { criteriaGroup: { mode: 'STRUCTURED', logic: es.logic ?? 'AND', atoms: endCriteria } }
        : {}),
    };
  }

  const globalMonitors = [...(input.globalMonitors ?? []), ...(input.monitors ?? [])];
  if (globalMonitors.length || pendingPhaseMonitors.length) {
    let ruleCounter = 0;
    const reportByRule: Json = {};
    const phaseBindings: Record<string, PhaseRuleBinding> = {};
    const groups: Json[] = [];

    if (globalMonitors.length) {
      const built = globalMonitors.map(m => toMonitorRule(m, ruleCounter++));
      for (const b of built) if (b.report) reportByRule[String(b.rule.rule_id)] = b.report;
      groups.push({
        group_id: hasStructuredPhases ? GLOBAL_MONITOR_GROUP_ID : 'inline-default',
        name: hasStructuredPhases ? '全程基础判读' : '过程监视',
        rules: built.map(b => b.rule),
      });
    }

    // Resolve `untilPhase` by phase_id or exact phase name.
    const resolvePhaseRef = (ref?: string): string | undefined => {
      if (!ref?.trim()) return undefined;
      const key = ref.trim();
      const byId = normalizedPhases.find(p=>p.phase_id===key);
      const byName = normalizedPhases.filter(p=>p.name===key);
      if (!byId && byName.length>1) throw new Error('阶段名称重复，请在 untilPhase 中使用唯一 phaseId。');
      const found = byId ?? byName[0];
      if (!found) throw new Error(`未找到跨阶段结束目标阶段「${key}」。`);
      return found.phase_id;
    };

    const byPhase = new Map<string, Json[]>();
    for (const { phaseId, item } of pendingPhaseMonitors) {
      const built = toMonitorRule(item, ruleCounter++);
      const rid = String(built.rule.rule_id);
      if (built.report) reportByRule[rid] = built.report;
      const t = item.timing ?? {};
      const delaySec = t.startDelaySeconds ?? item.startDelaySeconds ?? 0;
      const durSec = t.durationSeconds ?? item.durationSeconds;
      const untilRef = resolvePhaseRef(t.untilPhase ?? item.untilPhase);
      if (delaySec<0 || (durSec!==undefined && durSec<=0)) throw new Error('监视延迟不能为负数，持续时长须大于零。');
      if (untilRef && durSec!==undefined) throw new Error('请在持续时长和后续阶段终点中选择一种。');
      const endMode: PhaseRuleEndMode =
        t.endMode ?? item.endMode ?? (untilRef ? 'UNTIL_PHASE_END' : durSec && durSec > 0 ? 'DURATION' : 'PHASE_END');
      if (endMode === 'DURATION' && !(durSec && durSec > 0)) throw new Error('请填写大于零的 durationSeconds。');
      if (endMode === 'UNTIL_PHASE_END' && (!untilRef || normalizedPhases.findIndex(p=>p.phase_id===untilRef)<=normalizedPhases.findIndex(p=>p.phase_id===phaseId)))
        throw new Error('untilPhase 需要指定后续阶段。');
      const binding: PhaseRuleBinding = {
        phase_id: phaseId,
        ...(delaySec > 0 ? { start_delay_ms: timeoutMilliseconds(delaySec, '阶段进入后延迟') } : {}),
        end_mode: endMode,
        ...(endMode === 'DURATION' && durSec && durSec > 0
          ? { duration_ms: timeoutMilliseconds(durSec, '阶段监视持续时长') } : {}),
        ...(endMode === 'UNTIL_PHASE_END' && untilRef ? { until_phase_id: untilRef } : {}),
      };
      phaseBindings[rid] = binding;
      const boundRule = applyPhaseRuleBinding(built.rule, binding);
      const arr = byPhase.get(phaseId) ?? [];
      arr.push(boundRule);
      byPhase.set(phaseId, arr);
    }

    for (const phase of normalizedPhases) {
      const rules = byPhase.get(phase.phase_id);
      if (!rules?.length) continue;
      groups.push({
        group_id: `phase-group-${phase.phase_id}`,
        name: phaseDisplayName(normalizedPhases, phase.phase_id),
        rules,
      });
    }

    spec.monitoring_snapshot = {
      profile: {
        document_type: 'vtm.monitoring-profile',
        schema_version: '1.0',
        profile_id: `inline-${spec.specification_id}`,
        name: `${input.name} 过程监视`,
        version: input.version ?? '1.0',
        groups,
      },
      ...(Object.keys(phaseBindings).length ? { phaseBindings } : {}),
      ...(Object.keys(reportByRule).length ? { reportByRule } : {}),
    };
  }

  return spec;
}
