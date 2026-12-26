import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { ParameterCache, cacheFile, statOptional } from './parameter-cache.js';
import { compileInjection, injectionName, parameterValue, type ParameterItem } from '../../vtsuite-core/src/telecommand/parameter-table.js';
import { compileReplacement, replacementName, type ReplacementRow } from '../../vtsuite-core/src/telecommand/telemetry-replacement.js';
import { decodeInjection, decodeReplacement, refineSpecialDecode, type SpecialDecodeContext, type SpecialDecodeSnapshot } from '../../vtsuite-core/src/telecommand/special-decode.js';

type Scope = Pick<NativeModelScope, 'modelId' | 'rootPath'>;
type Supplied = Omit<SpecialDecodeSnapshot, 'commandId'> & { restoreHash?: string };
type Stored = { schema: 1; modelId: string; hash: string; snapshot: SpecialDecodeSnapshot; checksum: string; conflict?: boolean };
const maxBytes = 16 * 1024 * 1024;
const digest = (content: string) => createHash('sha256').update(content).digest('hex');
function invalid(message: string): never { throw new RuntimeFailure('SNAPSHOT_MISMATCH', message); }
function hex(value: unknown) {
  return typeof value === 'string' ? value.replace(/\s+/g, '').toUpperCase() : '';
}
function checksum({ modelId, hash, snapshot }: Pick<Stored, 'modelId' | 'hash' | 'snapshot'>) {
  return digest(JSON.stringify([modelId, hash, snapshot]));
}
async function location(scope: Scope, hash: string) {
  if (!/^[0-9a-f]{64}$/i.test(hash)) invalid('缺少有效的 BIN 摘要。');
  const dir = path.join(path.dirname(await cacheFile(scope)), 'tc-decode');
  const info = await statOptional(dir);
  if (info && (!info.isDirectory() || info.isSymbolicLink())) invalid('反解快照目录不可重定向。');
  return path.join(dir, hash.toLowerCase() + '.json');
}
async function read(scope: Scope, hash: string, file: string): Promise<Stored | undefined> {
  const info = await statOptional(file);
  if (!info) return;
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) invalid('反解快照文件无效。');
  const record: Stored = JSON.parse(await readFile(file, 'utf8'));
  if (record.schema !== 1 || record.hash !== hash.toLowerCase() || record.modelId !== scope.modelId ||
      !record.snapshot?.commandId || record.checksum !== checksum(record)) invalid('反解快照与当前型号或报文不符。');
  return record;
}

// Keep the first interpretation. Equal payload bytes may represent different
// commands or different parameter definitions, so never pick the newest one.
function equivalent(a: SpecialDecodeSnapshot, b: SpecialDecodeSnapshot) {
  const key = (entry: SpecialDecodeSnapshot) => JSON.stringify([
    entry.commandId,
    entry.items?.map(({ field, value }) => [parameterValue(field, value), field.code, field.name, field.type, field.little, field.rawLength,
      field.symbol, field.variable, field.group, field.unit, field.description, field.options]),
    entry.rows?.map(row => row.offset.trim() === ''),
  ]);
  return key(a) === key(b);
}

export class DecodeSnapshots {
  private readonly cache = new ParameterCache();
  private async table(scope: Scope) {
    return scope.rootPath ? this.cache.load(scope.modelId, await cacheFile(scope)) : undefined;
  }

  // Resolve the selected rows before generation, not against whichever table
  // happens to be active when the artifact receipt arrives.
  async prepare(scope: Scope, args: Record<string, unknown>): Promise<SpecialDecodeSnapshot | undefined> {
    const commandId = String(args.commandId ?? '');
    const values = args.parameters as Record<string, unknown> | undefined;
    const supplied = args.specialSnapshot as Supplied | undefined;
    const injection = hex(values?.[injectionName]), replacement = hex(values?.[replacementName]);
    if (!commandId || (!injection && !replacement) || (injection && replacement)) {
      if (supplied) invalid('专用指令快照缺少对应的原码字段。');
      return;
    }
    if (replacement) {
      const rows = supplied?.rows ?? decodeReplacement(replacement);
      if (!rows) return;
      const clean = rows.map(({ address, length, offset }: ReplacementRow) => ({ address, length, offset }));
      if (compileReplacement(clean).hex !== replacement) invalid('遥测替换规则与待生成原码不符。');
      return { commandId, revision: '', rows: clean };
    }
    let revision: string, items: ParameterItem[] | undefined;
    if (supplied) {
      let fields;
      const table = await this.table(scope);
      if (table && table.revision === supplied.revision) {
        fields = table.rows;
      } else if (supplied.restoreHash) {
        const old = await read(scope, supplied.restoreHash, await location(scope, supplied.restoreHash));
        if (!old || old.conflict || old.snapshot.commandId !== commandId || !old.snapshot.items ||
            old.snapshot.revision !== supplied.revision) invalid('原 BIN 的参数快照不可用，请重新解析。');
        fields = old.snapshot.items.map(item => item.field);
      } else {
        invalid('参数总表已变化，请重新核对本次参数。');
      }
      revision = supplied.revision;
      const byRow = new Map(fields.map(field => [field.row, field]));
      if (!Array.isArray(supplied.items) || !supplied.items.length) invalid('参数注入清单不能为空。');
      items = supplied.items.map(({ field, value }) => {
        const saved = byRow.get(field.row);
        if (!saved || saved.code !== field.code || typeof value !== 'string') invalid('参数来源行已变更，请重新核对。');
        return { field: saved, value };
      });
    } else {
      // Agent API supplies raw bytes. Only infer rows when the current table
      // gives an unambiguous, complete interpretation.
      const table = await this.table(scope);
      if (!table) return;
      revision = table.revision;
      items = decodeInjection(injection, table.rows);
      if (!items) return;
    }
    if (compileInjection(items).hex !== injection) invalid('注入参数与待生成原码不符。');
    return { commandId, revision, items };
  }

  async save(scope: Scope, hash: string, snapshot: SpecialDecodeSnapshot) {
    const file = await location(scope, hash);
    await mkdir(path.dirname(file), { recursive: true });
    const release = await lockfile.lock(file, { realpath: false, retries: { retries: 4, minTimeout: 20 } });
    try {
      const previous = await read(scope, hash, file);
      if (previous?.conflict || (previous && equivalent(previous.snapshot, snapshot))) return !!previous.conflict;
      const record: Stored = previous ? { ...previous, conflict: true } : {
        schema: 1, modelId: scope.modelId, hash: hash.toLowerCase(), snapshot,
        checksum: checksum({ modelId: scope.modelId, hash: hash.toLowerCase(), snapshot }),
      };
      const data = JSON.stringify(record);
      if (Buffer.byteLength(data) > maxBytes) invalid('参数快照大小超出限制。');
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temp, data, { flag: 'wx' });
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
      return !!record.conflict;
    } finally { await release(); }
  }

  // Both the agent and the operator use this path. Old files are read-only.
  async enrich(scope: Scope, result: Record<string, any>, signal: AbortSignal, pending?: SpecialDecodeSnapshot) {
    let current: ReturnType<DecodeSnapshots['table']> | undefined;
    for (const record of result.records ?? [result]) {
      signal.throwIfAborted();
      const decoded = record.decoded;
      if (!decoded?.matches?.some((match: Record<string, unknown>) => match.specialKind)) continue;
      if (pending) {
        record.decoded = refineSpecialDecode(decoded, { snapshot: pending });
        continue;
      }
      const context: SpecialDecodeContext = {};
      try {
        const hash = String(decoded.sha256 ?? '');
        const prior = scope.rootPath ? await read(scope, hash, await location(scope, hash)) : undefined;
        if (prior?.conflict) context.snapshotConflict = true;
        else if (prior) context.snapshot = prior.snapshot;
        else if (decoded.matches.some((match: Record<string, unknown>) => match.specialKind === 'parameter_injection')) {
          const table = await (current ??= this.table(scope));
          context.rows = table?.rows;
          context.revision = table?.revision;
        }
      } catch {
        context.snapshotConflict = true;
        result.snapshotWarning = '反解快照或参数总表不可用，未自动确认候选。';
      }
      record.decoded = refineSpecialDecode(decoded, context);
    }
  }
}
