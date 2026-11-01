import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import type { TelecommandService } from './service.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

type Json = Record<string, any>;
type Change = { commandId: string; definition?: Json; remove?: boolean };
export interface ProtocolProposal {
  draftId: string; modelId: string; protocolResourceId: string; sourcePath: string; expectedVersion: string;
  state: 'PROPOSED' | 'INVALID' | 'CONFLICT' | 'APPLIED'; createdAt: string;
  commandChanges: Change[]; categories: string[]; diff: Json[];
  validation: Json; impact: Json; result?: Json; inferences?: Json[]; vtMode?: string;
}
function requireValue(ok: unknown, code: string, message: string): asserts ok { if (!ok) throw new RuntimeFailure(code, message); }
function record(value: unknown): Json { requireValue(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_ARGUMENT', '需要 JSON 对象。'); return value as Json; }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function diff(before: any, after: any, pointer = ''): Json[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (before && after && typeof before === 'object' && typeof after === 'object') {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key => diff(before[key], after[key], pointer + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')));
  }
  return [{ path: pointer || '/', ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) }];
}

/** Host orchestration only. All parsing, validation, encoding and file commits remain Native APIs. */
export class AgentWorkflows {
  constructor(private readonly service: TelecommandService) {}
  private call(scope: NativeModelScope, signal: AbortSignal) { return (method: string, args: Json) => this.service.request(method, args, scope, signal) as Promise<Json>; }

  async prepareByName(args: Json, scope: NativeModelScope, signal: AbortSignal) {
    requireValue(typeof args.protocolResourceId === 'string' && args.protocolResourceId && typeof args.commandName === 'string' && args.commandName.trim(), 'INVALID_ARGUMENT', '必须明确指定当前型号协议 resourceId 和完整指令名称。');
    const call = this.call(scope, signal), candidates: Json[] = [];
    let offset: number | null = 0, version: string | undefined;
    do {
      const page = await call('tc.command.search', { protocolResourceId: args.protocolResourceId, query: args.commandName, offset, limit: 200 });
      requireValue(!version || version === page.protocolVersion, 'VERSION_CONFLICT', '检索期间协议发生变化。'); version = page.protocolVersion;
      candidates.push(...page.commands.filter((c: Json) => c.name === args.commandName)); offset = page.nextOffset;
    } while (offset !== null);
    const matches = args.commandId ? candidates.filter(c => c.command_id === args.commandId) : candidates;
    if (matches.length !== 1) throw new RuntimeFailure(matches.length ? 'COMMAND_AMBIGUOUS' : 'COMMAND_NOT_FOUND', matches.length ? '存在同名指令，请根据 candidates 指定 commandId。' : '当前协议中没有此完整名称的指令。', { protocolResourceId: args.protocolResourceId, protocolVersion: version, candidates });
    const commandId = matches[0].command_id;
    const fields = await call('tc.command.describe', { protocolResourceId: args.protocolResourceId, commandId, fieldOffset: 0, fieldLimit: 200 });
    requireValue(fields.protocolVersion === version, 'VERSION_CONFLICT', '字段读取期间协议发生变化。');
    let preview: Json;
    try { await this.service.checkCommandInputs({ ...args, commandId }, scope, signal); preview = await call('tc.command.preview', { protocolResourceId: args.protocolResourceId, commandId, parameters: args.parameters ?? {}, ...(args.targetType ? { targetType: args.targetType } : {}) }); }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof RuntimeFailure)) throw error;
      return { status: error.code, message: error.message, validation: { status: error.code, detail: error.detail }, modelId: scope.modelId, protocolResourceId: args.protocolResourceId, protocolVersion: version, commandId, commandName: args.commandName, fields: fields.definition.parameters, fieldCount: fields.fieldCount, nextFieldOffset: fields.nextFieldOffset, sent: false, createsSendRequest: false };
    }
    requireValue(preview.protocolVersion === version, 'VERSION_CONFLICT', '预览期间协议发生变化。');
    return { ...preview, modelId: scope.modelId, commandId, commandName: args.commandName, fields: fields.definition.parameters, fieldCount: fields.fieldCount, nextFieldOffset: fields.nextFieldOffset, sent: false, createsSendRequest: false };
  }

  async generateMemory(args: Json, scope: NativeModelScope, signal: AbortSignal) {
    requireValue(args.operation === 'write' || args.operation === 'dump', 'INVALID_ARGUMENT', 'operation 必须为 write/dump。');
    requireValue(typeof args.firmwareResourceId === 'string' && args.firmwareResourceId && typeof args.firmwareVersion === 'string' && args.firmwareVersion, 'FIRMWARE_REQUIRED', '必须明确固件 resourceId 和 firmwareVersion。');
    requireValue(!args.addresses, 'INVALID_ARGUMENT', '此工具只接受当前固件的唯一符号，不接受地址路径。');
    const operations = args.operations ?? [args];
    requireValue(Array.isArray(operations) && operations.length > 0 && operations.length <= 1000, 'INVALID_ARGUMENT', 'operations 需要 1–1000 项。');
    for (const row of operations) {
      record(row);
      requireValue(Number.isSafeInteger(row.symbolId) || (typeof row.qualifiedName === 'string' && row.qualifiedName), 'SYMBOL_REQUIRED', '每个操作必须指定 symbolId 或精确 qualifiedName。');
      requireValue(args.operation !== 'write' || row.value !== undefined || Array.isArray(row.values), 'VALUE_REQUIRED', '内存修改必须明确填写 value 或 values。');
    }
    const result = await this.call(scope, signal)(`tc.memory.${args.operation}.generate`, { protocolResourceId: args.protocolResourceId, commandId: args.commandId, firmwareResourceId: args.firmwareResourceId, firmwareVersion: args.firmwareVersion, operations, ...(args.headerParameters ? { headerParameters: args.headerParameters } : {}), ...(args.saveTo ? { saveTo: args.saveTo } : {}), ...(args.targetType ? { targetType: args.targetType } : {}) });
    return { ...result, modelId: scope.modelId, firmwareResourceId: args.firmwareResourceId, firmwareVersion: args.firmwareVersion, artifacts: result.artifacts.map((artifact: Json, physicalIndex: number) => ({ ...artifact, physicalIndex })), sent: false };
  }

  private file(modelId: string, draftId: string) {
    requireValue(/^[0-9a-f-]{36}$/.test(draftId), 'INVALID_DRAFT_ID', '草稿 ID 无效。');
    return path.join(this.service.runtime.options.stateDirectory, 'agent-proposals', encodeURIComponent(modelId), draftId + '.json');
  }
  private async save(proposal: ProtocolProposal) {
    const file = this.file(proposal.modelId, proposal.draftId); await mkdir(path.dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp'; await writeFile(temp, JSON.stringify(proposal, null, 2)); await rename(temp, file);
  }
  async review(args: Json, scope: NativeModelScope, signal: AbortSignal): Promise<ProtocolProposal> {
    signal.throwIfAborted();
    let proposal: ProtocolProposal;
    try { proposal = JSON.parse(await readFile(this.file(scope.modelId, args.draftId), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RuntimeFailure('DRAFT_NOT_FOUND', '当前型号没有此草稿。'); throw error; }
    requireValue(proposal.modelId === scope.modelId, 'MODEL_SCOPE_DENIED', '草稿属于其他型号。');
    this.service.access.checkReferences(scope, proposal as unknown as Json); return proposal;
  }
  private async definition(call: ReturnType<AgentWorkflows['call']>, protocolResourceId: string, commandId: string, version: string) {
    let offset: number | null = 0, definition: Json | undefined; const fields: Json[] = [];
    do {
      const page = await call('tc.command.describe', { protocolResourceId, commandId, fieldOffset: offset, fieldLimit: 200 });
      requireValue(page.protocolVersion === version, 'VERSION_CONFLICT', '读取定义期间协议已变化。');
      definition ??= page.definition; fields.push(...page.definition.parameters); offset = page.nextFieldOffset;
    } while (offset !== null);
    return { ...definition, parameters: fields } as Json;
  }
  private async draftRequest(method: string, proposal: ProtocolProposal, scope: NativeModelScope, signal: AbortSignal) {
    const call = this.call(scope, signal), common = { protocolResourceId: proposal.protocolResourceId, expectedVersion: proposal.expectedVersion, categories: proposal.categories };
    // Existing bounded upload path; validate and apply use exactly the same changes.
    const begun = await call('tc.protocol.patch.begin', common);
    try {
      let chunk: Change[] = [], bytes = 0;
      for (const change of proposal.commandChanges) {
        const size = Buffer.byteLength(JSON.stringify(change)); requireValue(size <= 600000, 'DEFINITION_TOO_LARGE', '单条草稿超过传输范围；草稿保留，请缩小单次编辑范围。');
        if (chunk.length && bytes + size > 600000) { await call('tc.protocol.patch.append', { ...common, uploadId: begun.uploadId, commandChanges: chunk }); chunk = []; bytes = 0; }
        chunk.push(change); bytes += size;
      }
      if (chunk.length) await call('tc.protocol.patch.append', { ...common, uploadId: begun.uploadId, commandChanges: chunk });
      return await call(method, { ...common, uploadId: begun.uploadId });
    } finally { await call('tc.protocol.patch.cancel', { ...common, uploadId: begun.uploadId }).catch(() => {}); }
  }
  async propose(args: Json, scope: NativeModelScope, signal: AbortSignal) {
    const call = this.call(scope, signal), protocolResourceId = args.protocolResourceId;
    const opened = await call('tc.protocol.describe', { protocolResourceId });
    requireValue(opened.sourceFormat === 'JSON' && /\.json$/i.test(String(opened.file?.path ?? '')), 'JSON_LIBRARY_REQUIRED', '编辑草稿必须指定整个 JSON 协议库；XML 请明确另存为 JSON 后再提议，不会自动转换或覆盖。');
    requireValue(typeof args.expectedVersion === 'string' && args.expectedVersion === opened.version, 'VERSION_CONFLICT', '提议需要明确且仍有效的 expectedVersion。');
    requireValue(Array.isArray(args.changes) && args.changes.length <= 1000, 'INVALID_ARGUMENT', 'changes 必须是最多 1000 项的明确编辑数组。');
    const commandChanges: Change[] = [], diffs: Json[] = [], ids = new Set<string>();
    for (const raw of args.changes) {
      signal.throwIfAborted(); const edit = record(raw); requireValue(typeof edit.commandId === 'string' && edit.commandId, 'INVALID_ARGUMENT', '每项编辑必须明确 commandId。');
      requireValue(!ids.has(edit.commandId.toLowerCase()), 'INVALID_ARGUMENT', '一次草稿中每条指令只能出现一次，请合并修改。'); ids.add(edit.commandId.toLowerCase());
      let before: Json | undefined;
      try { before = await this.definition(call, protocolResourceId, edit.commandId, opened.version); } catch (error) { if ((error as RuntimeFailure).code !== 'COMMAND_NOT_FOUND' || !edit.definition || edit.remove) throw error; }
      if (edit.remove) { requireValue(before, 'COMMAND_NOT_FOUND', '待删除指令不存在。'); commandChanges.push({ commandId: edit.commandId, remove: true }); diffs.push({ commandId: edit.commandId, action: 'remove', before }); continue; }
      const after = clone(edit.definition ? record(edit.definition) : before);
      requireValue(after, 'COMMAND_NOT_FOUND', '新增指令必须提供完整 definition。');
      const patch = edit.commandPatch ? record(edit.commandPatch) : {};
      requireValue(!('parameters' in patch), 'INVALID_ARGUMENT', '字段修改请使用 fieldEdits 或完整 definition。'); Object.assign(after, patch);
      if (edit.fieldEdits) for (const rawField of edit.fieldEdits) {
        const fieldEdit = record(rawField), fields = after.parameters;
        requireValue(Array.isArray(fields) && Number.isInteger(fieldEdit.index) && fieldEdit.index >= 0 && fieldEdit.index <= fields.length, 'FIELD_NOT_FOUND', '字段索引越界。');
        if (fieldEdit.action === 'insert') fields.splice(fieldEdit.index, 0, clone(record(fieldEdit.field)));
        else { requireValue(fieldEdit.index < fields.length, 'FIELD_NOT_FOUND', '字段不存在。');
          if (fieldEdit.action === 'remove') fields.splice(fieldEdit.index, 1);
          else { requireValue(!fieldEdit.action || fieldEdit.action === 'update', 'INVALID_ARGUMENT', '字段操作无效。'); Object.assign(fields[fieldEdit.index], record(fieldEdit.patch)); }
        }
      }
      this.service.policy.checkDefinition(before, after);
      commandChanges.push({ commandId: edit.commandId, definition: after }); diffs.push({ commandId: edit.commandId, action: before ? 'update' : 'create', changes: diff(before, after) });
    }
    const categories = args.categories === undefined ? opened.categories : args.categories;
    requireValue(Array.isArray(categories) && categories.every((v: unknown) => typeof v === 'string' && v.trim()), 'INVALID_CATEGORY', 'categories 必须是非空分类名称数组。');
    const categoryDiff = diff(opened.categories, categories); if (categoryDiff.length) diffs.push({ action: 'categories', changes: categoryDiff });
    requireValue(diffs.some(d => d.action !== 'update' || d.changes.length), 'NO_CHANGES', '草稿没有修改。');
    const proposal: ProtocolProposal = { draftId: randomUUID(), modelId: scope.modelId, protocolResourceId, sourcePath: opened.file.path, expectedVersion: opened.version, createdAt: new Date().toISOString(), state: 'PROPOSED', inferences: args.inferences ?? [], vtMode: this.service.policy.mode, commandChanges, categories, diff: diffs, validation: {}, impact: { affectedCommandIds: [...ids], invalidatesPreview: true, requiresNewSendReview: true, preservesRecentInputsByFieldCompatibility: true, writesFile: false, sent: false } };
    try {
      proposal.validation = await this.draftRequest('tc.protocol.validate', proposal, scope, signal);
      // Show the categories Native will actually commit, including categories
      // still referenced by unchanged commands. Never report a false deletion.
      proposal.categories = proposal.validation.categories;
      proposal.diff = proposal.diff.filter(entry => entry.action !== 'categories');
      const actualCategoryDiff = diff(opened.categories, proposal.categories);
      if (actualCategoryDiff.length) proposal.diff.push({ action: 'categories', changes: actualCategoryDiff });
      requireValue(proposal.diff.some(entry => entry.action !== 'update' || entry.changes.length), 'NO_CHANGES', 'Native 规范化后没有修改；删除仍被引用的分类时需同时移动相关指令。');
    }
    catch (error) { const e = error as RuntimeFailure; proposal.validation = { status: e.code, message: e.message }; proposal.state = 'INVALID'; }
    signal.throwIfAborted(); await this.save(proposal);
    return { ...proposal, status: proposal.state === 'PROPOSED' ? 'PROPOSED' : 'DRAFT_INVALID', draftPreserved: true, writesFile: false, sent: false };
  }
  async apply(args: Json, scope: NativeModelScope, signal: AbortSignal, approve: (proposal: ProtocolProposal) => Promise<boolean>): Promise<Json> {
    const proposal = await this.review(args, scope, signal);
    if (proposal.state === 'APPLIED') return { ...proposal.result, alreadyApplied: true, draftId: proposal.draftId, sent: false };
    requireValue(args.expectedVersion === proposal.expectedVersion, 'VERSION_CONFLICT', '审批版本与草稿版本不一致；草稿已保留。');
    requireValue(proposal.state === 'PROPOSED', 'DRAFT_NOT_APPLICABLE', '无效或冲突草稿不可应用，请基于当前版本重新提议。');
    if (!await approve(clone(proposal))) throw new RuntimeFailure('HUMAN_APPROVAL_REQUIRED', '未取得操作者本次明确审批；协议未改写，草稿保留。', { draftId: proposal.draftId, draftPreserved: true });
    signal.throwIfAborted();
    try {
      const call = this.call(scope, signal), current = await call('tc.protocol.describe', { protocolResourceId: proposal.protocolResourceId });
      requireValue(current.sourceFormat === 'JSON', 'JSON_LIBRARY_REQUIRED', '协议已被替换为其他格式，停止应用。');
      requireValue(current.version === proposal.expectedVersion, 'VERSION_CONFLICT', '审批后协议版本发生变化；未覆盖，草稿保留。');
      requireValue(String(current.file.path).toLowerCase() === proposal.sourcePath.toLowerCase(), 'VERSION_CONFLICT', '协议来源路径已变更；即使内容相同，也需重新提议和审批。');
      const result = await this.draftRequest('tc.protocol.update', proposal, scope, signal);
      proposal.state = 'APPLIED'; proposal.result = result;
      try { await this.save(proposal); }
      catch { throw new RuntimeFailure('DRAFT_STATUS_WRITE_FAILED', '协议已原子保存，但草稿状态更新失败；请核对当前协议版本，不要盲目重试。', { draftId: proposal.draftId, protocolCommitted: true, result }); }
      return { ...result, draftId: proposal.draftId, approved: true, sent: false };
    } catch (error) {
      if (['VERSION_CONFLICT', 'PROTOCOL_CHANGED'].includes((error as RuntimeFailure).code)) { proposal.state = 'CONFLICT'; await this.save(proposal); }
      if (error instanceof RuntimeFailure) throw new RuntimeFailure(error.code === 'PROTOCOL_CHANGED' ? 'VERSION_CONFLICT' : error.code, error.message, { ...record(error.detail ?? {}), draftId: proposal.draftId, draftPreserved: true });
      throw error;
    }
  }
}
