import type { Atom, Expectation, Json, Step } from './step.js';

export const INITIAL_PHASE_ID = '__vts_initial_setup__';
export const GLOBAL_MONITOR_GROUP_ID = '__vts_global_monitors__';

export type PhaseEnterMode = 'IMMEDIATE' | 'AFTER_PREVIOUS' | 'CONDITION';
export type PhaseExitMode = 'STEPS_COMPLETED' | 'NEXT_PHASE' | 'CONDITION' | 'DURATION' | 'PARENT_EXIT' | 'SESSION_END';

export interface PhaseBoundary {
  mode: PhaseEnterMode | PhaseExitMode;
  duration_ms?: number;
  timeout_ms?: number;
  stable_for_ms?: number;
  max_age_ms?: number;
  logic?: 'AND' | 'OR';
  atoms?: Atom[];
}

export interface TestPhase {
  phase_id: string;
  name: string;
  kind?: 'INITIAL' | 'PHASE';
  parent_phase_id?: string;
  source_template_id?: string;
  description?: string;
  enter?: PhaseBoundary;
  exit?: PhaseBoundary;
}

export type PhaseRuleEndMode = 'PHASE_END' | 'DURATION' | 'UNTIL_PHASE_END' | 'SESSION_END';

export interface PhaseRuleBinding {
  phase_id: string;
  start_delay_ms?: number;
  end_mode: PhaseRuleEndMode;
  duration_ms?: number;
  until_phase_id?: string;
}

const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

const newPhaseUid = (prefix: string) =>
  `${prefix}-${globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

export function isInitialPhase(phase?: Pick<TestPhase, 'phase_id' | 'kind'> | null): boolean {
  return !!phase && (phase.kind === 'INITIAL' || phase.phase_id === INITIAL_PHASE_ID);
}

export function normalizePhaseBoundary(raw: unknown, fallbackMode: PhaseBoundary['mode']): PhaseBoundary {
  const obj = asRecord(raw);
  const mode = typeof obj.mode === 'string' && obj.mode.trim()
    ? (obj.mode.trim() as PhaseBoundary['mode'])
    : fallbackMode;
  const atoms = Array.isArray(obj.atoms) ? (structuredClone(obj.atoms) as Atom[]) : undefined;
  const out: PhaseBoundary = { mode };
  if (typeof obj.duration_ms === 'number' && Number.isFinite(obj.duration_ms) && obj.duration_ms >= 0) {
    out.duration_ms = Math.round(obj.duration_ms);
  }
  if (typeof obj.timeout_ms === 'number' && Number.isFinite(obj.timeout_ms) && obj.timeout_ms >= 0) {
    out.timeout_ms = Math.round(obj.timeout_ms);
  }
  if (typeof obj.stable_for_ms === 'number' && Number.isFinite(obj.stable_for_ms) && obj.stable_for_ms >= 0) {
    out.stable_for_ms = Math.round(obj.stable_for_ms);
  }
  if (typeof obj.max_age_ms === 'number' && Number.isFinite(obj.max_age_ms) && obj.max_age_ms > 0) {
    out.max_age_ms = Math.round(obj.max_age_ms);
  }
  if (obj.logic === 'OR' || obj.logic === 'AND') out.logic = obj.logic;
  if (atoms?.length || mode === 'CONDITION') out.atoms = atoms ?? [];
  return out;
}

/** Order phases linearly: INITIAL first (if present), then top-level phases with each parent followed by its subphases. */
export function normalizePhases(input: unknown): TestPhase[] {
  if (!Array.isArray(input) || !input.length) return [];
  const seen = new Set<string>();
  const rawList: TestPhase[] = [];
  for (const item of input) {
    const obj = asRecord(item);
    const id = typeof obj.phase_id === 'string' ? obj.phase_id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const initial = obj.kind === 'INITIAL' || id === INITIAL_PHASE_ID;
    const parentId = !initial && typeof obj.parent_phase_id === 'string' && obj.parent_phase_id.trim()
      ? obj.parent_phase_id.trim()
      : undefined;
    rawList.push({
      phase_id: id,
      name: String(obj.name ?? '').trim() || (initial ? '初始设置' : '未命名阶段'),
      kind: initial ? 'INITIAL' : 'PHASE',
      ...(parentId ? { parent_phase_id: parentId } : {}),
      ...(typeof obj.source_template_id === 'string' && obj.source_template_id.trim()
        ? { source_template_id: obj.source_template_id.trim() } : {}),
      ...(typeof obj.description === 'string' && obj.description.trim()
        ? { description: obj.description.trim() } : {}),
      enter: normalizePhaseBoundary(obj.enter, initial ? 'IMMEDIATE' : 'AFTER_PREVIOUS'),
      exit: normalizePhaseBoundary(obj.exit, initial ? 'STEPS_COMPLETED' : 'NEXT_PHASE'),
    });
  }
  const byId = new Map(rawList.map(p => [p.phase_id, p]));
  // Clear orphaned or cyclic parent links (only 1-level or acyclic nesting under non-initial phases).
  for (const phase of rawList) {
    if (!phase.parent_phase_id) continue;
    const parent = byId.get(phase.parent_phase_id);
    if (!parent || isInitialPhase(parent) || parent.phase_id === phase.phase_id) {
      delete phase.parent_phase_id;
      continue;
    }
    const visited = new Set<string>([phase.phase_id]);
    let cursor: TestPhase | undefined = parent;
    let cyclic = false;
    while (cursor) {
      if (visited.has(cursor.phase_id)) { cyclic = true; break; }
      visited.add(cursor.phase_id);
      cursor = cursor.parent_phase_id ? byId.get(cursor.parent_phase_id) : undefined;
    }
    if (cyclic) delete phase.parent_phase_id;
  }

  const ordered: TestPhase[] = [];
  const emitted = new Set<string>();
  const emitSubtree = (phase: TestPhase) => {
    if (emitted.has(phase.phase_id)) return;
    emitted.add(phase.phase_id);
    ordered.push(phase);
    for (const child of rawList) {
      if (child.parent_phase_id === phase.phase_id) emitSubtree(child);
    }
  };
  for (const p of rawList) if (isInitialPhase(p)) emitSubtree(p);
  for (const p of rawList) if (!isInitialPhase(p) && !p.parent_phase_id) emitSubtree(p);
  for (const p of rawList) if (!emitted.has(p.phase_id)) emitSubtree(p);
  return ordered;
}

export function phaseDepth(phases: readonly TestPhase[], phaseId: string): number {
  const byId = new Map(phases.map(p => [p.phase_id, p]));
  let depth = 0;
  let current = byId.get(phaseId);
  while (current?.parent_phase_id && depth < 8) {
    depth++;
    current = byId.get(current.parent_phase_id);
  }
  return depth;
}

export function phaseDisplayName(phases: readonly TestPhase[], phaseId: string): string {
  const byId = new Map(phases.map(p => [p.phase_id, p]));
  const names: string[] = [];
  let current = byId.get(phaseId);
  let guard = 0;
  while (current && guard++ < 8) {
    names.unshift(current.name);
    current = current.parent_phase_id ? byId.get(current.parent_phase_id) : undefined;
  }
  return names.join(' / ');
}

/** Return all phases strictly after `phaseId` in timeline order (excluding ancestors of `phaseId`). */
export function laterPhasesFor(phases: readonly TestPhase[], phaseId: string): TestPhase[] {
  const normalized = normalizePhases(phases);
  const idx = normalized.findIndex(p => p.phase_id === phaseId);
  if (idx < 0) return [];
  return normalized.slice(idx + 1).filter(p => !isInitialPhase(p));
}

export function ensureInitialPhase(phases: readonly TestPhase[], description?: string): { phases: TestPhase[]; phase: TestPhase } {
  const list = normalizePhases(phases);
  const existing = list.find(isInitialPhase);
  if (existing) {
    if (description !== undefined && description !== existing.description) {
      const updated = { ...existing, description: description.trim() || undefined };
      return { phases: list.map(p => p.phase_id === existing.phase_id ? updated : p), phase: updated };
    }
    return { phases: list, phase: existing };
  }
  const initial: TestPhase = {
    phase_id: INITIAL_PHASE_ID,
    name: '初始设置',
    kind: 'INITIAL',
    ...(description?.trim() ? { description: description.trim() } : {}),
    enter: { mode: 'IMMEDIATE' },
    exit: { mode: 'STEPS_COMPLETED' },
  };
  return { phases: [initial, ...list], phase: initial };
}

export function createTestPhase(
  phases: readonly TestPhase[],
  options: { name?: string; parentPhaseId?: string; afterPhaseId?: string } = {},
): { phases: TestPhase[]; phase: TestPhase } {
  const list = normalizePhases(phases);
  const parent = options.parentPhaseId ? list.find(p => p.phase_id === options.parentPhaseId && !isInitialPhase(p)) : undefined;
  const existingNames = new Set(list.map(p => p.name));
  const baseName = (options.name ?? '').trim() || (parent ? `${parent.name} 子阶段` : '阶段');
  let finalName = (options.name ?? '').trim();
  if (!finalName || existingNames.has(finalName)) {
    let n = 1;
    while (existingNames.has(baseName + ' ' + n)) n++;
    finalName = baseName + ' ' + n;
  }
  const phase: TestPhase = {
    phase_id: newPhaseUid('phase'),
    name: finalName,
    kind: 'PHASE',
    ...(parent ? { parent_phase_id: parent.phase_id } : {}),
    enter: { mode: parent ? 'IMMEDIATE' : 'AFTER_PREVIOUS' },
    exit: { mode: 'NEXT_PHASE' },
  };
  const next = list.slice();
  if (options.afterPhaseId) {
    // Insert after the target phase and all of its descendants.
    const anchorIdx = next.findIndex(p => p.phase_id === options.afterPhaseId);
    if (anchorIdx >= 0) {
      let insertAt = anchorIdx + 1;
      const descendants = new Set<string>([options.afterPhaseId]);
      while (insertAt < next.length && next[insertAt].parent_phase_id && descendants.has(next[insertAt].parent_phase_id!)) {
        descendants.add(next[insertAt].phase_id);
        insertAt++;
      }
      next.splice(insertAt, 0, phase);
      return { phases: normalizePhases(next), phase };
    }
  }
  next.push(phase);
  return { phases: normalizePhases(next), phase };
}

/** Synchronize `step_group` with `phase_id` on steps belonging to phases, and order phased steps in phase timeline order. */
export function syncStepsWithPhases(steps: readonly Step[], phases: readonly TestPhase[]): Step[] {
  const normalized = normalizePhases(phases);
  if (!normalized.length) return steps.map((s, i) => ({ ...s, sequence: i + 1 }));
  const phaseMap = new Map(normalized.map(p => [p.phase_id, p]));
  const decorated = steps.map(step => {
    const pid = typeof step.phase_id === 'string' ? step.phase_id : '';
    if (!pid) return step;
    const phase = phaseMap.get(pid);
    if (!phase) {
      const cleaned = { ...step };
      delete cleaned.phase_id;
      if (cleaned.step_group?.id === pid) delete cleaned.step_group;
      return cleaned;
    }
    const label = phaseDisplayName(normalized, pid);
    if (step.step_group?.id === pid && step.step_group?.name === label) return step;
    return { ...step, step_group: { id: pid, name: label } };
  });

  // Group phased steps in phase timeline order while keeping unphased steps after phased blocks (or in relative order).
  const buckets = new Map<string, Step[]>();
  const unphased: Step[] = [];
  for (const step of decorated) {
    if (step.phase_id && phaseMap.has(step.phase_id)) {
      const arr = buckets.get(step.phase_id) ?? [];
      arr.push(step);
      buckets.set(step.phase_id, arr);
    } else {
      unphased.push(step);
    }
  }
  const ordered: Step[] = [];
  for (const phase of normalized) {
    const items = buckets.get(phase.phase_id);
    if (items?.length) ordered.push(...items);
  }
  ordered.push(...unphased);
  return ordered.map((step, i) => (step.sequence === i + 1 ? step : { ...step, sequence: i + 1 }));
}

export function readPhaseBindings(snapshot: unknown): Record<string, PhaseRuleBinding> {
  const raw = asRecord(asRecord(snapshot).phaseBindings);
  const out: Record<string, PhaseRuleBinding> = {};
  for (const [ruleId, value] of Object.entries(raw)) {
    const obj = asRecord(value);
    const phaseId = typeof obj.phase_id === 'string' ? obj.phase_id.trim() : '';
    if (!ruleId || !phaseId) continue;
    const endMode: PhaseRuleEndMode =
      obj.end_mode === 'DURATION' || obj.end_mode === 'UNTIL_PHASE_END' || obj.end_mode === 'SESSION_END'
        ? obj.end_mode : 'PHASE_END';
    out[ruleId] = {
      phase_id: phaseId,
      ...(typeof obj.start_delay_ms === 'number' && obj.start_delay_ms > 0 ? { start_delay_ms: Math.round(obj.start_delay_ms) } : {}),
      end_mode: endMode,
      ...(endMode === 'DURATION' && typeof obj.duration_ms === 'number' && obj.duration_ms > 0
        ? { duration_ms: Math.round(obj.duration_ms) } : {}),
      ...(endMode === 'UNTIL_PHASE_END' && typeof obj.until_phase_id === 'string' && obj.until_phase_id.trim()
        ? { until_phase_id: obj.until_phase_id.trim() } : {}),
    };
  }
  return out;
}

/** Update a MonitoringRule's interval/timing fields to match its PhaseRuleBinding so C++ MonitoringRuntime runs it directly. */
export function applyPhaseRuleBinding(rule: Json, binding?: PhaseRuleBinding): Json {
  if (!binding) return rule;
  const copy = structuredClone(rule);
  const interval = asRecord(copy.judgement_interval);
  const timing = asRecord(copy.timing);
  copy.timing = {
    ...timing,
    start_delay_ms: binding.start_delay_ms && binding.start_delay_ms > 0 ? Math.round(binding.start_delay_ms) : 0,
  };
  copy.judgement_interval = {
    ...interval,
    requirement: interval.requirement ?? 'HOLD',
    start: {
      ...asRecord(interval.start),
      type: 'IMMEDIATE',
      entry_window_ms: 0,
      logic: 'AND',
      criteria: [],
    },
    end: binding.end_mode === 'DURATION'
      ? {
          type: 'DURATION',
          duration_ms: Math.max(1, Math.round(binding.duration_ms ?? 10000)),
          logic: 'AND',
          criteria: [],
        }
      : {
          type: 'SESSION_END',
          duration_ms: asRecord(interval.end).duration_ms ?? 50000,
          logic: 'AND',
          criteria: [],
        },
  };
  return copy;
}

export function describePhaseBoundary(boundary: PhaseBoundary | undefined, kind: 'enter' | 'exit', isInitial = false): string {
  if (isInitial) return kind === 'enter' ? '测试启动立即执行' : '初始化步骤完成后结束';
  const mode = boundary?.mode ?? (kind === 'enter' ? 'AFTER_PREVIOUS' : 'NEXT_PHASE');
  if (kind === 'enter') {
    if (mode === 'IMMEDIATE') return '立即进入';
    if (mode === 'AFTER_PREVIOUS') return '前序阶段完成后进入';
    const count = boundary?.atoms?.length ?? 0;
    const limit = boundary?.timeout_ms && boundary.timeout_ms > 0 ? ` · 限时 ${boundary.timeout_ms / 1000}s` : '';
    const stable = boundary?.stable_for_ms && boundary.stable_for_ms > 0 ? ` · 防抖 ${boundary.stable_for_ms / 1000}s` : '';
    return (count ? `条件满足 (${count} 项)` : '待配置进入条件') + stable + limit;
  }
  if (mode === 'NEXT_PHASE') return '下一阶段进入时退出';
  if (mode === 'STEPS_COMPLETED') return '本阶段步骤完成后退出';
  if (mode === 'PARENT_EXIT') return '随父阶段退出';
  if (mode === 'SESSION_END') return '保持至测试结束';
  if (mode === 'DURATION') return `持续 ${(boundary?.duration_ms ?? 0) / 1000}s`;
  const count = boundary?.atoms?.length ?? 0;
  const stable = boundary?.stable_for_ms && boundary.stable_for_ms > 0 ? ` · 防抖 ${boundary.stable_for_ms / 1000}s` : '';
  return (count ? `条件满足 (${count} 项)` : '待配置退出条件') + stable;
}

export function describePhaseRuleBinding(binding: PhaseRuleBinding | undefined, phases: readonly TestPhase[]): string {
  if (!binding) return '全程 / 自定义区间';
  const delay = binding.start_delay_ms && binding.start_delay_ms > 0 ? `延迟 ${binding.start_delay_ms / 1000}s → ` : '';
  if (binding.end_mode === 'DURATION') {
    return `${delay}持续 ${(binding.duration_ms ?? 10000) / 1000}s`;
  }
  if (binding.end_mode === 'UNTIL_PHASE_END' && binding.until_phase_id) {
    const target = phases.find(p => p.phase_id === binding.until_phase_id);
    return `${delay}直到「${target?.name ?? '后续阶段'}」结束`;
  }
  if (binding.end_mode === 'SESSION_END') {
    return `${delay}直到测试结束`;
  }
  return `${delay}本阶段结束`;
}

/** Duplicate an entire phase subtree (including its steps and phase-bound monitor rules) for A -> B -> A' -> C workflows. */
export function duplicatePhaseSubtree<TSpec extends Json & { steps: Step[]; phases?: TestPhase[]; monitoring_snapshot?: Json }>(
  spec: TSpec,
  targetPhaseId: string,
): { specification: TSpec; newPhaseId: string } | undefined {
  const phases = normalizePhases(spec.phases);
  const rootPhase = phases.find(p => p.phase_id === targetPhaseId);
  if (!rootPhase || isInitialPhase(rootPhase)) return undefined;

  // Collect rootPhase + all descendants in order.
  const subtreeIds = new Set<string>([rootPhase.phase_id]);
  const subtreePhases: TestPhase[] = [rootPhase];
  for (const p of phases) {
    if (p.parent_phase_id && subtreeIds.has(p.parent_phase_id)) {
      subtreeIds.add(p.phase_id);
      subtreePhases.push(p);
    }
  }

  const existingNames = new Set(phases.map(p => p.name));
  const phaseIdMap = new Map<string, string>();
  const clonedPhases: TestPhase[] = subtreePhases.map((p, idx) => {
    const newId = newPhaseUid('phase');
    phaseIdMap.set(p.phase_id, newId);
    let name = p.name;
    if (idx === 0) {
      const base = `${p.name} 副本`;
      name = base;
      for (let n = 2; existingNames.has(name); n++) name = `${base} ${n}`;
    }
    existingNames.add(name);
    return {
      ...structuredClone(p),
      phase_id: newId,
      name,
      ...(p.parent_phase_id && phaseIdMap.has(p.parent_phase_id)
        ? { parent_phase_id: phaseIdMap.get(p.parent_phase_id) }
        : p.parent_phase_id ? { parent_phase_id: p.parent_phase_id } : {}),
    };
  });

  // Insert cloned phases right after the original subtree.
  const lastSubtreeId = subtreePhases.at(-1)!.phase_id;
  const insertPhaseIdx = phases.findIndex(p => p.phase_id === lastSubtreeId) + 1;
  const nextPhases = normalizePhases([
    ...phases.slice(0, insertPhaseIdx),
    ...clonedPhases,
    ...phases.slice(insertPhaseIdx),
  ]);

  // Clone steps belonging to subtreePhases, remapping internal jump targets and clearing duplicate T0 anchors.
  const stepIdMap = new Map<string, string>();
  const sourceSteps = spec.steps.filter(s => s.phase_id && subtreeIds.has(s.phase_id));
  for (const s of sourceSteps) stepIdMap.set(s.step_id, newPhaseUid('step'));
  const clonedSteps: Step[] = sourceSteps.map(s => {
    const copy = structuredClone(s);
    copy.step_id = stepIdMap.get(s.step_id)!;
    copy.phase_id = phaseIdMap.get(s.phase_id!)!;
    if (copy.establishes_anchor === 'T0') delete copy.establishes_anchor;
    if (copy.target_step_id && stepIdMap.has(copy.target_step_id)) {
      copy.target_step_id = stepIdMap.get(copy.target_step_id);
    }
    return copy;
  });
  const syncedSteps = syncStepsWithPhases([...spec.steps, ...clonedSteps], nextPhases);

  // Clone monitor rules bound to subtreePhases.
  let nextSnapshot = spec.monitoring_snapshot ? structuredClone(spec.monitoring_snapshot) : undefined;
  if (nextSnapshot) {
    const bindings = readPhaseBindings(nextSnapshot);
    const profile = asRecord(nextSnapshot.profile);
    const groups = Array.isArray(profile.groups) ? profile.groups.map(asRecord) : [];
    const reports = asRecord(nextSnapshot.reportByRule);
    const sources = asRecord(nextSnapshot.sourceByRule);
    const newGroups: Json[] = [...groups];

    for (const oldPhase of subtreePhases) {
      const newPid = phaseIdMap.get(oldPhase.phase_id)!;
      const newPhaseObj = clonedPhases.find(p => p.phase_id === newPid)!;
      const clonedRules: Json[] = [];
      for (const g of groups) {
        const rules = Array.isArray(g.rules) ? g.rules.map(asRecord) : [];
        for (const r of rules) {
          const rid = String(r.rule_id ?? '');
          const b = bindings[rid];
          if (!b || b.phase_id !== oldPhase.phase_id) continue;
          const newRuleId = newPhaseUid('rule');
          const ruleCopy = structuredClone(r);
          ruleCopy.rule_id = newRuleId;
          if (Array.isArray(asRecord(ruleCopy.assertion).criteria)) {
            asRecord(ruleCopy.assertion).criteria = (asRecord(ruleCopy.assertion).criteria as Json[]).map(c => ({
              ...c, criterion_id: newPhaseUid('criterion'),
            }));
          }
          const newBinding: PhaseRuleBinding = {
            ...b,
            phase_id: newPid,
            ...(b.until_phase_id && phaseIdMap.has(b.until_phase_id)
              ? { until_phase_id: phaseIdMap.get(b.until_phase_id) } : {}),
          };
          bindings[newRuleId] = newBinding;
          if (reports[rid]) reports[newRuleId] = structuredClone(reports[rid]);
          sources[newRuleId] = { profileName: '本细则', groupName: newPhaseObj.name };
          clonedRules.push(applyPhaseRuleBinding(ruleCopy, newBinding));
        }
      }
      if (clonedRules.length) {
        newGroups.push({
          group_id: `phase-group-${newPid}`,
          name: newPhaseObj.name,
          rules: clonedRules,
        });
      }
    }
    nextSnapshot = {
      ...nextSnapshot,
      phaseBindings: bindings,
      reportByRule: reports,
      sourceByRule: sources,
      ...(Object.keys(profile).length ? { profile: { ...profile, groups: newGroups } } : {}),
    };
  }

  return {
    specification: {
      ...spec,
      phases: nextPhases,
      steps: syncedSteps,
      ...(nextSnapshot ? { monitoring_snapshot: nextSnapshot } : {}),
    },
    newPhaseId: clonedPhases[0].phase_id,
  };
}

/** Build a MonitoringTemplate payload from a single phase subtree or the entire specification's judgements. */
export function buildPhaseMonitoringTemplate(
  spec: Json & { name?: string; version?: string; phases?: TestPhase[]; monitoring_snapshot?: Json },
  options: { phaseId?: string; name: string; folder?: string; description?: string },
): Json {
  const allPhases = normalizePhases(spec.phases);
  const snapshot = asRecord(spec.monitoring_snapshot);
  const bindings = readPhaseBindings(snapshot);
  const profile = asRecord(snapshot.profile);
  const allGroups = Array.isArray(profile.groups) ? profile.groups.map(asRecord) : [];
  const allRules: Json[] = allGroups.flatMap(g => (Array.isArray(g.rules) ? g.rules.map(asRecord) : []));
  const reports = asRecord(snapshot.reportByRule);

  let exportedPhases: TestPhase[] = [];
  if (options.phaseId) {
    const root = allPhases.find(p => p.phase_id === options.phaseId);
    if (root) {
      const ids = new Set<string>([root.phase_id]);
      exportedPhases.push(root);
      for (const p of allPhases) {
        if (p.parent_phase_id && ids.has(p.parent_phase_id)) {
          ids.add(p.phase_id);
          exportedPhases.push(p);
        }
      }
    }
  } else {
    exportedPhases = allPhases.filter(p => !isInitialPhase(p) ||
      Object.values(bindings).some(b => b.phase_id === p.phase_id));
  }

  const exportedPhaseIds = new Set(exportedPhases.map(p => p.phase_id));
  const groups: Json[] = [];
  const templateBindings: Record<string, PhaseRuleBinding> = {};

  if (!options.phaseId) {
    // Include global/unbound rules first.
    const globalRules = allRules
      .filter(r => !bindings[String(r.rule_id ?? '')])
      .map(r => {
        const rid = String(r.rule_id ?? '');
        return reports[rid] ? { ...structuredClone(r), report: structuredClone(reports[rid]) } : structuredClone(r);
      });
    if (globalRules.length) {
      groups.push({ group_id: GLOBAL_MONITOR_GROUP_ID, name: '全程基础判读', rules: globalRules });
    }
  }

  for (const phase of exportedPhases) {
    const phaseRules = allRules
      .filter(r => bindings[String(r.rule_id ?? '')]?.phase_id === phase.phase_id)
      .map(r => {
        const rid = String(r.rule_id ?? '');
        const b = bindings[rid]!;
        templateBindings[rid] = {
          ...b,
          ...(b.end_mode === 'UNTIL_PHASE_END' && b.until_phase_id && !exportedPhaseIds.has(b.until_phase_id)
            ? { end_mode: 'PHASE_END', until_phase_id: undefined }
            : {}),
        };
        return reports[rid] ? { ...structuredClone(r), report: structuredClone(reports[rid]) } : structuredClone(r);
      });
    groups.push({
      group_id: `phase-group-${phase.phase_id}`,
      name: phaseDisplayName(exportedPhases, phase.phase_id),
      rules: phaseRules,
    });
  }

  if (!groups.length) {
    groups.push({ group_id: newPhaseUid('group'), name: options.name.trim() || '判读模板', rules: [] });
  }

  return {
    name: options.name.trim() || '新判读模板',
    folder: (options.folder ?? '').trim(),
    description: (options.description ?? '').trim(),
    profile: {
      document_type: 'vtm.monitoring-profile',
      schema_version: '1.0',
      profile_id: newPhaseUid('profile'),
      name: options.name.trim() || '新判读模板',
      description: (options.description ?? '').trim(),
      version: String(spec.version || '1.0'),
      groups,
      update_reminder: { enabled: false, threshold_seconds: 10 },
      ...(exportedPhases.length
        ? {
            metadata: {
              vtsuite_phase_template: {
                version: 1,
                phases: exportedPhases.map(p => ({
                  ...p,
                  // Top of an exported single-phase subtree becomes top-level inside the template.
                  ...(options.phaseId && p.phase_id === options.phaseId ? { parent_phase_id: undefined } : {}),
                })),
                phaseBindings: templateBindings,
              },
            },
          }
        : {}),
    },
  };
}

/** Insert a MonitoringTemplate (either a phase template or a standard rule template) into a Specification. */
export function insertTemplateIntoSpecification<TSpec extends Json & { specification_id?: string; name?: string; version?: string; steps: Step[]; phases?: TestPhase[]; monitoring_snapshot?: Json }>(
  spec: TSpec,
  templateDoc: Json,
  options: { targetPhaseId?: string; asPhases?: boolean } = {},
): { specification: TSpec; insertedPhaseIds: string[]; insertedRuleIds: string[] } {
  const tplProfile = asRecord(templateDoc.profile ?? templateDoc);
  const templateName = String(templateDoc.name ?? tplProfile.name ?? '判读模板').trim();
  const meta = asRecord(asRecord(tplProfile.metadata).vtsuite_phase_template);
  const templatePhases = normalizePhases(meta.phases);
  const templateBindings = readPhaseBindings({ phaseBindings: meta.phaseBindings });
  const tplGroups = Array.isArray(tplProfile.groups) ? tplProfile.groups.map(asRecord) : [];

  const currentPhases = normalizePhases(spec.phases);
  const existingNames = new Set(currentPhases.map(p => p.name));
  const snapshot = asRecord(spec.monitoring_snapshot);
  const existingProfile = asRecord(snapshot.profile);
  const nextGroups: Json[] = Array.isArray(existingProfile.groups) ? structuredClone(existingProfile.groups) : [];
  const nextBindings: Record<string, PhaseRuleBinding> = readPhaseBindings(snapshot);
  const nextReports: Json = { ...asRecord(snapshot.reportByRule) };
  const nextSources: Json = { ...asRecord(snapshot.sourceByRule) };

  const insertedPhaseIds: string[] = [];
  const insertedRuleIds: string[] = [];

  const cloneRule = (rawRule: Json, groupName: string, binding?: PhaseRuleBinding): Json => {
    const newRuleId = newPhaseUid('rule');
    const copy = structuredClone(rawRule);
    copy.rule_id = newRuleId;
    if (Array.isArray(asRecord(copy.assertion).criteria)) {
      asRecord(copy.assertion).criteria = (asRecord(copy.assertion).criteria as Json[]).map(c => ({
        ...c, criterion_id: newPhaseUid('criterion'),
      }));
    }
    if (copy.report && typeof copy.report === 'object') {
      nextReports[newRuleId] = structuredClone(copy.report);
    }
    nextSources[newRuleId] = {
      profileName: templateName,
      groupName,
    };
    insertedRuleIds.push(newRuleId);
    if (binding) {
      nextBindings[newRuleId] = binding;
      return applyPhaseRuleBinding(copy, binding);
    }
    return copy;
  };

  let nextPhases = currentPhases.slice();

  if (templatePhases.length && !options.targetPhaseId && options.asPhases !== false) {
    const phaseIdMap = new Map<string, string>();
    const initial = templatePhases.find(isInitialPhase);
    if (initial) {
      const ensured = ensureInitialPhase(nextPhases);
      nextPhases = ensured.phases;
      phaseIdMap.set(initial.phase_id, ensured.phase.phase_id);
    }
    const createdPhases: TestPhase[] = templatePhases.filter(p=>!isInitialPhase(p)).map(tp => {
      const newId = newPhaseUid('phase');
      phaseIdMap.set(tp.phase_id, newId);
      let name = tp.name;
      if (existingNames.has(name)) {
        let n = 2;
        while (existingNames.has(`${tp.name} ${n}`)) n++;
        name = `${tp.name} ${n}`;
      }
      existingNames.add(name);
      insertedPhaseIds.push(newId);
      return {
        ...structuredClone(tp),
        phase_id: newId,
        name,
        ...(templateDoc.templateId ? { source_template_id: String(templateDoc.templateId) } : {}),
        ...(tp.parent_phase_id && phaseIdMap.has(tp.parent_phase_id)
          ? { parent_phase_id: phaseIdMap.get(tp.parent_phase_id) } : { parent_phase_id: undefined }),
      };
    });
    nextPhases = normalizePhases([...nextPhases, ...createdPhases]);

    for (const group of tplGroups) {
      const groupName = String(group.name ?? '过程判读');
      const rules = Array.isArray(group.rules) ? group.rules.map(asRecord) : [];
      const outRules: Json[] = [];
      let mappedPhaseId: string | undefined;
      for (const r of rules) {
        const oldRid = String(r.rule_id ?? '');
        const oldB = templateBindings[oldRid];
        if (oldB && phaseIdMap.has(oldB.phase_id)) {
          const newPid = phaseIdMap.get(oldB.phase_id)!;
          mappedPhaseId = newPid;
          const newB: PhaseRuleBinding = {
            ...oldB,
            phase_id: newPid,
            ...(oldB.until_phase_id && phaseIdMap.has(oldB.until_phase_id)
              ? { until_phase_id: phaseIdMap.get(oldB.until_phase_id) }
              : oldB.end_mode === 'UNTIL_PHASE_END' ? { end_mode: 'PHASE_END', until_phase_id: undefined } : {}),
          };
          outRules.push(cloneRule(r, groupName, newB));
        } else {
          outRules.push(cloneRule(r, groupName));
        }
      }
      if (outRules.length) {
        const targetName = mappedPhaseId ? (createdPhases.find(p => p.phase_id === mappedPhaseId)?.name ?? groupName) : groupName;
        nextGroups.push({
          group_id: mappedPhaseId && !nextGroups.some(g=>g.group_id==='phase-group-'+mappedPhaseId) ? `phase-group-${mappedPhaseId}` : newPhaseUid('group'),
          name: targetName,
          rules: outRules,
        });
      }
    }
  } else {
    // Insert template rules into targetPhaseId (if given) or as global/public rules.
    const targetPhase = options.targetPhaseId ? nextPhases.find(p => p.phase_id === options.targetPhaseId) : undefined;
    for (const group of tplGroups) {
      const groupName = String(group.name ?? templateName);
      const rules = Array.isArray(group.rules) ? group.rules.map(asRecord) : [];
      if (!rules.length) continue;
      const cloned = rules.map(r => cloneRule(
        r,
        groupName,
        targetPhase ? { phase_id: targetPhase.phase_id, end_mode: 'PHASE_END' } : undefined,
      ));
      if (targetPhase) {
        const gKey = `phase-group-${targetPhase.phase_id}`;
        const existingGroup = nextGroups.find(g => g.group_id === gKey);
        if (existingGroup) {
          existingGroup.rules = [...(Array.isArray(existingGroup.rules) ? existingGroup.rules : []), ...cloned];
        } else {
          nextGroups.push({ group_id: gKey, name: targetPhase.name, rules: cloned });
        }
      } else {
        nextGroups.push({ group_id: newPhaseUid('group'), name: groupName, rules: cloned });
      }
    }
  }

  const hasRules = nextGroups.some(g => Array.isArray(g.rules) && g.rules.length > 0);
  const nextMonitoringSnapshot: Json = {
    ...snapshot,
    profile_id: undefined,
    profileId: undefined,
    phaseBindings: nextBindings,
    reportByRule: nextReports,
    sourceByRule: nextSources,
    ...(hasRules
      ? {
          profile: {
            ...existingProfile,
            document_type: 'vtm.monitoring-profile',
            schema_version: '1.0',
            profile_id: String(existingProfile.profile_id || `ref-${spec.specification_id ?? newPhaseUid('spec')}`),
            name: String(existingProfile.name || (spec.name ? `${spec.name} 过程判读` : '过程判读')),
            version: String(existingProfile.version || spec.version || '1.0'),
            groups: nextGroups,
          },
        }
      : {}),
  };

  return {
    specification: {
      ...spec,
      ...(nextPhases.length ? { phases: nextPhases } : {}),
      steps: syncStepsWithPhases(spec.steps, nextPhases),
      monitoring_snapshot: nextMonitoringSnapshot,
    },
    insertedPhaseIds,
    insertedRuleIds,
  };
}

export function boundaryToExpectation(boundary?: PhaseBoundary): Expectation {
  return {
    mode: 'STRUCTURED',
    logic: boundary?.logic === 'OR' ? 'OR' : 'AND',
    timeout_ms: boundary?.timeout_ms ?? 0,
    stable_for_ms: boundary?.stable_for_ms ?? 0,
    ...(boundary?.max_age_ms ? { max_age_ms: boundary.max_age_ms } : {}),
    atoms: boundary?.atoms ? structuredClone(boundary.atoms) : [],
  };
}
