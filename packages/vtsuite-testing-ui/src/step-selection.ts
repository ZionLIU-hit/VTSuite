import { newId, type Json, type Step } from './model.js';

export type StepSelection = { ids: Set<string>; anchor: string; active: string };
type Modifiers = { ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean };

export function isStepGesture(keys: Modifiers) {
  return !!(keys.ctrlKey || keys.metaKey || keys.shiftKey);
}

// The initial inspector previews the first step before any user click. That
// preview can anchor a Shift range, but is not an extra Ctrl selection.
export function pickAuthorStep(steps: Step[], current: StepSelection | undefined, id: string, keys: Modifiers) {
  return pickAuthorRow(steps.map(step => step.step_id), current, id, keys);
}

export function pickAuthorRow(rows: string[], current: StepSelection | undefined, id: string, keys: Modifiers) {
  const start = current ?? singleStep(keys.shiftKey ? rows[0] ?? '' : '');
  return { value: clickRow(rows, start, id, keys), selecting: isStepGesture(keys) };
}

export function singleStep(id: string): StepSelection {
  return { ids: new Set(id ? [id] : []), anchor: id, active: id };
}

export function clickStep(steps: Step[], state: StepSelection, id: string, keys: Modifiers = {}): StepSelection {
  return clickRow(steps.map(step => step.step_id), state, id, keys);
}

function clickRow(rows: string[], state: StepSelection, id: string, keys: Modifiers): StepSelection {
  const index = rows.indexOf(id);
  if (index < 0) return state;
  const additive = keys.ctrlKey || keys.metaKey;
  if (keys.shiftKey) {
    // Moving the active end of a range never moves its starting point.
    let start = rows.indexOf(state.anchor);
    if (start < 0) start = rows.indexOf(state.active);
    if (start < 0) start = index;
    const ids = new Set(additive ? state.ids : []);
    for (let i = Math.min(start, index); i <= Math.max(start, index); i++) ids.add(rows[i]);
    return { ids, anchor: rows[start], active: id };
  }
  if (!additive) return singleStep(id);
  const ids = new Set(state.ids);
  if (!ids.delete(id)) {
    ids.add(id);
    return { ids, anchor: id, active: id };
  }
  const active = ids.has(state.active) ? state.active : Array.from(ids).at(-1) ?? '';
  return { ids, anchor: id, active };
}

export function duplicateSteps(steps: Step[], selection: StepSelection) {
  const selected = steps.filter(step => selection.ids.has(step.step_id));
  if (!selected.length) return { steps, selection };
  const at = steps.indexOf(selected[selected.length - 1]) + 1;
  const copies = new Map(selected.map(step => [step.step_id, newId('step')]));
  const batch = selected.map(step => {
    const copy = structuredClone(step);
    copy.step_id = copies.get(step.step_id)!;
    if (copy.establishes_anchor === 'T0') delete copy.establishes_anchor;
    // Older drafts can store the jump target inside the payload.
    if (copy.target_step_id) copy.target_step_id = copies.get(copy.target_step_id) ?? copy.target_step_id;
    if (typeof copy.payload?.target_step_id === 'string')
      copy.payload.target_step_id = copies.get(copy.payload.target_step_id) ?? copy.payload.target_step_id;
    return copy;
  });
  const active = copies.get(selection.active) ?? batch[0].step_id;
  return {
    steps: [...steps.slice(0, at), ...batch, ...steps.slice(at)],
    selection: { ids: new Set(copies.values()), active, anchor: copies.get(selection.anchor) ?? active },
  };
}

export function removeSteps(steps: Step[], selection: StepSelection) {
  const first = steps.findIndex(step => selection.ids.has(step.step_id));
  if (first < 0) return { steps, selection };
  const kept = steps.filter(step => !selection.ids.has(step.step_id));
  return { steps: kept, selection: singleStep(kept[Math.min(first, kept.length - 1)]?.step_id ?? '') };
}

export function moveSteps(steps: Step[], selection: StepSelection, direction: -1 | 1) {
  return { steps: moveRows(steps, selection, direction, step => step.step_id), selection };
}

export function moveRows<T>(rows: T[], selection: StepSelection, direction: -1 | 1, id: (row:T) => string) {
  // Traverse from the leading edge so each selected block advances at most one row.
  let next = rows;
  for (let i = direction < 0 ? 1 : rows.length - 2; i >= 0 && i < rows.length; i -= direction) {
    const adjacent = i + direction;
    if (!selection.ids.has(id(next[i])) || selection.ids.has(id(next[adjacent]))) continue;
    if (next === rows) next = rows.slice();
    [next[i], next[adjacent]] = [next[adjacent], next[i]];
  }
  return next;
}

// The UI reports a gap in the original list, before the dragged rows are taken out.
export function dropSteps(steps: Step[], selection: StepSelection, at: number) {
  return { steps: dropRows(steps, selection, at, step => step.step_id), selection };
}

export function dropRows<T>(rows: T[], selection: StepSelection, at: number, id: (row:T) => string) {
  if (!selection.ids.size || !Number.isInteger(at) || at < 0 || at > rows.length) return rows;
  const kept: T[] = [], dragged: T[] = [];
  let insert = 0;
  rows.forEach((step, i) => {
    if (selection.ids.has(id(step))) dragged.push(step);
    else {
      kept.push(step);
      if (i < at) insert++;
    }
  });
  const next = [...kept.slice(0, insert), ...dragged, ...kept.slice(insert)];
  return next.every((step, i) => step === rows[i]) ? rows : next;
}

// Preserve references for explicit repair. Dropping a broken guard could enable a rule globally.
export function stepReferenceWarning(steps: Step[], guards: Json[]): string {
  const positions = new Map(steps.map((step, i) => [step.step_id, i]));
  for (const [i, step] of steps.entries()) {
    if (step.step_kind !== 'JUMP') continue;
    const id = step.target_step_id ?? String(step.payload?.target_step_id ?? '');
    if (id && (positions.get(id) ?? -1) <= i)
      return '第 ' + (i + 1) + ' 步的跳转目标已失效，请重新选择后续步骤。';
  }
  for (const guard of guards) {
    if (!guard.start_step_id || !guard.end_step_id) continue;
    const start = positions.get(String(guard.start_step_id));
    const end = positions.get(String(guard.end_step_id));
    if (start == null || end == null || start > end)
      return '过程判读规则“' + String(guard.rule_id || '未命名') + '”的区间已失效，请重新设置起止步骤。';
  }
  return '';
}
