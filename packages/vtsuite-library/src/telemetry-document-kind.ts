import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export type TelemetryFileKind = 'set' | 'protocol' | 'external' | 'invalid';

export interface TelemetryDocumentKindResult {
  valid: boolean;
  kind?: TelemetryFileKind;
  documentType?: string;
  schemaVersion?: string;
  name?: string;
  reason?: string;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function protocolDocumentIssue(value: unknown, allowUnnamed = false): string | undefined {
  if (!isObject(value)) return '来源 protocol 必须是 JSON 对象。';
  const documentType = text(value.documentType);
  if (documentType === 'vtm.protocol-set') return '来源不能嵌套另一个遥测协议集。';
  if (documentType && documentType !== 'vtm.telemetry-protocol') return `无法识别的协议 documentType「${documentType}」。`;
  const schemaVersion = text(value.schemaVersion);
  if (schemaVersion !== '1.0' && schemaVersion !== '2.0') return 'schemaVersion 必须为 1.0 或 2.0。';
  if (!allowUnnamed && !text(value.protocolName)) return 'protocolName 不能为空。';
  if (!Array.isArray(value.telemetry)) return '缺少 telemetry 数组。';
  return undefined;
}

/** Classifies JSON by its document contents. Native Codec remains authoritative for protocol validity. */
export function classifyTelemetryDocument(value: unknown): TelemetryDocumentKindResult {
  if (!isObject(value)) return { valid: false, kind: 'invalid', reason: '文件根节点必须是 JSON 对象。' };

  const documentType = text(value.documentType);
  const schemaVersion = text(value.schemaVersion);
  if (documentType === 'vtm.protocol-set') {
    if (schemaVersion !== '1.0') return { valid: false, kind: 'invalid', documentType, schemaVersion, reason: '遥测协议集 schemaVersion 必须为 1.0。' };
    const protocolSetId = text(value.protocolSetId);
    const name = text(value.protocolSetName);
    if (!protocolSetId) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: '缺少 protocolSetId。' };
    if (!name) return { valid: false, kind: 'invalid', documentType, schemaVersion, reason: '缺少 protocolSetName。' };
    if (!Array.isArray(value.sources)) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: '缺少 sources 数组。' };

    const sourceIds = new Set<string>();
    for (let index = 0; index < value.sources.length; index++) {
      const source = value.sources[index];
      if (!isObject(source)) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: `第 ${index + 1} 个来源必须是对象。` };
      const sourceId = text(source.sourceId);
      if (!sourceId) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: `第 ${index + 1} 个来源缺少 sourceId。` };
      if (sourceIds.has(sourceId)) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: `第 ${index + 1} 个来源的 sourceId「${sourceId}」重复。` };
      sourceIds.add(sourceId);
      if (!text(source.groupName)) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: `第 ${index + 1} 个来源缺少 groupName。` };
      if (!text(source.originalFilename)) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: `第 ${index + 1} 个来源缺少 originalFilename。` };
      const issue = protocolDocumentIssue(source.protocol);
      if (issue) return { valid: false, kind: 'invalid', documentType, schemaVersion, name, reason: `第 ${index + 1} 个来源无效：${issue}` };
    }
    return { valid: true, kind: 'set', documentType, schemaVersion, name };
  }

  if (documentType && documentType !== 'vtm.telemetry-protocol') {
    return { valid: false, kind: 'invalid', documentType, schemaVersion, reason: `无法识别的 documentType「${documentType}」。` };
  }
  const issue = protocolDocumentIssue(value, true);
  if (issue) return { valid: false, kind: 'invalid', documentType: documentType || undefined, schemaVersion, reason: issue };
  return { valid: true, kind: 'protocol', documentType: documentType || 'vtm.telemetry-protocol', schemaVersion, name: text(value.protocolName) };
}

interface CachedKind {
  size: number;
  modified: number;
  changed: number;
  result: TelemetryDocumentKindResult;
}

/** Shared file classifier used by the library UI and telemetry Host. */
export class TelemetryDocumentKinds {
  private readonly json = new Map<string, CachedKind>();

  async inspect(file: string): Promise<TelemetryDocumentKindResult | undefined> {
    const extension = path.extname(file).toLowerCase();
    try {
      const { size, mtimeMs, ctimeMs } = await stat(file);
      const externalExtension = ['.xml', '.lzp', '.docx', '.xls', '.xlsx'].includes(extension);
      if (!Number.isFinite(size)) return undefined;
      if (size > 64 * 1024 * 1024) return extension === '.json'
        ? { valid: false, kind: 'invalid', reason: 'JSON 协议文件超过 64 MiB。' }
        : externalExtension ? { valid: true, kind: 'external', documentType: 'import-source', name: path.basename(file) } : undefined;
      const cached = this.json.get(file);
      if (cached?.size === size && cached.modified === mtimeMs && cached.changed === ctimeMs) return cached.result;
      if (extension !== '.json') {
        const handle = await open(file, 'r');
        let startsWithJson = false;
        try {
          const prefix = Buffer.alloc(4096);
          const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
          startsWithJson = prefix.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '').trimStart().startsWith('{');
        } finally { await handle.close(); }
        if (!startsWithJson) return externalExtension
          ? { valid: true, kind: 'external', documentType: 'import-source', name: path.basename(file) }
          : undefined;
      }
      let result: TelemetryDocumentKindResult;
      try {
        result = classifyTelemetryDocument(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
      } catch (error) {
        if (error instanceof SyntaxError) result = { valid: false, kind: 'invalid', reason: `JSON 格式错误：${error.message}` };
        else throw error;
      }
      this.json.set(file, { size, modified: mtimeMs, changed: ctimeMs, result });
      return result;
    } catch {
      this.json.delete(file);
      return undefined;
    }
  }

  async read(file: string): Promise<TelemetryFileKind | undefined> {
    return (await this.inspect(file))?.kind;
  }

  invalidate(file?: string) {
    if (file === undefined) this.json.clear();
    else this.json.delete(file);
  }
}
