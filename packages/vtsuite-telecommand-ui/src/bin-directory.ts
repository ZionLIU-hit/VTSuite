import path from 'node:path';
import { mkdir, readdir } from 'node:fs/promises';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

// Only a confirmed default save can create folders. A user-selected destination
// must already exist and is resolved by the normal registered-path workflow.
export async function prepareBinDirectory(scope: NativeModelScope, selected: unknown, signal: AbortSignal) {
  const root = scope.rootPath && path.join(scope.rootPath, '指令');
  const source = root && scope.sources.find(item => item.modelId === scope.modelId && item.type === 'directory'
    && item.resourceKind === 'command_library' && path.relative(root, item.absolutePath) === '');
  if (!source || typeof selected !== 'string' || !path.isAbsolute(selected)) {
    throw new RuntimeFailure('RESOURCE_NOT_REGISTERED', '请在型号库确认指令目录后重新保存。');
  }
  const day = path.basename(selected);
  const parts = ['独立指令', day];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day
    || path.relative(path.join(source.absolutePath, ...parts), selected) !== '') {
    throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '默认保存目录与当前型号不匹配，请重新选择。');
  }
  let directory = await sourceRoot(source, signal);
  for (const part of parts) {
    signal.throwIfAborted();
    directory = path.join(directory, part);
    try { await mkdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const actual = await sourceRoot({ type: 'directory', absolutePath: directory }, signal);
    if (path.relative(directory, actual)) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '指令目录不能重定向。');
  }
  return { status: 'OK', sourceId: source.id, relativePath: parts.join('/'), type: 'directory', path: directory };
}

async function checkedBinDirectory(scope: NativeModelScope, id: string, relative: string, signal: AbortSignal) {
  const source = scope.sources.find(row => row.id === id && row.modelId === scope.modelId &&
    row.type === 'directory' && row.resourceKind === 'command_library');
  if (!source) throw new RuntimeFailure('RESOURCE_NOT_REGISTERED', '请选择当前型号登记的指令库。');
  const parts = relative ? relative.split('/') : [];
  const valid = (name: string) => !!name && name !== '.' && name !== '..' && !/[\\:\x00]/.test(name);
  if (!parts.every(valid)) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '指令子目录路径无效。');
  const allowed = (folder: string) => !scope.sources.some(other => other.modelId === scope.modelId &&
    other.type === 'directory' && other.resourceKind !== 'command_library' && !path.relative(folder, other.absolutePath));
  let directory = await sourceRoot(source, signal);
  if (!allowed(directory)) throw new RuntimeFailure('SOURCE_KIND_CONFLICT', '该目录已登记为其他资料用途。');
  for (const part of parts) {
    const next = path.join(directory, part);
    if (!allowed(next)) throw new RuntimeFailure('RESOURCE_KIND_MISMATCH', '该子目录已登记为其他资料用途。');
    directory = await sourceRoot({ type: 'directory', absolutePath: next }, signal);
    if (path.relative(next, directory)) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '指令目录不能重定向。');
  }
  return { directory, valid, allowed };
}

// Keep the selected subtree in the resource ID sent to openDirectory. A model
// can have overlapping registrations. Match the most specific one, like Native.
export async function resolveBinDirectory(scope: NativeModelScope, input: unknown, signal: AbortSignal) {
  const selected = await inspectSourcePath(input, signal);
  if (selected.type !== 'directory') throw new RuntimeFailure('DIRECTORY_REQUIRED', '请选择指令库目录。');
  const owners = scope.sources.filter(source => {
    if (source.modelId !== scope.modelId || source.type !== 'directory') return false;
    const relative = path.relative(source.absolutePath, selected.absolutePath);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  }).sort((a, b) => path.resolve(b.absolutePath).length - path.resolve(a.absolutePath).length);
  const owner = owners[0];
  if (!owner || owner.resourceKind !== 'command_library')
    throw new RuntimeFailure('RESOURCE_NOT_REGISTERED', '请选择当前型号登记的指令库目录或其中的子目录。');
  const relativePath = path.relative(owner.absolutePath, selected.absolutePath).split(path.sep).join('/');
  const { directory } = await checkedBinDirectory(scope, owner.id, relativePath, signal);
  return { status: 'OK', type: 'directory', sourceId: owner.id, relativePath,
    resourceId: resourceId(owner.id, relativePath), path: directory };
}

// List only the next level. Never enumerate BIN payloads or change the workset
// until the operator confirms the selected folder.
export async function listBinFolders(scope: NativeModelScope, id: string, relative: string, signal: AbortSignal) {
  const { directory, valid, allowed } = await checkedBinDirectory(scope, id, relative, signal);
  const entries = await readdir(directory, { withFileTypes: true });
  signal.throwIfAborted();
  const children = entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && valid(entry.name)
    && allowed(path.join(directory, entry.name))).map(entry => entry.name);
  children.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  return { status: 'OK', children, path: directory };
}
