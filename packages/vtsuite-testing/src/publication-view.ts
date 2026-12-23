import path from 'node:path';
import { readFile, writeFile, rename, lstat, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { LibraryError } from '../../vtsuite-library/src/types.js';
import { MasterCommandPaths } from '../../vtsuite-library/src/search/master-commands.js';
import { decodeResourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';

type Row = Record<string, unknown>;
type Note = { label: string; pinned: boolean; gitRef: string };

export async function binState(scope: NativeModelScope, ids: unknown, signal: AbortSignal) {
  if (!Array.isArray(ids) || ids.length > 1000) throw new RuntimeFailure('INVALID_ARGUMENT', '请分批检查关联文件。');
  const sources = new Map(scope.sources.map(s => [s.id, s]));
  const entries = [...new Set(ids)];
  const files: Row[] = [];
  // Cache parent checks within this pass only. A moved directory must be detected next time.
  const paths = new MasterCommandPaths();
  const roots = new Map<string, Promise<string>>();
  const checked = new Map<string, ReturnType<typeof lstat>>();
  const inspect = (file: string) => {
    if (!checked.has(file)) checked.set(file, lstat(file));
    return checked.get(file)!;
  };
  async function probe(id: string) {
    let name = 'BIN';
    try {
      const [sourceId, relative] = decodeResourceId(id);
      const source = sources.get(sourceId);
      if (relative) name = path.basename(relative);
      if (source?.resourceKind !== 'command_library' || (source.type === 'file') !== !relative)
        return { id, name, error: '关联指令库未登记或登记范围已变化。' };
      let file = source.absolutePath;
      if (!relative) name = path.basename(file);
      if (path.extname(name).toLowerCase() !== '.bin') return { id, name, error: '关联文件不是 BIN。' };
      // Drafts and releases keep their original IDs. Only probe the mapped file,
      // without loading a workset or rewriting the captured command reference.
      let physical = relative;
      if (relative) {
        if (!roots.has(sourceId)) roots.set(sourceId, sourceRoot(source, signal));
        file = await roots.get(sourceId)!;
        physical = (await paths.resolve(source, file, relative, signal)).physical;
      }
      for (const part of physical ? physical.split('/') : []) {
        signal.throwIfAborted();
        const dir = await inspect(file);
        if (!dir?.isDirectory() || dir.isSymbolicLink()) return { id, name, error: '来源目录无效或已重定向。' };
        file = path.join(file, part);
      }
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) return { id, name, error: '文件无效或已重定向。' };
      return { id, name, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
    } catch (e) {
      signal.throwIfAborted();
      if (e instanceof LibraryError && (e.status === 'VTC_INDEX_INVALID' || e.status === 'OUTSIDE_REGISTERED_SCOPE'))
        return { id, name, error: e.message };
      const missing = (e instanceof LibraryError && e.status === 'SOURCE_MISSING') ||
        ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code || '');
      return { id, name, missing, error: missing ? '文件缺失' : '无法读取关联文件，请核对路径与权限。' };
    }
  }
  for (let i = 0; i < entries.length; i += 12) {
    signal.throwIfAborted();
    files.push(...await Promise.all(entries.slice(i, i + 12).map(probe)));
  }
  signal.throwIfAborted();
  return { status: 'OK', files };
}

async function publicationDir(scope: NativeModelScope, id: unknown) {
  if (!scope.rootPath || !path.isAbsolute(scope.rootPath) || typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,95}$/.test(id))
    throw new RuntimeFailure('TEST_SPEC_ID_INVALID', '型号目录或细则标识无效。');
  let root = scope.rootPath;
  for (const part of ['', '.vtsuite', 'testing', 'publications', id]) {
    root = path.join(root, part);
    const entry = await lstat(root);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '发布目录被重定向。');
  }
  return root;
}
async function jsonFile(file: string, limit: number) {
  const entry = await lstat(file);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > limit)
    throw new RuntimeFailure('PUBLICATION_INVALID', '版本文件无效。');
  return JSON.parse(await readFile(file, 'utf8'));
}

// Only the viewer can request this fallback. The native list validates the original
// snapshot digest, revision and model. No launch or delivery API accepts this view.
export async function capturedView(scope: NativeModelScope, summary: Row, error: string) {
  const id = summary.specification_id, n = summary.publication_revision;
  if (!Number.isSafeInteger(n) || Number(n) < 1 || !summary.snapshot_sha256) throw new Error('无效的发布版本。');
  const dir = await publicationDir(scope, id);
  const original = await jsonFile(path.join(dir, 'rev-' + n + '.json'), 128 * 1024 * 1024);
  if (original.specification_id !== id || original.publication_revision !== n ||
      original.specification?.model_id !== scope.modelId || original.snapshot_sha256 !== summary.snapshot_sha256 ||
      original.source_spec_sha256 !== summary.source_spec_sha256 || !Array.isArray(original.frozen_steps))
    throw new RuntimeFailure('PUBLICATION_INVALID', '发布记录不匹配。');
  return { ...original, source_error: error, read_only_snapshot: true };
}

function normalize(input: Row): Note {
  if (typeof input.label !== 'string' || input.label.length > 60 || typeof input.gitRef !== 'string' ||
      input.gitRef.length > 100 || typeof input.pinned !== 'boolean' || /[\x00-\x1F]/.test(input.label + input.gitRef))
    throw new RuntimeFailure('INVALID_ARGUMENT', '版本名称或 Git 标识无效。');
  return { label: input.label.trim(), pinned: input.pinned, gitRef: input.gitRef.trim() };
}
async function loadNotes(dir: string): Promise<Record<string, Note>> {
  try {
    const data = await jsonFile(path.join(dir, 'version-notes.json'), 4 * 1024 * 1024);
    if (data.schema !== 1 || !data.notes || typeof data.notes !== 'object') throw new Error('版本备注格式无效。');
    return Object.fromEntries(Object.entries(data.notes).filter(([key]) => /^[0-9a-f]{64}$/.test(key))
      .map(([key, note]) => [key, normalize(note as Row)]));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
}
export async function withNotes(scope: NativeModelScope, id: string, rows: Row[]) {
  if (!rows.length) return [];
  const notes = await loadNotes(await publicationDir(scope, id));
  return rows.map(row => ({ ...row, versionNote: notes[String(row.snapshot_sha256)] ?? null }));
}
async function editNotes(dir: string, change: (notes: Record<string, Note>) => boolean | Promise<boolean>) {
  const file = path.join(dir, 'version-notes.json');
  const temp = file + '.' + randomUUID();
  const lock = file + '.lock';
  await writeFile(lock, '', { flag: 'wx' }).catch(() => { throw new Error('暂时无法写入版本备注，请检查权限或稍后重试。'); });
  try {
    const notes = await loadNotes(dir);
    if (!await change(notes)) return;
    await writeFile(temp, JSON.stringify({ schema: 1, notes }, null, 2) + '\n', { flag: 'wx' });
    await rename(temp, file);
  } finally {
    await Promise.all([rm(temp, { force: true }), rm(lock, { force: true })]);
  }
}
export async function saveNote(scope: NativeModelScope, summary: Row, input: Row) {
  const key = String(summary.snapshot_sha256);
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('无效的版本指纹。');
  const dir = await publicationDir(scope, summary.specification_id);
  const note = normalize(input);
  await editNotes(dir, async notes => {
    // A concurrent delete may have committed since the native list was read.
    const revision = summary.publication_revision;
    if (!Number.isSafeInteger(revision) || Number(revision) <= 0 ||
        !await lstat(path.join(dir, 'rev-' + revision + '.json')).then(s => s.isFile(), () => false))
      throw new Error('该版本已不可用，请重新打开细则。');
    if (JSON.stringify(notes[key] ?? null) !== JSON.stringify(input.previous ? normalize(input.previous as Row) : null))
      throw new Error('版本备注已由其他窗口修改，请重新打开细则。');
    notes[key] = note;
    return true;
  });
  return { status: 'OK', note };
}
export async function removeNote(scope: NativeModelScope, id: unknown, key: unknown) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw new Error('无效的版本指纹。');
  await editNotes(await publicationDir(scope, id), notes => {
    if (!notes[key]) return false;
    delete notes[key];
    return true;
  });
}

function commands(snapshot: Row): Row[] {
  const array = (value: unknown): Row[] => Array.isArray(value) ? value : [];
  return array(snapshot.frozen_steps).flatMap(step => [step, ...array(step.compiled_branches)])
    .flatMap(group => array(group.compiled_commands));
}

// Compare command payloads, not transport headers. Keep only a short window
// around the first difference so a large BIN cannot double the view payload.
export function payloadChanges(old: Row, live: Row) {
  const before = new Map(commands(old).map(cmd => [cmd.physical_step_id, cmd]));
  const updated = new Set(live.linked_bin_updates as string[]);
  const notes: Record<string, string> = Object.create(null);
  for (const cmd of commands(live)) {
    const id = String(cmd.physical_step_id);
    const original = before.get(id);
    if (!updated.has(id) || !original) continue;
    const a = String(original.command_payload_hex ?? '').replace(/\s/g,'').toUpperCase();
    const b = String(cmd.command_payload_hex ?? '').replace(/\s/g,'').toUpperCase();
    if (a === b) { notes[id] = '码字未变，关联信息有变化。'; continue; }
    let i = 0;
    while (i < a.length && i < b.length && a.slice(i,i+2) === b.slice(i,i+2)) i += 2;
    const excerpt = (value: string) => (value.slice(i,i+16).match(/../g)?.join(' ') ?? '末尾') +
      (value.length > i+16 ? ' …' : '');
    notes[id] = '长度 ' + a.length/2 + ' → ' + b.length/2 + ' 字节，首处差异在第 ' +
      (i/2+1) + ' 字节，HEX ' + excerpt(a) + ' → ' + excerpt(b);
  }
  return notes;
}
export async function describeLiveChanges(scope: NativeModelScope, live: Row) {
  if (!Array.isArray(live.linked_bin_updates) || !live.linked_bin_updates.length || !live.published_snapshot_sha256) return live;
  const baseline = await capturedView(scope, { ...live, snapshot_sha256: live.published_snapshot_sha256 }, '');
  return { ...live, bin_changes: payloadChanges(baseline, live) };
}
