import type { Atom, Dispatch, Expectation, Json, Step } from './step.js';
import { formatDuration } from './duration.js';

const comparisons: Record<string, string> = {
  equal: '=', not_equal: '≠', greater: '>', greater_equal: '≥',
  less: '<', less_equal: '≤',
  enum_equal: '=', enum_not_equal: '≠',
  approximately_equal: '≈', approximately_not_equal: '≉',
};

function valueText(value: unknown) {
  return typeof value === 'number' || (typeof value === 'string' && value.trim()) ? String(value) : '待填写';
}

// Keep the display in sync with TestSpecifications::criteriaAtoms, including old single-rule drafts.
export function atomsOf(group?: Expectation | null): Atom[] {
  if (!group) return [];
  if (Array.isArray(group.atoms) && group.atoms.length) return group.atoms;
  if (Array.isArray(group.criteria) && group.criteria.length) return group.criteria;
  return 'expression' in group || 'telemetry_ref' in group ? [group as unknown as Atom] : [];
}

function telemetryName(reference: string) {
  return reference.replace(/^[^/]+\/[^/]*\/(?=.)/, '');
}

function tolerance(atom: Atom) {
  const absolute = '绝对容差 ' + valueText(atom.absolute_tolerance);
  const ratio = atom.relative_tolerance;
  const relative = '相对容差 ' + (typeof ratio === 'number' ? Number((100 * ratio).toPrecision(15)) + '%' : '待填写');
  if (atom.tolerance_mode === 'absolute_and_percentage') return absolute + ' 加 ' + relative;
  if (atom.tolerance_mode === 'percentage') return relative;
  if (atom.tolerance_mode === 'absolute') return absolute;
  return '';
}

function condition(atom: Atom) {
  const ref = atom.telemetry_ref;
  const id = typeof ref === 'string' ? ref : ref?.telemetryId ?? atom.telemetry_id;
  if (typeof id !== 'string' || !id.trim()) return '尚未选择遥测参数';
  const name = telemetryName(id.trim());
  const op = atom.op || '';
  if (op === 'counter_increment') {
    if (atom.increment_mode === 'any') return name + ' 计数增加（Δ > 0）';
    if (atom.increment_mode === 'none') return name + ' 计数不增加（Δ = 0）';
    return `${name} Δ = ${valueText(atom.increment ?? atom.counter_increment ?? 1)}`;
  }
  const raw = atom.value_source === 'RAW' && !op.startsWith('enum_');
  const subject = name + (raw ? '(原码)' : '');
  if (op === 'between' || op === 'outside') {
    const lo = valueText(raw ? atom.raw_lower ?? atom.lower : atom.lower);
    const hi = valueText(raw ? atom.raw_upper ?? atom.upper : atom.upper);
    return op === 'between' ? `${subject} ∈ [${lo}, ${hi}]` : `${subject} ∉ [${lo}, ${hi}]`;
  }
  const target = valueText(raw ? atom.raw_target ?? atom.value : atom.value);
  if (op === 'abs_less_equal') return `|${subject}| ≤ ${target}`;
  if (op === 'abs_greater') return `|${subject}| > ${target}`;
  if (op === 'approximately_equal' || op === 'approximately_not_equal') {
    const symbol = op === 'approximately_equal' ? '≈' : '≉';
    return `${subject} ${symbol} ${target}（${tolerance(atom) || '容差类型待选择'}）`;
  }
  const label = op.startsWith('enum_') && atom.enum_label ? `${atom.enum_label}（${target}）` : target;
  return comparisons[op] ? `${subject} ${comparisons[op]} ${label}` : `${subject} 请核对判读方式`;
}

// Extract the same operands for the human-readable formula and history lookup.
function mapFormulaInputs(expression:string, render:(key:string,reference:string,suffix:string)=>string) {
  const tokens = /0x[\da-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|(?:`[^`]+`|[\p{L}_][\p{L}\p{N}_.]*)(?:\[\d+\])?(?:\.\w+)?/giu;
  return expression.replace(tokens, (token: string, offset: number) => {
    if (/^[\d.]|^(?:true|false)$/i.test(token) || /^\s*\(/.test(expression.slice(offset + token.length))) return token;
    const suffix = token.match(/\.(value|baseline|raw|pre[1-9])$/i)?.[1] ?? '';
    const key = suffix ? token.slice(0, -suffix.length - 1) : token;
    const reference = key.replaceAll('`', '');
    return render(key,reference,suffix);
  });
}

export function formulaReferences(expression:string) {
  const refs=new Set<string>();
  mapFormulaInputs(expression,(key,reference)=>{refs.add(reference);return key;});
  return [...refs];
}

function formulaText(expression: string, detail: boolean) {
  if (!expression.trim()) return '公式待填写';
  const routes = new Map<string, string>();
  const inputs = new Map<string, string>();
  const expressionText = mapFormulaInputs(expression, (key,reference,suffix) => {
    const name = telemetryName(reference);
    let shown = key;
    if (name !== reference) {
      if (!routes.has(reference)) routes.set(reference, name + '·' + (routes.size + 1));
      shown = '`' + routes.get(reference) + '`';
    }
    const sample = suffix.toLowerCase();
    const kind = sample === 'raw' ? '当前原码' : sample === 'baseline' ? '发令前基线'
      : sample.startsWith('pre') ? '前第 ' + sample.slice(3) + ' 条有效样本' : '当前工程值';
    const rendered = shown + (suffix ? '.' + suffix : '');
    inputs.set(rendered, kind);
    return rendered;
  });
  if (!detail) {
    const names = [...new Set(Array.from(inputs.keys(), key => key.replace(/\.(value|baseline|raw|pre[1-9])$/i, '').replaceAll('`', '')))];
    return names.length ? '公式判读 · ' + names.slice(0, 3).join('、') + (names.length > 3 ? ' 等' : '') : '公式判读';
  }
  const legend = Array.from(inputs, ([key, kind]) => key + ' 为' + kind).join('，');
  return ['公式结果为真或非零时满足', expressionText, legend].filter(Boolean).join('\n');
}

function ruleText(atom: Atom, detail: boolean) {
  if (!atom) return '判据待填写';
  return atom.kind === 'FORMULA' || atom.expression != null
    ? formulaText(String(atom.expression ?? ''), detail) : condition(atom);
}

export function describeExpectation(group?: Expectation | null): string[] {
  const lines = atomsOf(group).map(atom => ruleText(atom, true));
  if (lines.length > 1) lines.unshift(group?.logic === 'OR' ? '满足以下任一条件' : '满足以下全部条件');
  return lines;
}

export function summarizeExpectation(group?: Expectation | null) {
  const atoms = atomsOf(group);
  const logic = group?.logic === 'OR' ? '任一满足' : '全部满足';
  if (atoms.length > 2) return logic + ' · ' + atoms.length + ' 条判据';
  const rules = atoms.map(atom => ruleText(atom, false));
  if (rules.length < 2) return rules[0] ?? '';
  return logic + ' · ' + rules.join('，');
}

export function summarizeDispatch(dispatch?: Dispatch) {
  const anchor = dispatch?.anchor ?? 'TEST_STARTED';
  const delay = dispatch?.delay_ms ?? 0;
  const start = anchor === 'ANCHOR_T0' ? 'T0' : anchor === 'ANCHOR_F0' ? 'F0' : anchor === 'ANCHOR_PHASE' ? '本阶段进入'
    : anchor === 'PREVIOUS_STEP' ? '上一步结束' : anchor === 'STEP_STARTED' ? '本步开始' : '测试开始';
  const timing = delay ? start + '后 ' + formatDuration(delay) : anchor.startsWith('ANCHOR_') ? start + ' 时刻' : '';
  const condition = dispatch?.mode === 'CONDITION' || atomsOf(dispatch?.criteria_group).length > 0;
  const after = dispatch?.after_condition_delay_ms;
  const stable = dispatch?.criteria_group?.stable_for_ms;
  const maxAge = dispatch?.criteria_group?.max_age_ms;
  return [timing, condition ? '等待遥测条件满足' : '', stable ? '连续满足 ' + formatDuration(stable) : '',
    after ? '再延时 ' + formatDuration(after) : '', maxAge ? '有效期 ' + formatDuration(maxAge) : '']
    .filter(Boolean).join('，') || '立即执行';
}

function readableProblem(message: string) {
  if (/操作符 .*缺少数字(?:阈值)? value|必须提供有限数值 value/.test(message)) return '请填写有效的数字目标值。';
  if (message.includes('lower/upper')) return '请填写数字上下限，下限不能高于上限。';
  if (message.includes('缺少 telemetry_id')) return '请选择需要判读的遥测参数。';
  if (message.includes('未知操作符') || message.includes('不允许的操作符')) return '请重新选择判读方式。';
  if (message.includes('判据组的逻辑关系必须为')) return '请选择全部满足或任一满足。';
  if (message.includes('条件触发需要填写判发条件')) return '请添加触发条件，或改为立即、延时触发。';
  if (message.includes('当前协议中未找到此指令')) return '当前协议中未找到此指令，请重新选择协议或指令。';
  if (message.includes('未知误差方式')) return '请选择绝对或相对容差，并填写容差值。';
  if (message.includes('判据的绝对误差')) return '请填写大于或等于 0 的绝对容差。';
  if (message.includes('判据的百分比误差')) return '请填写大于或等于 0 的相对容差百分比。';
  if (message.includes('遥测引用不存在或不唯一')) {
    return /不存在或不唯一[：:]\s*[。.]?$/.test(message) ? '尚未选择遥测，请点击“选取遥测”补全这条判据。'
      : '请检查当前协议中是否有该遥测，重名时请从列表指定来源和报文。';
  }
  if (message.includes('RAW 阈值')) return '请填写有效的无符号原码。';
  return message.replace(/\b(?:step|branch|spec|call)-[\da-f]{12,}\b/gi, '关联项')
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b\/[^/\s]+\/|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '')
    .replace(/\b[\da-f]{32,}\b/gi, '校验值');
}

export function preflightIssue(item: unknown, steps: Step[]) {
  const data: Json = item && typeof item === 'object' ? item as Json : {};
  const stepId = data.step_id ?? data.stepId;
  const stepIndex = stepId ? steps.findIndex(step => step.step_id === stepId) : -1;
  const step = steps[stepIndex];
  const path = String(data.field ?? '').split('/');
  const branches = step?.payload?.conditional_branches ?? [];
  const branchIndex = branches.findIndex(branch => branch.branch_id === path[0]);
  const branch = branches[branchIndex];
  const field = branch ? path[1] : path[0];
  const index = Number(path[branch ? 2 : 1]);
  const labels: Record<string, string> = {
    expectation: '结果判读', dispatch: '步骤触发', criteria_group: '分支条件',
    payload: '指令', monitoring_snapshot: '过程监视', target_step_id: '跳转目标',
  };
  const area = field === 'payload' && step?.step_kind === 'CALL' ? '引用细则' : labels[field];
  const group = field === 'expectation' ? (branch ?? step)?.expectation
    : branch ? branch.criteria_group ?? branch.dispatch?.criteria_group : step?.dispatch?.criteria_group;
  const atom = atomsOf(group)[index - 1];
  const ref = atom?.telemetry_ref;
  const telemetry = (typeof ref === 'string' ? ref : ref?.telemetryId) || atom?.telemetry_id;
  const target = Number.isInteger(index) && index > 0 ? `第 ${index} 条` + (telemetry ? ' ' + telemetryName(String(telemetry)) : '') : '';
  const subject = [branch ? `分支 ${branchIndex + 1}` : '', area, target].filter(Boolean).join(' · ');
  const text = typeof item === 'string' ? item : [data.message, data.reason, data.detail].find(v => typeof v === 'string' && v.trim());
  const problem = readableProblem(String(text ?? '请检查此项配置。'));
  return { stepIndex, subject, problem, branchIndex, index, field, message: [subject, problem].filter(Boolean).join('　') };
}

export function preflightText(item: unknown, steps: Step[]) {
  const { stepIndex, message } = preflightIssue(item, steps);
  if (stepIndex < 0) return message;
  const name = steps[stepIndex].step_name;
  return `第 ${stepIndex + 1} 步` + (name ? ' ' + name : '') + '　' + message;
}
