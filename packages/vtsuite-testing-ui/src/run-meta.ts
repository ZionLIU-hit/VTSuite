import type { Run, RunStep } from './model.js';

// Native identifiers remain untouched in requests and archives, including empty packet IDs.
export function readableRunText(value: unknown): string {
  if (value == null || typeof value === 'object') return '';
  return String(value).replace(/\b[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?:\/[^/\s]*\/)?|\b[a-f\d]{32,}\b/gi, '').trim();
}

export type FailureAttributionKind = 'SPEC_DEFECT' | 'SW_DEFECT' | 'PENDING';
export type RunPurpose = 'INITIAL' | 'SPEC_FIX_RERUN' | 'SW_REGRESSION';

export interface RunAttribution {
  kind: FailureAttributionKind;
  reason: string;
  updatedAtUtc: string;
}

export interface RunMeta {
  runId: string;
  dutVersion?: string;
  parentRunId?: string;
  runPurpose?: RunPurpose;
  attribution?: RunAttribution;
}

export interface ModelRunMetaStore {
  lastDutVersion?: string;
  runs: Record<string, RunMeta>;
}

const STORAGE_PREFIX = 'vtsuite.testing.runMeta.v1:';

export function readRunMetaStore(modelId: string): ModelRunMetaStore {
  if (!modelId || typeof localStorage === 'undefined') return { runs: {} };
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + modelId);
    if (!raw) return { runs: {} };
    const parsed = JSON.parse(raw) as Partial<ModelRunMetaStore>;
    return {
      lastDutVersion: typeof parsed.lastDutVersion === 'string' ? parsed.lastDutVersion : undefined,
      runs: parsed.runs && typeof parsed.runs === 'object' ? parsed.runs : {},
    };
  } catch {
    return { runs: {} };
  }
}

export function writeRunMetaStore(modelId: string, store: ModelRunMetaStore): void {
  if (!modelId || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_PREFIX + modelId, JSON.stringify(store));
  } catch {
    // Storage quota is optional.
  }
}

export function saveRunMeta(modelId: string, runId: string, patch: Partial<Omit<RunMeta, 'runId'>>): ModelRunMetaStore {
  const store = readRunMetaStore(modelId);
  const existing = store.runs[runId] ?? { runId };
  const nextMeta: RunMeta = { ...existing, ...patch, runId };
  const nextStore: ModelRunMetaStore = {
    lastDutVersion: patch.dutVersion?.trim() ? patch.dutVersion.trim() : store.lastDutVersion,
    runs: { ...store.runs, [runId]: nextMeta },
  };
  writeRunMetaStore(modelId, nextStore);
  return nextStore;
}

export function clearRunAttribution(modelId: string, runId: string): ModelRunMetaStore {
  const store = readRunMetaStore(modelId);
  const existing = store.runs[runId];
  if (!existing) return store;
  const { attribution: _removed, ...rest } = existing;
  const nextStore: ModelRunMetaStore = {
    ...store,
    runs: { ...store.runs, [runId]: rest },
  };
  writeRunMetaStore(modelId, nextStore);
  return nextStore;
}

export function deleteRunMeta(modelId: string, runIds: string[]): ModelRunMetaStore {
  const store = readRunMetaStore(modelId);
  if (!runIds.length) return store;
  const nextRuns = { ...store.runs };
  let changed = false;
  for (const id of runIds) {
    if (Object.hasOwn(nextRuns, id)) {
      delete nextRuns[id];
      changed = true;
    }
  }
  if (!changed) return store;
  const nextStore: ModelRunMetaStore = { ...store, runs: nextRuns };
  writeRunMetaStore(modelId, nextStore);
  return nextStore;
}

export function failedStepIdsOf(steps: RunStep[] = []): string[] {
  // A stop before the trigger is not a failed check. Keep the original execution order.
  return [...new Set(steps.filter(step => FAIL_SET.has(step.status)).map(step => step.stepId))];
}

export interface RunComparisonRow {
  stepId: string;
  name: string;
  baselineStatus: string;
  currentStatus: string;
  change: 'fixed' | 'regressed' | 'still_failed' | 'passed' | 'other';
}

export interface RunComparison {
  fixedCount: number;
  regressedCount: number;
  stillFailedCount: number;
  passedCount: number;
  rows: RunComparisonRow[];
}

const PASS_SET = new Set(['PASS', 'COMPLETED', 'OK']);
const FAIL_SET = new Set(['FAIL', 'TIMEOUT', 'ERROR']);

export function compareRuns(baseline: Pick<Run, 'steps'>, current: Pick<Run, 'steps'>): RunComparison {
  const baseSteps = baseline.steps ?? [];
  const currSteps = current.steps ?? [];
  const baseById = new Map(baseSteps.map(step => [step.stepId, step]));
  const currById = new Map(currSteps.map(step => [step.stepId, step]));
  const orderedIds = [...new Set([...currSteps.map(s => s.stepId), ...baseSteps.map(s => s.stepId)])];

  let fixedCount = 0;
  let regressedCount = 0;
  let stillFailedCount = 0;
  let passedCount = 0;

  const rows: RunComparisonRow[] = orderedIds.map(stepId => {
    const b = baseById.get(stepId);
    const c = currById.get(stepId);
    const baselineStatus = b?.status ?? '—';
    const currentStatus = c?.status ?? '—';
    let change: RunComparisonRow['change'] = 'other';
    if (FAIL_SET.has(baselineStatus) && PASS_SET.has(currentStatus)) {
      change = 'fixed';
      fixedCount++;
    } else if (PASS_SET.has(baselineStatus) && FAIL_SET.has(currentStatus)) {
      change = 'regressed';
      regressedCount++;
    } else if (FAIL_SET.has(baselineStatus) && FAIL_SET.has(currentStatus)) {
      change = 'still_failed';
      stillFailedCount++;
    } else if (PASS_SET.has(currentStatus)) {
      change = 'passed';
      passedCount++;
    }
    return {
      stepId,
      name: readableRunText(c?.name) || readableRunText(b?.name) || '未命名步骤',
      baselineStatus,
      currentStatus,
      change,
    };
  });

  return { fixedCount, regressedCount, stillFailedCount, passedCount, rows };
}
