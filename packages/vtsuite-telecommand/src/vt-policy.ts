import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
export type VtMode = 'ask' | 'infer';
export class VtPolicy {
  mode: VtMode = 'ask';
  private loading?: Promise<void>;
  private listeners = new Set<() => void>();
  constructor(readonly filename: string) {}
  async load() {
    return this.loading ??= (async () => {
      try { const saved = JSON.parse(await readFile(this.filename, 'utf8')); if (!['ask', 'infer'].includes(saved.mode)) throw new Error('invalid mode'); this.mode = saved.mode; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new RuntimeFailure('VT_POLICY_INVALID', 'VT 设置读取失败，请检查本 Profile 的 VT 设置。'); }
      this.emit();
    })();
  }
  snapshot() { return { mode: this.mode, label: this.mode === 'ask' ? '询问' : '自动推理', independentOfDshAccess: true, physicalSendRequiresHumanReview: true }; }
  async set(mode: unknown) {
    if (mode !== 'ask' && mode !== 'infer') throw new RuntimeFailure('INVALID_ARGUMENT', 'VT 模式必须为 ask 或 infer。');
    await mkdir(path.dirname(this.filename), { recursive: true });
    const temporary = this.filename + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify({ mode }, null, 2), { encoding: 'utf8', flag: 'wx' }); await rename(temporary, this.filename);
    this.mode = mode; this.loading = Promise.resolve(); this.emit(); return this.snapshot();
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private emit() { for (const listener of this.listeners) listener(); }
  guidance() { return this.mode === 'ask' ? 'VT：询问。已明确的任务直接处理；缺少关键字段时一次列全并询问用户，不静默补齐，不读取 DSH 权限模式决定行为。' : 'VT：自动推理。只完成用户已请求的任务；缺项可自行推理或沿用明确的同库定义，在 inferences 逐项标注字段、取值和依据；无推断传 []。已请求的协议草稿可直接应用。不得扩大任务或自行真实发令。'; }
  requireFields(fields: string[]) {
    if (fields.length) throw new RuntimeFailure('VT_INPUT_REQUIRED', this.mode === 'ask' ? '请一次性询问用户以下缺失项，确认后继续。' : '请根据当前任务补齐以下缺失项，在 inferences 标注推断依据后继续。', { vtPolicy: this.snapshot(), missingFields: fields, action: this.mode === 'ask' ? 'ask_user' : 'infer_and_label' });
  }
  checkInferences(value: unknown, required: boolean) {
    if (this.mode === 'infer' && required && !Array.isArray(value)) throw new RuntimeFailure('VT_INFERENCES_REQUIRED', '请用 inferences 标注本次推断；没有推断请传 []。', { vtPolicy: this.snapshot() });
    if (value !== undefined && !Array.isArray(value)) throw new RuntimeFailure('INVALID_ARGUMENT', 'inferences 必须为数组。');
    for (const entry of (value ?? []) as Record<string, unknown>[]) {
      if (!entry || typeof entry.field !== 'string' || typeof entry.basis !== 'string' || !Object.prototype.hasOwnProperty.call(entry, 'value')) throw new RuntimeFailure('INVALID_ARGUMENT', '每项推断需要 field、value、basis。');
      if (this.mode === 'ask' && entry.confirmed !== true) throw new RuntimeFailure('VT_CONFIRMATION_REQUIRED', '请一次性向用户确认这些推断项；确认后标记 confirmed:true。', { inferences: value, vtPolicy: this.snapshot() });
    }
  }
  checkDefinition(before: Record<string, any> | undefined, after: Record<string, any>) {
    const missing: string[] = [];
    if (!before) {
      for (const key of ['name', 'packet_format', 'target_type', 'category', 'version', 'generator_type']) if (after[key] === undefined || after[key] === null || after[key] === '') missing.push(key);
      if (after.packet_format !== 'zlq') for (const key of ['packet_id', 'packet_control', 'packet_type', 'checksum_bytes', 'include_header', 'auto_reserve', 'fill_byte']) if (after.format?.[key] === undefined || after.format?.[key] === null) missing.push('format.' + key);
    }
    for (const [index, field] of (after.parameters ?? []).entries()) {
      const existing = before?.parameters?.find((row: any) => row.name === field.name);
      if (existing) continue;
      for (const key of ['name', 'input_type', 'output_type', 'byte_order', 'input_mode']) if (field[key] === undefined || field[key] === null || field[key] === '') missing.push(`parameters[${index}].${key}`);
      if (field.input_mode === 'fixed' && field.fixed_value === undefined) missing.push(`parameters[${index}].fixed_value`);
    }
    this.requireFields(missing);
  }
}
