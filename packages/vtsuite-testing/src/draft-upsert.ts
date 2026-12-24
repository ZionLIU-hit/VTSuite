import { randomUUID } from 'node:crypto';

type Json = Record<string, unknown>;

export type SimpleCriterionInput = {
  telemetry: string;
  op?: string;
  value?: number | string | [number, number];
  valueSource?: 'ENGINEERING' | 'RAW';
  tolerance?: number;
  relativeTolerance?: number;
  counterIncrement?: number;
};

export type SimpleStepInput = {
  stepId?: string;
  name: string;
  kind?: 'COMMAND' | 'VERDICT' | 'TEXT';
  description?: string;
  requireManualConfirm?: boolean;
  establishesAnchor?: string;
  delaySeconds?: number;
  anchor?: 'TEST_STARTED' | 'PREVIOUS_STEP' | 'STEP_STARTED' | 'ANCHOR_T0' | 'ANCHOR_F0';
  trigger?: SimpleCriterionInput | SimpleCriterionInput[];
  triggerTimeoutSeconds?: number;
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
  timeoutSeconds?: number;
  stableSeconds?: number;
  plot?: boolean | 'always' | 'on_fail' | 'never';
};

export type SimpleMonitorInput = {
  ruleId?: string;
  name: string;
  enabled?: boolean;
  plot?: boolean | 'always' | 'on_fail' | 'never';
} & ({
  requirement?: 'HOLD' | 'REACH' | 'SINGLE' | 'RECORD_CHANGES';
  telemetry: string;
  op?: string;
  value?: number | string | [number, number];
  tolerance?: number;
  onFail?: 'ALARM' | 'ABORT_TEST';
} | {
  requirement: 'PLOT_ONLY';
  telemetry: string | string[];
  title?: string;
  plotLayout?: 'separate' | 'overlay';
  stepIds?: string[];
});

export type SimpleDraftInput = {
  specificationId?: string;
  name: string;
  version?: string;
  folder?: string;
  steps?: SimpleStepInput[];
  monitors?: SimpleMonitorInput[];
};

const OP_MAP: Record<string, string> = {
  '==': '==', '=': '==', eq: '==', equal: '==',
  '!=': '!=', ne: '!=', not_equal: '!=',
  '>': '>', gt: '>',
  '>=': '>=', ge: '>=', gte: '>=',
  '<': '<', lt: '<',
  '<=': '<=', le: '<=', lte: '<=',
  in: 'in_range', in_range: 'in_range', between: 'in_range',
  not_in: 'out_of_range', out_of_range: 'out_of_range',
  approx: 'approximately_equal', '≈': 'approximately_equal', approximately_equal: 'approximately_equal',
  delta: 'counter_delta', counter_delta: 'counter_delta',
};

const MONITOR_OP_MAP: Record<string, string> = {
  '==': 'equal', '!=': 'not_equal', '>': 'greater', '>=': 'greater_equal',
  '<': 'less', '<=': 'less_equal', in_range: 'between', out_of_range: 'outside',
  approximately_equal: 'approximately_equal',
};

function normalizePlot(plot?: boolean | 'always' | 'on_fail' | 'never'): Json | undefined {
  if (plot === undefined) return undefined;
  const mode = plot === true || plot === 'always' ? 'always'
    : plot === false || plot === 'never' ? 'never' : 'on_fail';
  return { plotMode: mode };
}

function toAtom(input: SimpleCriterionInput): Json {
  const rawOp = (input.op ?? '==').trim().toLowerCase();
  const op = OP_MAP[rawOp] ?? input.op ?? '==';
  const atom: Json = {
    kind: 'STRUCTURED',
    telemetry_ref: input.telemetry,
    op,
    value_source: input.valueSource ?? 'ENGINEERING',
  };
  if (Array.isArray(input.value) && input.value.length === 2) {
    atom.min_value = input.value[0];
    atom.max_value = input.value[1];
    atom.value = `${input.value[0]}..${input.value[1]}`;
  } else if (input.value !== undefined) {
    atom.value = input.value;
  }
  if (input.tolerance !== undefined) {
    atom.tolerance_mode = 'ABSOLUTE';
    atom.absolute_tolerance = input.tolerance;
  } else if (input.relativeTolerance !== undefined) {
    atom.tolerance_mode = 'RELATIVE';
    atom.relative_tolerance = input.relativeTolerance;
  }
  if (input.counterIncrement !== undefined) atom.counter_increment = input.counterIncrement;
  return atom;
}

function toCriteriaList(input?: SimpleCriterionInput | SimpleCriterionInput[]): Json[] {
  if (!input) return [];
  return (Array.isArray(input) ? input : [input]).map(toAtom);
}

function toMonitorRule(input: SimpleMonitorInput, index: number): { rule: Json; report?: Json } {
  const ruleId = input.ruleId?.trim() || `rule-${index + 1}-${randomUUID().slice(0, 8)}`;
  const interval = {
    requirement: input.requirement ?? 'HOLD',
    start: { type: 'IMMEDIATE', logic: 'AND', criteria: [] },
    end: { type: 'SESSION_END', logic: 'AND', criteria: [] },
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
    return { rule: {
      rule_id: ruleId, name: input.name, enabled: input.enabled !== false, judgement_interval: interval,
      assertion: { logic: 'AND', criteria }, report,
    }, report };
  }
  const normalizedOp = OP_MAP[(input.op ?? '==').trim().toLowerCase()] ?? '==';
  const monitorOp = MONITOR_OP_MAP[normalizedOp] ?? 'equal';
  const criterion: Json = {
    criterion_id: `crit-${index + 1}-${randomUUID().slice(0, 8)}`,
    telemetry_id: input.telemetry,
    value_source: 'ENGINEERING',
    op: monitorOp,
  };
  if (Array.isArray(input.value) && input.value.length === 2) {
    criterion.lower = input.value[0];
    criterion.upper = input.value[1];
  } else if (input.value !== undefined) {
    criterion.value = input.value;
  }
  if (input.tolerance !== undefined) {
    criterion.op = 'approximately_equal';
    criterion.tolerance_mode = 'absolute';
    criterion.absolute_tolerance = input.tolerance;
  }
  const rule: Json = {
    rule_id: ruleId,
    name: input.name,
    enabled: input.enabled !== false,
    severity: input.onFail === 'ABORT_TEST' ? 'CRITICAL' : 'WARNING',
    alarm_action: input.onFail ?? 'ALARM',
    alarm_direction: 'WHEN_FALSE',
    judgement_interval: interval,
    assertion: { logic: 'AND', criteria: [criterion] },
  };
  const report = normalizePlot(input.plot);
  if (report) rule.report = report;
  return { rule, report };
}

export function buildSpecificationFromSimpleDraft(modelId: string, input: SimpleDraftInput): Json {
  const steps = (input.steps ?? []).map((item, index) => {
    const triggerAtoms = toCriteriaList(item.trigger);
    const expectAtoms = toCriteriaList(item.expect);
    const kind = item.kind ?? (item.command ? 'COMMAND' : expectAtoms.length ? 'VERDICT' : 'TEXT');
    const dispatch: Json = {
      mode: triggerAtoms.length ? 'CONDITION' : (item.delaySeconds && item.delaySeconds > 0 ? 'DELAY' : 'IMMEDIATE'),
      anchor: item.anchor ?? 'PREVIOUS_STEP',
      delay_ms: Math.max(0, Math.round((item.delaySeconds ?? 0) * 1000)),
    };
    if (triggerAtoms.length) {
      dispatch.timeout_ms = Math.max(1000, Math.round((item.triggerTimeoutSeconds ?? 30) * 1000));
      dispatch.criteria_group = { logic: 'AND', atoms: triggerAtoms };
    }
    const step: Json = {
      step_id: item.stepId?.trim() || `step-${index + 1}-${randomUUID().slice(0, 8)}`,
      sequence: index + 1,
      step_kind: kind,
      step_name: item.name,
      dispatch,
    };
    if (item.description) step.description = item.description;
    if (item.requireManualConfirm) step.require_manual_confirm = true;
    if (item.establishesAnchor) step.establishes_anchor = item.establishesAnchor;
    if (kind === 'COMMAND' && item.command) {
      const payload: Json = {
        command_source: item.command.binResourceId ? 'bin' : 'protocol',
        ...(item.command.commandId ? { command_id: item.command.commandId } : {}),
        ...(item.command.protocolResourceId ? { protocol_resource_id: item.command.protocolResourceId } : {}),
        ...(item.command.binResourceId ? { bin_resource_id: item.command.binResourceId } : {}),
        ...(item.command.interfaceId ? { interface_id: item.command.interfaceId } : {}),
        ...(item.command.interfaceName ? { interface_name: item.command.interfaceName } : {}),
        ...(item.command.parameters ? { parameters: item.command.parameters } : {}),
      };
      step.payload = payload;
    }
    if (expectAtoms.length) {
      const report = normalizePlot(item.plot);
      step.expectation = {
        logic: item.expectLogic ?? 'AND',
        timeout_ms: Math.max(1000, Math.round((item.timeoutSeconds ?? 15) * 1000)),
        ...(item.stableSeconds && item.stableSeconds > 0 ? { stable_for_ms: Math.round(item.stableSeconds * 1000) } : {}),
        atoms: expectAtoms,
        ...(report ? { report } : {}),
      };
    }
    return step;
  });

  const spec: Json = {
    schema_version: '2.0',
    specification_id: input.specificationId?.trim() || randomUUID(),
    name: input.name,
    model_id: modelId,
    version: input.version ?? '1.0',
    ...(input.folder?.trim() ? { folder: input.folder.trim() } : {}),
    review_status: 'DRAFT',
    steps,
  };

  const monitors = input.monitors ?? [];
  if (monitors.length) {
    const built = monitors.map((m, i) => toMonitorRule(m, i));
    const reportByRule: Json = {};
    for (const item of built) {
      if (item.report) reportByRule[String(item.rule.rule_id)] = item.report;
    }
    spec.monitoring_snapshot = {
      profile: {
        document_type: 'vtm.monitoring-profile',
        schema_version: '1.0',
        profile_id: `inline-${spec.specification_id}`,
        name: `${input.name} 过程监视`,
        version: input.version ?? '1.0',
        groups: [{ group_id: 'inline-default', name: '过程监视', rules: built.map(item => item.rule) }],
      },
      ...(Object.keys(reportByRule).length ? { reportByRule } : {}),
    };
  }
  return spec;
}
