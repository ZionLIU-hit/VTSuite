import { useCallback, useEffect, useMemo, useState } from 'react';
import { displayCommandCode } from '../../vtsuite-telecommand-ui/src/bin-identity.js';
import { asJson, type Call, type Json, type Preflight, type Publication, type Specification, type Step } from './model.js';
import type { TcRead } from './command-fields.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';
import type { CommandOption } from './command-options.js';

type Reference = { id: string; stepId: string; branchId?: string; updated?: boolean; detail?: string; name?: string; hash?: string };
export type BinIssue = Reference & { kind: 'missing' | 'changed' | 'error'; label: string; message: string };
type BinInfo = { row?: ResourceChoice; issue?: BinIssue };
export type BinDiagnostics = {
  byId: ReadonlyMap<string, BinInfo>;
  byStep: ReadonlyMap<string, BinIssue[]>;
  releaseByStep: ReadonlyMap<string, BinIssue[]>;
  loading: boolean;
  fileStamp: string;
  refresh(): void;
};
type FileState = { id: string; name: string; size?: number; mtimeMs?: number; ctimeMs?: number; error?: string; missing?: boolean };
type CheckedFile = { file: FileState; row?: CommandOption; error?: string; changed?: boolean; opened?: boolean; expected?: string; snapshotError?: string };

const list = (value: unknown) => Array.isArray(value) ? value.map(asJson) : [];
const string = (value: unknown) => typeof value === 'string' ? value.trim() : '';

// A physical command can appear both in the authoring payload and in the
// compiled image. Keep distinct uses, including two branches of one step.
export function binReferences(steps: Step[] = [], frozen: Json[] = [], linked: string[] = [], changes: Json = {}) {
  const updates = new Set(linked);
  const refs = new Map<string, Reference>();
  function collect(stepId: string, group: Json, branchId?: string) {
    const payload = asJson(group.payload ?? group);
    function add(command: Json, compiled: boolean) {
      const id = string(compiled ? asJson(command.dependency).bin_resource_id : command.bin_resource_id ?? command.resourceId ?? command.resource_id);
      if (!id || !stepId || (!compiled && command.command_source && !['bin', 'bin_artifact'].includes(String(command.command_source)))) return;
      const key = JSON.stringify([stepId, branchId, id]);
      const previous = refs.get(key);
      refs.set(key, { id, stepId, branchId,
        name: string(command.command_name) || previous?.name,
        hash: string(asJson(command.dependency).bin_sha256) || previous?.hash,
        detail: string(changes[string(command.physical_step_id)]) || previous?.detail,
        updated: previous?.updated || updates.has(string(command.physical_step_id)) });
    }
    add(payload, false);
    for (const command of list(payload.physical_commands)) add(command, false);
    for (const command of list(group.compiled_commands)) add(command, true);
  }
  for (const step of [...steps, ...frozen]) {
    const id = string(step.step_id);
    collect(id, step);
    const branches = list(asJson(step.payload).conditional_branches ?? step.conditional_branches ?? step.compiled_branches);
    branches.forEach((branch, index) => collect(id, branch, string(branch.branch_id) || 'branch-' + (index + 1)));
  }
  return [...refs.values()];
}

function describedRow(file: FileState, result: Json): CommandOption {
  const meta = asJson(result.metadata), info = asJson(result.file);
  if ((result.status && result.status !== 'OK') || (result.resourceId && result.resourceId !== file.id))
    throw Error(string(result.message) || '读取的 BIN 与引用不一致。');
  if (info.exists === false) throw Error('文件不存在。');
  if (meta.enabled === false) throw Error('指令已停用。');
  if (meta.vtcUnindexed) throw Error('主控索引中没有对应的指令。');
  const code = displayCommandCode(string(meta.commandCode), meta.vtcNode);
  const name = string(meta.commandName) || string(info.name) || file.name;
  return { id: file.id, label: [code, name].filter(Boolean).join(' ') || 'BIN 指令文件', code,
    path: string(info.path), targetType: string(meta.targetType) || undefined,
    payloadSemantics: string(meta.payloadSemantics) || undefined, vtcNode: string(meta.vtcNode) || undefined,
    hasControl: !!(meta.vtcControl || meta.vtcControlOverride), defaultInterfaceId: string(meta.defaultInterfaceId) || undefined };
}

const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
export async function readBinStates(ids: string[], call: Call, signal: AbortSignal) {
  const files: FileState[] = [];
  for (let offset = 0; offset < ids.length; offset += 300) {
    signal.throwIfAborted();
    const batch = ids.slice(offset, offset + 300);
    let rows: Map<string, FileState>;
    try {
      const result = await call<{ files: FileState[] }>('test.publish.binState', { ids: batch });
      rows = new Map(result.files.map(item => [item.id, item]));
    } catch (error) {
      rows = new Map(batch.map(id => [id, { id, name: '', error: reason(error) }]));
    }
    for (const id of batch) files.push(rows.get(id) ?? { id, name: '', error: '未返回文件状态。' });
  }
  signal.throwIfAborted();
  return files;
}

// Keep the picker restricted to the workset. Metadata for a referenced but
// unopened BIN is read directly, never added to the workset or used to send.
export async function resolveBinRows(files: FileState[], opened: ReadonlyMap<string, ResourceChoice>,
    previous: ReadonlyMap<string, CheckedFile>, read: TcRead, signal: AbortSignal, refresh = false, rechecked = false, expected: ReadonlyMap<string, string> = new Map()) {
  const next = new Map<string, CheckedFile>();
  let cursor = 0;
  async function worker() {
    while (cursor < files.length) {
      signal.throwIfAborted();
      const file = files[cursor++], prior = previous.get(file.id), row = opened.get(file.id);
      const same = !!prior && JSON.stringify(prior.file) === JSON.stringify(file);
      const changed = !rechecked && !!prior && (prior.changed || (!same && !prior.file.error && !prior.file.missing));
      const item: CheckedFile = { file, changed, row, opened: !!row };
      if (file.missing || file.error) {
        item.row ??= prior?.row;
      } else if (!refresh && same && !prior.opened && !row) {
        item.row = prior.row;
        item.error = prior.error;
      } else if (!row) {
        try {
          const response = await read('tc.bin.describe', { resourceId: file.id }, signal);
          item.row = describedRow(file, response);
        } catch (error) {
          signal.throwIfAborted();
          item.error = reason(error);
        }
      }
      // When one missing file forced a captured-only view, the native live
      // publication did not report changes to the other commands. A guarded
      // read checks the effective BIN (including edits) without writing a
      // verification event. Never use its returned byte as command content.
      const hash = expected.get(file.id);
      if (hash && !file.error && !file.missing && !item.error) {
        item.expected = hash;
        if (!refresh && same && prior.expected === hash) item.snapshotError = prior.snapshotError;
        else try {
          const result = await read('tc.bin.read', { resourceId: file.id, offset: 0, length: 1, expectedVersion: hash }, signal);
          if (result.status !== 'OK') throw Error(string(result.message) || '无法核对历史指令。');
        } catch (error) {
          signal.throwIfAborted();
          item.snapshotError = reason(error);
        }
      }
      next.set(file.id, item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, 3) }, worker));
  signal.throwIfAborted();
  return next;
}

// Only the latest release of this same specification is a baseline for the
// draft. A selected historical version must not change its step annotations.
export function flagPublishedUpdates(draft: Reference[], release: Reference[]) {
  const key = (ref: Reference) => JSON.stringify([ref.id, ref.stepId, ref.branchId]);
  const changed = new Set(release.filter(ref => ref.updated).map(key));
  return draft.map(ref => changed.has(key(ref)) ? { ...ref, updated: true } : ref);
}

export function binIssues(draft: Reference[], release: Reference[], checked: ReadonlyMap<string, CheckedFile>) {
  const byId = new Map<string, BinInfo>();
  function index(refs: Reference[], published: boolean) {
    const map = new Map<string, BinIssue[]>();
    for (const ref of refs) {
      const item = checked.get(ref.id);
      const label = item?.file.name || item?.row?.label || ref.name || 'BIN 文件';
      const error = item?.file.error || item?.error;
      let issue: BinIssue | undefined;
      if (item?.file.missing) issue = { ...ref, label, kind: 'missing', message: '文件缺失，请恢复文件或重新绑定指令。' };
      else if (error) issue = { ...ref, label, kind: 'error', message: error };
      else if (published && item?.snapshotError && item.expected === ref.hash) issue = { ...ref, label, kind: 'error', message: item.snapshotError };
      else if (ref.updated) issue = { ...ref, label, kind: 'changed', message: ref.detail || '指令与发布时不同，请核对当前内容。' };
      else if (!published && item?.changed) issue = { ...ref, label, kind: 'changed', message: '文件有变动，请重新预检。' };
      if (issue) {
        const rows = map.get(ref.stepId) ?? [];
        rows.push(issue);
        map.set(ref.stepId, rows);
      }
      if (!byId.has(ref.id)) byId.set(ref.id, { row: item?.row ?? { id: ref.id, label }, issue });
    }
    return map;
  }
  return { byId, byStep: index(draft, false), releaseByStep: index(release, true) };
}

// Browsing a live publication normally has no picker. Its compiled commands
// already provide the resolved names, so do not replay every metadata RPC.
// A draft still needs live routing metadata, including when the picker is empty.
export function knownBinRows(bins: ResourceChoice[], draft: Reference[], release: Reference[]) {
  const known = new Map(bins.map(row => [row.id, row]));
  const edited = new Set(draft.map(ref => ref.id));
  for (const ref of release) if (!known.has(ref.id) && !edited.has(ref.id) && ref.name)
    known.set(ref.id, { id: ref.id, label: ref.name });
  return known;
}

type Inputs = Pick<EditorResources, 'bins' | 'loadingBins'> & {
  draft?: Specification; publication?: Publication; preflight?: Preflight;
  readCommand: TcRead; call: Call; revision: string; active: boolean; latestRevision?: number;
};
type Snapshot = { call: Call; files: Map<string, CheckedFile>; stamp: string; ids: string;
  preflight?: Preflight; refresh: number; revision: string };

export function useBinDiagnostics({ draft, publication, preflight, readCommand, call, revision, active, bins, loadingBins, latestRevision }: Inputs): BinDiagnostics {
  const prepared = useMemo(() => binReferences(Array.isArray(preflight?.expanded_steps) && preflight.expanded_steps.length
    ? preflight.expanded_steps : draft?.steps, preflight?.frozen_steps), [draft?.steps, preflight]);
  const release = useMemo(() => binReferences(publication?.specification?.steps, publication?.frozen_steps, publication?.linked_bin_updates, asJson(publication?.bin_changes)), [publication]);
  const draftRefs = useMemo(() => !preflight && draft && publication && draft.specification_id === publication.specification_id &&
    publication.publication_revision === latestRevision ? flagPublishedUpdates(prepared, release) : prepared,
    [prepared, release, draft?.specification_id, publication, preflight, latestRevision]);
  const expected = useMemo(() => {
    const result = new Map<string, string>();
    if (publication?.read_only_snapshot) for (const ref of release) if (ref.hash) result.set(ref.id, ref.hash);
    return result;
  }, [publication?.read_only_snapshot, release]);
  // Avoid restarting an in-flight check on every keystroke in a step title.
  const ids = useMemo(() => JSON.stringify([...new Set([...prepared, ...release].map(ref => ref.id))].sort()), [prepared, release]);
  const draftIds = useMemo(() => JSON.stringify([...new Set(prepared.map(ref => ref.id))].sort()), [prepared]);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(n => n + 1), []);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const current = snapshot?.call === call ? snapshot : undefined;
  useEffect(() => {
    if (!active || ids === '[]' || loadingBins) return;
    const request = new AbortController(), { signal } = request;
    const opened = knownBinRows(bins, prepared, publication?.read_only_snapshot ? [] : release);
    const keys: string[] = JSON.parse(ids);
    let prior = current;
    let busy = false;
    const check = async (force = false) => {
      if (busy || signal.aborted || document.hidden) return;
      busy = true;
      try {
        const files = await readBinStates(keys, call, signal);
        const stamp = JSON.stringify(files);
        if (!force && prior?.stamp === stamp) return;
        const rows = await resolveBinRows(files, opened, prior?.files ?? new Map(), readCommand, signal,
          prior?.refresh !== version || prior.revision !== revision, !!preflight && preflight !== prior?.preflight, expected);
        if (!signal.aborted) {
          prior = { call, files: rows, ids, stamp, refresh: version, preflight, revision };
          setSnapshot(prior);
        }
      } catch (error) {
        if (!signal.aborted) console.warn('检查细则 BIN 失败', error);
      } finally { busy = false; }
    };
    void check(true);
    const resume = () => void check();
    const timer = window.setInterval(resume, 3000);
    window.addEventListener('focus', resume);
    return () => { request.abort(); window.clearInterval(timer); window.removeEventListener('focus', resume); };
  }, [active, loadingBins, ids, draftIds, readCommand, call, revision, version, bins, preflight, expected]);
  const indexed = useMemo(() => binIssues(draftRefs, release, current?.files ?? new Map()), [draftRefs, release, current]);
  const valid = current?.ids === ids && current.revision === revision && current.refresh === version;
  return { ...indexed, refresh, loading: !!active && ids !== '[]' && !valid, fileStamp: valid ? current.stamp : '' };
}
