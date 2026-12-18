import { asJson, type Publication, type Specification } from './model.js';

export type SelectionIssue = { index?: number; message: string };

// Mirror the native queue checks against the expanded publication. Always use
// published order, even if the operator reselected rows in a different order.
export function selectionIssue(publication: Publication & { specification: Specification },
    selected: ReadonlySet<string>, t0PresetSeconds?: number): SelectionIssue | undefined {
  if (!selected.size) return;
  const { steps } = publication.specification;
  const position = new Map(steps.map((step, i) => [step.step_id, i]));
  const prefix = [0];
  let hasT0 = t0PresetSeconds != null;
  let source: number | undefined;
  let bypass: number | undefined;
  let jumpFrom = -1;
  let jumpTo = -1;
  for (const [i, step] of steps.entries()) {
    const checked = selected.has(step.step_id);
    prefix.push(prefix[i] + Number(checked));
    const reachable = i >= jumpTo;
    if (step.establishes_anchor === 'T0' && !hasT0) {
      source = i;
      if (!reachable) bypass = jumpFrom;
    }
    if (!checked) continue;

    // Jump targets must be included even for jumps off the main path.
    if (step.step_kind === 'JUMP') {
      const id = step.target_step_id ?? String(step.payload?.target_step_id ?? '');
      const target = position.get(id);
      if (target == null || target <= i) return { index: i, message: `第 ${i+1} 步的跳转目标无效，请检查固化版本。` };
      if (!selected.has(id)) return { index: target, message: `第 ${i+1} 步跳转至第 ${target+1} 步，请选中目标步骤。` };
      if (reachable) {
        jumpFrom = i;
        jumpTo = target;
      }
    }
    if (!reachable) continue;
    if (!hasT0 && step.dispatch?.anchor === 'ANCHOR_T0') {
      const need = `第 ${i+1} 步依赖 T0`;
      if (source == null || source === i) return { index: i, message: `${need}，请在时间预置中填写 T0。` };
      if (bypass != null)
        return { index: bypass, message: `${need}，第 ${bypass+1} 步会跳过第 ${source+1} 步的 T0 建立点。请调整选择或预置 T0。` };
      return { index: source, message: `${need}，请选中第 ${source+1} 步或预置 T0。` };
    }
    if (step.establishes_anchor === 'T0') hasT0 = true;
  }

  // The frozen snapshot resolves guard endpoints on referenced procedures.
  const snapshot = asJson(publication.monitoring_snapshot ?? publication.specification.monitoring_snapshot);
  if (!Array.isArray(snapshot.step_scoped_guards)) return;
  for (const entry of snapshot.step_scoped_guards) {
    const guard = asJson(entry);
    const a = position.get(String(guard.start_step_id)), b = position.get(String(guard.end_step_id));
    if (a == null || b == null || a > b) return { message: '过程监视区间无效，请检查固化版本。' };
    if (prefix[b+1] === prefix[a]) continue;
    const missing = [a, b].filter(i => !selected.has(steps[i].step_id));
    if (missing.length) return { index: missing[0],
      message: `过程监视覆盖第 ${a+1} 至 ${b+1} 步，请补选第 ${missing.map(i => i+1).join('、')} 步。` };
  }
}
