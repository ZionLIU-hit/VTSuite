import {
  asJson, extractAiProvenanceFromImport, newId, stepKinds, summarizeAiProvenance, withSteps,
  type Json, type Specification, type Step, type StepKind,
} from './model.js';

export type JsonSpecRow = {
  sequence: number;
  name: string;
  kind: StepKind;
  trigger: string;
  note: string;
};

export type JsonSpecPreview = {
  draft: Specification;
  rows: JsonSpecRow[];
  notice: string;
};

const validKinds = new Set<string>(Object.keys(stepKinds));
const triggerNames: Record<string, string> = {
  IMMEDIATE: '立即',
  DELAY: '延时',
  CONDITION: '遥测条件',
};

export function isJsonSpecFile(fileName: string) {
  return /\.json$/i.test(fileName);
}

function summarizeTrigger(step: Step) {
  const dispatch = asJson(step.dispatch);
  const mode = String(dispatch.mode ?? 'IMMEDIATE');
  if (mode === 'DELAY') {
    const ms = Number(dispatch.delay_ms ?? 0);
    return Number.isFinite(ms) && ms > 0 ? `延时 ${ms / 1000}s` : '延时';
  }
  if (mode === 'CONDITION') {
    const atoms = asJson(dispatch.criteria_group).atoms;
    const count = Array.isArray(atoms) ? atoms.length : 0;
    return count ? `条件（${count} 项）` : '遥测条件';
  }
  return triggerNames[mode] ?? mode;
}

function summarizeNote(step: Step) {
  const payload = asJson(step.payload);
  if (step.step_kind === 'COMMAND') {
    const source = String(payload.command_source ?? 'protocol_command');
    if (source === 'bin' || source === 'bin_artifact') return payload.bin_resource_id ? 'BIN 引用' : '待绑定 BIN';
    if (source === 'memory_write' || source === 'firmware_memory') return '内存修改';
    const kind=asJson(payload.special_command).kind;
    if (kind==='parameter_injection') return '参数注入';
    if (kind==='telemetry_replacement') return '遥测替换';
    return payload.command_id ? String(payload.command_id) : '待绑定指令';
  }
  if (step.step_kind === 'CONDITIONAL_SINGLE') {
    const count = Array.isArray(payload.conditional_branches) ? payload.conditional_branches.length : 0;
    return `${count} 个分支`;
  }
  if (step.step_kind === 'CALL') return payload.call_specification_id ? '引用细则' : '待选引用细则';
  if (step.step_kind === 'JUMP') return step.target_step_id ? '跳转目标已配置' : '待选跳转目标';
  if (step.step_kind === 'VERDICT') {
    const atoms = asJson(step.expectation).atoms;
    return Array.isArray(atoms) && atoms.length ? `${atoms.length} 条判据` : '待配置判据';
  }
  return step.description ? String(step.description) : '';
}

export function parseJsonSpecification(
  text: string,
  fileName: string,
  modelId: string,
  nameOverride = '',
): JsonSpecPreview {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error('JSON 解析失败：' + (error instanceof Error ? error.message : String(error)));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请选择有效的原生测试细则 JSON 文件（根元素应为对象）。');
  }
  const root = parsed as Json;
  const fromPublication = !Array.isArray(root.steps) && (
    (root.source_specification && typeof root.source_specification === 'object' && !Array.isArray(root.source_specification))
    || (root.specification && typeof root.specification === 'object' && !Array.isArray(root.specification))
  );
  const source = fromPublication
    ? asJson(root.source_specification ?? root.specification)
    : root;
  if (!Array.isArray(source.steps)) {
    throw new Error('JSON 中缺少 steps 数组，不是有效的 VTSuite 测试细则（.vtspec.json）。');
  }
  if (source.steps.length > 10000) {
    throw new Error('步骤数超过上限（10000）。');
  }

  const seenIds = new Set<string>();
  const idMap = new Map<string, string>();
  const steps: Step[] = source.steps.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`第 ${index + 1} 步不是有效的步骤对象。`);
    }
    const item = { ...(raw as Json) };
    const kind = typeof item.step_kind === 'string' ? item.step_kind : '';
    if (!validKinds.has(kind)) {
      throw new Error(`第 ${index + 1} 步的步型无效：${kind || '缺失'}。`);
    }
    const oldId = typeof item.step_id === 'string' ? item.step_id.trim() : '';
    let stepId = oldId;
    if (!stepId || seenIds.has(stepId)) {
      stepId = newId('step');
      while (seenIds.has(stepId)) stepId = newId('step');
    }
    seenIds.add(stepId);
    if (oldId && !idMap.has(oldId)) idMap.set(oldId, stepId);
    return {
      ...item,
      step_id: stepId,
      step_kind: kind as StepKind,
      step_name: typeof item.step_name === 'string' ? item.step_name : '',
    } as Step;
  });

  // Remap JUMP targets only when an original step_id had to be regenerated.
  for (const step of steps) {
    if (typeof step.target_step_id === 'string' && idMap.has(step.target_step_id)) {
      step.target_step_id = idMap.get(step.target_step_id);
    }
  }

  const baseName = fileName.replace(/\.vtspec\.json$|\.json$/i, '').trim();
  const name = nameOverride.trim()
    || (typeof source.name === 'string' && source.name.trim())
    || baseName
    || '导入细则';
  const version = typeof source.version === 'string' && source.version.trim() ? source.version.trim() : '1.0';
  const originalModel = typeof source.model_id === 'string' ? source.model_id.trim() : '';

  const draftBase: Json = { ...source };
  delete draftBase.revision;
  delete draftBase.updated_at_utc;
  delete draftBase.folder;

  const provenance = extractAiProvenanceFromImport(root, source, idMap);
  if (provenance) draftBase.ai_provenance = provenance;
  else delete draftBase.ai_provenance;

  const draft = withSteps({
    ...draftBase,
    schema_version: '2.0',
    specification_id: newId('spec'),
    name,
    model_id: modelId,
    version,
    review_status: 'DRAFT',
    steps: [],
  } as Specification, steps);

  const notes: string[] = ['将创建为新的草稿，不会覆盖已有细则。'];
  if (fromPublication) notes.push(root.review ? '已导入离线审阅稿并保留全部 AI 生成依据与待核对项。' : '已从发布快照还原为可编辑草稿。');
  if (originalModel && originalModel !== modelId) notes.push('来源型号与当前型号不同，送审前请核对指令与遥测绑定。');
  const aiSummary = summarizeAiProvenance(draft);
  if (aiSummary.total > 0) {
    notes.push(`含 ${aiSummary.total} 项 AI 生成标注（待复核 ${aiSummary.unreviewed} 项${aiSummary.blockingUnreviewed ? `，其中阻断 ${aiSummary.blockingUnreviewed} 项` : ''}）。`);
  }

  const rows: JsonSpecRow[] = draft.steps.map(step => ({
    sequence: step.sequence,
    name: step.step_name || '未命名步骤',
    kind: step.step_kind,
    trigger: summarizeTrigger(step),
    note: summarizeNote(step),
  }));

  return { draft, rows, notice: notes.join(' ') };
}
