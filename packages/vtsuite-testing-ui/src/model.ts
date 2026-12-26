import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import type { IncrementMode } from '../../vtsuite-monitoring/src/counter.js';

export type Json = Record<string, unknown>;
export type Phase = 'author' | 'review' | 'run';
export type StepKind = 'COMMAND' | 'VERDICT' | 'TEXT' | 'CONDITIONAL_SINGLE' | 'CALL' | 'JUMP';
export type Atom = Json & {
  kind: 'STRUCTURED' | 'FORMULA';
  telemetry_name?: string;
  telemetry_ref?: string | { telemetryId: string; sourceId: string; packetId: string };
  source_id?: string;
  packet_id?: string;
  op?: string;
  value?: string | number;
  value_source?: 'ENGINEERING' | 'RAW';
  tolerance_mode?: string;
  absolute_tolerance?: number;
  relative_tolerance?: number;
  counter_increment?: number;
  increment?: number;
  increment_mode?: IncrementMode;
  expression?: string;
  partial_logic?: boolean;
};
export type Expectation = Json & {
  mode?: string;
  timeout_ms?: number;
  stable_for_ms?: number;
  start_delay_ms?: number;
  after_condition_delay_ms?: number;
  max_age_ms?: number;
  logic?: 'AND' | 'OR';
  atoms: Atom[];
  report?: ReportOptions;
};
export type Dispatch = Json & { mode?: string; anchor?: string; delay_ms?: number; timeout_ms?: number; after_condition_delay_ms?: number; criteria_group?: Expectation | null };
export type Payload = Json & {
  special_command?: import('./special-commands.js').SpecialCommand;
  dispatch_mode?: string;
  command_source?: string;
  command_id?: string;
  protocol_resource_id?: string;
  bin_resource_id?: string;
  scene_frame?: { number: number; total: number; sha256: string };
  firmware_resource_id?: string;
  parameters?: Json;
  memory_writes?: Json[];
  physical_commands?: Json[];
  conditional_branches?: Branch[];
  target_type?: string;
  interface_id?: string;
  interface_name?: string;
  call_specification_id?: string;
  publication_revision?: number;
};
export type Branch = Json & { branch_id: string; name?: string; dispatch?: Dispatch; criteria_group?: Expectation; payload?: Payload; expectation?: Expectation };
export type StepGroup = {id:string; name:string};
export type Step = Json & {
  step_group?: StepGroup;
  step_id: string;
  sequence: number;
  step_kind: StepKind;
  step_name: string;
  description?: string;
  require_manual_confirm?: boolean;
  establishes_anchor?: string;
  target_step_id?: string;
  dispatch?: Dispatch;
  payload?: Payload;
  expectation?: Expectation;
};
export type Specification = Json & {
  schema_version: '2.0';
  specification_id: string;
  name: string;
  model_id: string;
  version: string;
  folder?: string;
  review_status: string;
  revision?: string;
  steps: Step[];
  end_strategy?: EndStrategy;
  endStrategy?: EndStrategy;
  monitoring_snapshot?: Json;
  telemetry_interruption_warning?: { enabled: boolean; timeout_ms: number };
};
export type FrozenCommand = Json & {
  physical_step_id?: string;
  command_id?: string;
  target_type?: string;
  command_payload_hex?: string;
  wire_hex?: string;
  payload_sha256?: string;
  interface_snapshot?: Json;
};
export type VersionNote = { label: string; pinned: boolean; gitRef: string };
export type Publication = Json & {
  versionNote?: VersionNote | null;
  read_only_snapshot?: boolean;
  source_error?: string;
  specification_id: string;
  publication_revision: number;
  published_at_utc?: string;
  specification?: Specification;
  linked_bin_updates?: string[];
  frozen_steps?: Json[];
  monitoring_snapshot?: Json;
};
export type Preflight = Json & {
  errors: unknown[];
  warnings: unknown[];
  frozen_steps: Json[];
  hash?: string;
};
export type PreviewRow = Json & { row_number: number; original?: unknown; step?: Step; status?: string; diagnostics?: unknown[] };
export type Preview = { preview_id: string; revision: string; format: string; rows: PreviewRow[]; specification: Specification };
export type EndStrategy = {
  mode: 'IMMEDIATE' | 'FIXED_DURATION' | 'UNTIL_CONDITION' | 'MANUAL';
  durationSeconds?: number;
  durationMs?: number;
  timeoutSeconds?: number;
  timeoutMs?: number;
  startDelayMs?: number;
  stableForMs?: number;
  afterConditionDelayMs?: number;
  criteriaGroup?: Expectation;
  criteria_group?: Expectation;
};
export type QueueItem = Json & {
  queueItemId: string; specificationId: string; publicationRevision: number; name: string; selectedSteps: string[];
  t0PresetSeconds?: number; f0OffsetSeconds?: number;
  sendCommands?: boolean;
  endStrategy?: EndStrategy;
};
export type RunStep = Json & {
  stepId: string; name?: string; status: string; phase?: string;
  diagnostics?: unknown; triggerDiagnostics?: unknown; triggerMetAtUtc?: string; triggerLogic?: string;
  startedAtUtc?: string; finishedAtUtc?: string;
};
export type Abnormal = Json & { abnormalId: string; stepId?: string; code?: string; message?: string; timestampUtc?: string; acknowledgements?: Json[] };
export type Run = Json & {
  archiveStatus?: 'ARCHIVED' | 'PENDING' | 'UNPERSISTED';
  archiveMessage?: string;
  runId: string; mode: 'EXECUTE' | 'JUDGE'; status: string; name?: string; specificationId?: string; publicationRevision?: number;
  sendCommands?: boolean; activePhase?: string; monitorFailed?: boolean;
  postMonitorPhase?: 'START_DELAY' | 'WAITING_CONDITION' | 'STABILIZING' | 'AFTER_CONDITION_DELAY';
  postMonitorStableElapsedMs?: number;
  endStrategy?: EndStrategy; postMonitorElapsedMs?: number; postMonitorRemainingMs?: number;
  stepId?: string; currentStepIndex?: number; elapsedMs?: number; t0ElapsedMs?: number; f0ElapsedMs?: number;
  steps: RunStep[]; abnormals: Abnormal[];
  confirmation?: { stepId: string; bindingMessage: string; commands: FrozenCommand[]; expiresUtcMs?: number };
};
export type Call = <T extends object = Json>(method: string, args?: Json) => Promise<T>;

export const stepKinds: Record<StepKind, string> = {
  COMMAND: '发令', VERDICT: '纯判读', TEXT: '说明', CONDITIONAL_SINGLE: '单选分支', CALL: '引用细则', JUMP: '跳转',
};
export const statusLabels: Record<string, string> = {
  DRAFT: '草稿', PENDING_REVIEW: '待审核', APPROVED: '已发布', RUNNING: '运行中', WAITING_CONFIRMATION: '等待人工确认',
  WAITING: '等待中', PENDING: '待执行', PAUSED: '已暂停', PASS: '通过', FAIL: '失败', STOPPED: '已停止', NOT_RUN: '未执行',
  ABORTED: '已中止', SKIPPED: '已跳过', SKIPPED_BY_SELECTION: '未选择', SKIPPED_BY_FLOW: '已跳过', TIMEOUT: '超时', COMPLETED: '已完成',
  VALID: '可导入', OK: '可导入', WARNING: '待核对', ERROR: '阻断', TEXT: '已转说明', MATCHED: '可导入',
};
export const statusTone = (status: string) => {
  if (['PASS', 'APPROVED', 'VALID', 'OK', 'MATCHED', 'COMPLETED'].includes(status)) return 'good';
  if (['FAIL', 'ERROR', 'ABORTED', 'TIMEOUT'].includes(status)) return 'bad';
  if (['WAITING_CONFIRMATION', 'WARNING', 'PAUSED', 'PENDING_REVIEW'].includes(status)) return 'warn';
  if (['WAITING', 'RUNNING'].includes(status)) return 'active';
  return 'neutral';
};
export const isLive = (status: string) => ['RUNNING', 'WAITING_CONFIRMATION', 'PAUSED', 'WAITING'].includes(status);
export const newId = (prefix: string) => prefix + '-' + globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 20);
export const makeStep = (kind: StepKind = 'TEXT'): Step => ({
  step_id: newId('step'), sequence: 0, step_kind: kind, step_name: '', description: '',
  dispatch: { mode: 'IMMEDIATE', anchor: 'TEST_STARTED', delay_ms: 0 },
  ...(kind === 'COMMAND' ? { payload: { dispatch_mode: 'FIXED', command_source: 'protocol_command', parameters: {} } } : {}),
  ...(kind === 'CONDITIONAL_SINGLE' ? { payload: { dispatch_mode: 'CONDITIONAL_SINGLE', conditional_branches: [] } } : {}),
});
export function changeStepKind(step: Step, kind: StepKind): Step {
  if (kind === step.step_kind) return step;
  const payload = step.payload ? { ...step.payload } : {};
  if (kind === 'CONDITIONAL_SINGLE') {
    payload.dispatch_mode = 'CONDITIONAL_SINGLE';
    payload.conditional_branches ??= [];
  } else {
    if (payload.dispatch_mode === 'CONDITIONAL_SINGLE') payload.dispatch_mode = 'FIXED';
    delete payload.conditional_branches;
  }
  return { ...step, step_kind: kind, payload };
}
export const makeSpecification = (modelId: string, name = ''): Specification => ({
  schema_version: '2.0', specification_id: newId('spec'), name, model_id: modelId, version: '1.0', review_status: 'DRAFT', steps: [],
});
// Resolve automatic labels for copies and split runs without mutating the
// original group. Manual naming is validated by the authoring dialog.
export function availableGroupName(base:string, names:Set<string>) {
  let name=base;
  for (let i=2;names.has(name);i++) name=base+' '+i;
  names.add(name);
  return name;
}

// Groups are annotations on contiguous runs, never executable rows. Keep the
// first run's identity when an edit divides it. A split in a read-only expanded
// publication must also get the same identity on every render.
export function normalizeStepGroups(steps:Step[], previous?:Step[]):Step[] {
  if (!steps.some(s=>s.step_group !== undefined)) return steps;
  const used = new Set(steps.map(s=>s.step_group?.id));
  const names = new Set(steps.map(s=>String(s.step_group?.name ?? '').trim()));
  const seen = new Set<string>();
  const known = previous && new Set(previous.map(s=>s.step_id));
  let out = steps;
  const replace = (i:number, group?:StepGroup) => {
    if (out === steps) out = steps.slice();
    const step = {...steps[i]};
    if (group) step.step_group = {...group};
    else delete step.step_group;
    out[i] = step;
  };
  let active:StepGroup|undefined, original:string|undefined;
  for (let i=0;i<steps.length;i++) {
    const group = steps[i].step_group;
    // Inserting a new command or batch inside a group extends it. Existing
    // steps explicitly removed from the group must stay outside.
    if (active && known && !group && !known.has(steps[i].step_id)) {
      let end=i+1;
      while (end<steps.length && !steps[end].step_group && !known.has(steps[end].step_id)) end++;
      if (steps[end]?.step_group?.id === original) {
        for (;i<end;i++) replace(i,active);
        i--;
        continue;
      }
    }
    if (!group || typeof group.id !== 'string' || !group.id.trim() ||
        typeof group.name !== 'string' || !group.name.trim()) {
      if (group !== undefined) replace(i);
      active=undefined; original=undefined;
      continue;
    }
    if (!active || original !== group.id) {
      original=group.id;
      let id=original, name=group.name.trim();
      if (seen.has(id)) {
        name=availableGroupName(name,names);
        id='step-group-split-'+steps[i].step_id;
        while (used.has(id)) id+='-';
        used.add(id);
      }
      seen.add(original);
      active={id,name};
    }
    if (active.id !== group.id || active.name !== group.name) replace(i,active);
  }
  return out;
}
export const withSteps = (spec: Specification, steps: Step[]): Specification => ({
  ...spec, steps: normalizeStepGroups(steps,spec.steps).map((step, index) => ({ ...step, sequence: index + 1 })),
});
export const publicRef = (publication: Publication) => ({
  specificationId: publication.specification_id, publicationRevision: publication.publication_revision,
});
export const asJson = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
export function textOf(value: unknown): string {
  if (value == null || value === '') return '';
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(' / ');
  if (typeof value !== 'object') return String(value);
  const object = asJson(value);
  return String(object.message ?? object.reason ?? object.detail ?? object.code ?? JSON.stringify(value));
}
export function localTime(value?: string) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false, fractionalSecondDigits: 3, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
export { describeExpectation, preflightIssue, preflightText, summarizeDispatch, summarizeExpectation } from './review-text.js';
export type TelemetryIdentity = { telemetryId: string; sourceId: string; packetId: string };
export function bindTelemetry(identity: TelemetryIdentity): Pick<Atom, 'telemetry_ref' | 'source_id' | 'packet_id'> {
  return { telemetry_ref: identity.sourceId && identity.packetId ? identity : identity.telemetryId,
    source_id: identity.sourceId, packet_id: identity.packetId };
}
export function telemetryIdentity(atom: Atom): TelemetryIdentity {
  if (atom.telemetry_ref && typeof atom.telemetry_ref === 'object') return atom.telemetry_ref;
  return { telemetryId: atom.telemetry_ref ?? String(atom.telemetry_id ?? ''), sourceId: atom.source_id ?? '', packetId: atom.packet_id ?? '' };
}
export function telemetryAtom(definition: Json): Atom {
  const identity = asJson(definition.identity);
  const name = String(definition.name || definition.displayName || '').trim();
  return { ...(name ? { telemetry_name: name } : {}), kind: 'STRUCTURED', ...bindTelemetry({
    telemetryId: String(identity.telemetryId ?? definition.telemetryId ?? definition.id ?? ''),
    sourceId: String(identity.sourceId ?? definition.sourceId ?? ''),
    packetId: String(identity.packetId ?? definition.packetId ?? ''),
  }), value_source: 'ENGINEERING', op: 'equal', value: '' };
}
export function rebindTelemetry(atom: Atom, next: TelemetryIdentity, name?: string): Atom {
  const previous = telemetryIdentity(atom);
  const updated: Atom = { ...atom, ...bindTelemetry(next) };
  if (previous.telemetryId !== next.telemetryId || previous.sourceId !== next.sourceId || previous.packetId !== next.packetId) {
    if (updated.op === 'enum_equal') {
      updated.op = 'equal';
      updated.value = '';
      delete updated.enum_label;
    }
    delete updated.telemetry_name;
    delete updated.wrap_modulus;
    delete updated.telemetry_width_bits;
  }
  if (name) updated.telemetry_name = name;
  return updated;
}

/** Fill unfinished structured criteria first, keeping their targets and operators intact. */
export function bindPickedTelemetry(atoms: Atom[], definitions: Json[], editingIndex = -1, mode: 'fill' | 'replace' = 'fill'): Atom[] {
  const picks = definitions.map(telemetryAtom).filter(atom => telemetryIdentity(atom).telemetryId.trim());
  let next = 0;
  const editing = atoms[editingIndex];
  if (mode === 'replace') {
    if (editing?.kind !== 'STRUCTURED' || !picks.length) return atoms;
    const result = atoms.slice();
    result[editingIndex] = rebindTelemetry(editing, telemetryIdentity(picks[0]), picks[0].telemetry_name);
    return result.concat(picks.slice(1));
  }
  let preferred: Atom | undefined;
  if (editing?.kind === 'STRUCTURED' && picks.length) {
    const previous = telemetryIdentity(editing);
    const selected = telemetryIdentity(picks[0]);
    if (!previous.telemetryId.trim() || (previous.telemetryId === selected.telemetryId &&
      (!previous.sourceId || !previous.packetId) && (previous.sourceId !== selected.sourceId || previous.packetId !== selected.packetId))) {
      preferred = rebindTelemetry(editing, selected, picks[0].telemetry_name);
      next++;
    }
  }
  const bound = atoms.map((atom, index) => {
    if (index === editingIndex && preferred) return preferred;
    if (next >= picks.length || atom.kind === 'FORMULA' || telemetryIdentity(atom).telemetryId.trim()) return atom;
    const pick = picks[next++];
    return rebindTelemetry(atom, telemetryIdentity(pick), pick.telemetry_name);
  });
  return bound.concat(picks.slice(next));
}

/** The old UI displayed "absolute" but omitted the mode unless the dropdown changed.
 * Only repair that exact draft shape, at save/submission. Never rewrite a publication. */
export function normalizeDraftTolerances(draft: Specification): Specification {
  let changed = false;
  function fixGroup(group: Expectation): Expectation {
    if (!Array.isArray(group.atoms)) return group;
    const atoms = group.atoms.map(atom => {
      if (atom.kind !== 'STRUCTURED' || atom.op !== 'approximately_equal' || atom.value_source === 'RAW'
        || atom.tolerance_mode != null || atom.relative_tolerance != null
        || typeof atom.absolute_tolerance !== 'number' || !Number.isFinite(atom.absolute_tolerance) || atom.absolute_tolerance < 0) return atom;
      changed = true;
      return { ...atom, tolerance_mode: 'absolute' };
    });
    return { ...group, atoms };
  }
  function fixCriteria<T extends Step | Branch>(item: T): T {
    return { ...item,
      ...(item.criteria_group ? { criteria_group: fixGroup(item.criteria_group as Expectation) } : {}),
      ...(item.dispatch?.criteria_group ? { dispatch: { ...item.dispatch, criteria_group: fixGroup(item.dispatch.criteria_group) } } : {}),
      ...(item.expectation ? { expectation: fixGroup(item.expectation) } : {}),
    };
  }
  const steps = draft.steps.map(step => {
    const updated = fixCriteria(step);
    const branches = step.payload?.conditional_branches;
    if (Array.isArray(branches)) updated.payload = { ...step.payload, conditional_branches: branches.map(fixCriteria) };
    return updated;
  });
  const end = draft.end_strategy ?? draft.endStrategy;
  const criteriaGroup = end?.criteriaGroup && fixGroup(end.criteriaGroup);
  return changed ? { ...draft, steps, ...(criteriaGroup ? {
    [draft.end_strategy ? 'end_strategy' : 'endStrategy']: { ...end, criteriaGroup },
  } : {}) } : draft;
}

export function evidenceIdentity(evidence: Json): Partial<TelemetryIdentity> {
  const identity = asJson(evidence.identity);
  const reference = typeof evidence.reference === 'string' ? evidence.reference.split('/') : [];
  const explicit = reference.length === 3 && reference.every(Boolean);
  const sourceId = identity.sourceId ?? evidence.sourceId ?? evidence.source_id ?? (explicit ? reference[0] : undefined);
  const packetId = identity.packetId ?? evidence.packetId ?? evidence.packet_id ?? (explicit ? reference[1] : undefined);
  const telemetryId = identity.telemetryId ?? evidence.telemetryId ?? (explicit ? reference[2] : evidence.telemetry_id);
  return {
    ...(typeof sourceId === 'string' && sourceId ? { sourceId } : {}),
    ...(typeof packetId === 'string' && packetId ? { packetId } : {}),
    ...(typeof telemetryId === 'string' && telemetryId ? { telemetryId } : {}),
  };
}
export function normalizeHistoryEvidence(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeHistoryEvidence);
  if (!value || typeof value !== 'object') return value;
  const evidence = value as Json;
  const identity = evidenceIdentity(evidence);
  const result = Object.fromEntries(Object.entries(evidence).map(([field, item]) =>
    [field, field === 'referenced_sample' && item && typeof item === 'object'
      ? { ...asJson(item), ...identity } : normalizeHistoryEvidence(item)]));
  return { ...result, ...identity };
}
export function publicationCommands(frozenSteps: Json[]): FrozenCommand[] {
  return frozenSteps.flatMap(entry => {
    const commands = (entry.compiled_commands ?? []) as FrozenCommand[];
    const branches = (entry.compiled_branches ?? []) as Json[];
    return [...commands, ...branches.flatMap(branch => (branch.compiled_commands ?? []) as FrozenCommand[])];
  });
}
export function counterAtom(atom: Atom, mode: IncrementMode): Atom {
  const next: Atom = { ...switchValueSource(atom, 'RAW'), op: 'counter_increment', increment_mode: mode };
  delete next.value;
  delete next.increment;
  delete next.counter_increment;
  if (mode === 'exact') next.increment = atom.increment ?? atom.counter_increment ?? 1;
  return next;
}
export function switchValueSource(atom: Atom, valueSource: 'ENGINEERING' | 'RAW'): Atom {
  const updated: Atom = { ...atom, value_source: valueSource, value: '' };
  if (updated.op === 'enum_equal') updated.op = 'equal';
  delete updated.enum_label;
  delete updated.lower;
  delete updated.upper;
  delete updated.raw_target;
  delete updated.raw_lower;
  delete updated.raw_upper;
  return updated;
}
export function move<T>(items: T[], from: number, to: number) {
  if (from < 0 || to < 0 || from >= items.length || to >= items.length || from === to) return items;
  const copy = items.slice();
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
}
