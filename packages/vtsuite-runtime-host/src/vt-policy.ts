import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RuntimeFailure } from './failure.js';

export type VtMode = 'ask' | 'infer';

export class VtPolicy {
  mode: VtMode = 'ask';
  private loading?: Promise<void>;
  private listeners = new Set<() => void>();
  constructor(readonly filename: string) {}
  async load() {
    return this.loading ??= (async () => {
      try {
        const saved = JSON.parse(await readFile(this.filename, 'utf8'));
        if (!['ask', 'infer'].includes(saved.mode)) throw new Error('invalid mode');
        this.mode = saved.mode;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new RuntimeFailure('VT_POLICY_INVALID', 'VT 设置读取失败，请检查本 Profile 的 VT 设置。');
        }
      }
      this.emit();
    })();
  }
  snapshot() {
    return {
      mode: this.mode,
      label: this.mode === 'ask' ? '询问' : '自动推理',
      independentOfDshAccess: true,
      physicalSendRequiresHumanReview: true,
    };
  }
  async set(mode: unknown) {
    if (mode !== 'ask' && mode !== 'infer') throw new RuntimeFailure('INVALID_ARGUMENT', 'VT 模式必须为 ask 或 infer。');
    await mkdir(path.dirname(this.filename), { recursive: true });
    const temporary = this.filename + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify({ mode }, null, 2), { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, this.filename);
    this.mode = mode;
    this.loading = Promise.resolve();
    this.emit();
    return this.snapshot();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private emit() { for (const listener of this.listeners) listener(); }
  guidance() {
    return this.mode === 'ask'
      ? 'VT：询问。严禁自行推测或静默补齐任何未明确的字段、参数或设计细节；缺少关键信息时必须以提问形式先向设计师确认，待答复后再继续生成、修改或保存，不读取 DSH 权限模式决定行为。'
      : 'VT：自动推理。只完成用户已请求的任务，不因可合理推断的细节反复打断提问；缺项优先结合当前型号资料、同库已有定义与工程惯例自动补齐，并在 inferences 中逐项标注字段、取值和依据（无推断传 []），最后汇总《自动补充与推断清单》供设计师复核。已请求的遥控/遥测协议草稿可直接应用。不得扩大任务或自行真实发令。';
  }
  contextSummary() {
    return this.mode === 'ask'
      ? '当前处于 VT：询问模式。禁止擅自补齐未明确字段/设计细节，必须先向设计师输出待确认清单（或调用提问工具）确认后再执行生成与写入；protocol_edit_apply 保留人工审批。'
      : '当前处于 VT：自动推理模式。不因可推断细节反问设计师，缺项结合型号资料与工程惯例自动补齐并在工具 inferences 及回复末尾《自动补充与推断清单》说明依据；已校验的遥控/遥测协议草稿可直接应用。';
  }
  systemDirective(questionToolName?: string) {
    if (this.mode === 'ask') {
      const questionInstruction = questionToolName
        ? `发现缺失或歧义项时，必须停下执行写入或生成，并优先调用提问工具 ${questionToolName}（按清晰选项/条目）一次性向设计师列出全部待确认清单；若工具不可用，则在回复中列出待确认问题等待设计师答复。`
        : '发现缺失或歧义项时，必须停下执行写入或生成，先以提问形式在回复中一次性列出全部待确认清单（给出可选推荐项，不擅自定稿），待设计师明确确认后再继续。';
      return [
        '【VTSuite 运行策略｜当前模式：VT：询问（设计师确认优先）】',
        '1. 严格禁止静默补齐、猜测或擅自决定任何未在当前需求/上下文中明确给出的协议字段、参数值、编码规则、字节序或设计细节。',
        `2. ${questionInstruction}`,
        '3. 只有当设计师已明确给出完整条件或确认过清单后，才可执行草稿提议、文件生成或修改写入（确认后的推理项需标记 confirmed:true）。',
        '4. 修改已有遥控或遥测 JSON 协议时，protocol_edit_apply 必须保留人工审核，不得跳过确认；本策略独立于 DSH 访问权限模式。',
      ].join('\n');
    }
    return [
      '【VTSuite 运行策略｜当前模式：VT：自动推理（AI 自主补全并标注依据）】',
      '1. 仅针对用户已请求的任务工作；只要能基于当前型号资料、同库已有定义、上下文字段命名或航天测控工程惯例合理推断，就不要反复向设计师提问打断流程，直接自动补齐非阻断性缺项。',
      '2. 调用决策类 VTSuite 工具时，将自动补齐的每一项以 { field, value, basis } 填入 inferences（无推断传 []）；已校验且符合用户请求的遥控/遥测协议修改草稿可直接调用 protocol_edit_apply 应用。',
      '3. 在最终回复结尾务必附上简洁的《自动补充与推断清单》（列出：补充项、采用取值、推断依据），方便设计师一次性复核调整；如遇到完全无法推断的唯一硬阻塞（如物理目标环境选型矛盾），再向设计师说明。',
      '4. 严禁擅自扩大用户未请求的任务范围；真实物理发令及真实目标接口变更仍必须经 Runtime 人工审批。',
    ].join('\n');
  }
  requireFields(fields: string[]) {
    if (fields.length) {
      throw new RuntimeFailure(
        'VT_INPUT_REQUIRED',
        this.mode === 'ask' ? '请一次性询问用户以下缺失项，确认后继续。' : '请根据当前任务补齐以下缺失项，在 inferences 标注推断依据后继续。',
        { vtPolicy: this.snapshot(), missingFields: fields, action: this.mode === 'ask' ? 'ask_user' : 'infer_and_label' },
      );
    }
  }
  checkInferences(value: unknown, required: boolean) {
    if (this.mode === 'infer' && required && !Array.isArray(value)) {
      throw new RuntimeFailure('VT_INFERENCES_REQUIRED', '请用 inferences 标注本次推断；没有推断请传 []。', { vtPolicy: this.snapshot() });
    }
    if (value !== undefined && !Array.isArray(value)) {
      throw new RuntimeFailure('INVALID_ARGUMENT', 'inferences 必须为数组。');
    }
    for (const entry of (value ?? []) as Record<string, unknown>[]) {
      if (!entry || typeof entry.field !== 'string' || typeof entry.basis !== 'string' || !Object.prototype.hasOwnProperty.call(entry, 'value')) {
        throw new RuntimeFailure('INVALID_ARGUMENT', '每项推断需要 field、value、basis。');
      }
      if (this.mode === 'ask' && entry.confirmed !== true) {
        throw new RuntimeFailure('VT_CONFIRMATION_REQUIRED', '请一次性向用户确认这些推断项；确认后标记 confirmed:true。', {
          inferences: value, vtPolicy: this.snapshot(),
        });
      }
    }
  }
  checkDefinition(before: Record<string, any> | undefined, after: Record<string, any>) {
    const missing: string[] = [];
    if (!before) {
      for (const key of ['name', 'packet_format', 'target_type', 'category', 'version', 'generator_type']) {
        if (after[key] === undefined || after[key] === null || after[key] === '') missing.push(key);
      }
      if (after.packet_format !== 'zlq') {
        for (const key of ['packet_id', 'packet_control', 'packet_type', 'checksum_bytes', 'include_header', 'auto_reserve', 'fill_byte']) {
          if (after.format?.[key] === undefined || after.format?.[key] === null) missing.push('format.' + key);
        }
      }
    }
    for (const [index, field] of (after.parameters ?? []).entries()) {
      const existing = before?.parameters?.find((row: any) => row.name === field.name);
      if (existing) continue;
      for (const key of ['name', 'input_type', 'output_type', 'byte_order', 'input_mode']) {
        if (field[key] === undefined || field[key] === null || field[key] === '') missing.push(`parameters[${index}].${key}`);
      }
      if (field.input_mode === 'fixed' && field.fixed_value === undefined) missing.push(`parameters[${index}].fixed_value`);
    }
    this.requireFields(missing);
  }
}
